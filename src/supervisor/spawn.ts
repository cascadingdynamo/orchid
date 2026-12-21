import { workerStartRefusal } from "../actors/index.js";
import { checking } from "../streams/blind-review.js";
import { isCheckerFor } from "../streams/verify.js";
import { gateMode, type OrchidConfig } from "../config.js";
import { checkMove, enforce } from "../ledger/gates.js";
import type { GateEventPayload } from "../ledger/gate-names.js";
import { effectiveMode } from "../ledger/modes.js";
import type { Project } from "../ledger/project.js";
import { activeEditor } from "../streams/next.js";
import { envStartProblem } from "../streams/env-hold.js";

/** The worker type whose brief ends by reporting done (plugin/agents/implementer.md). */
export const IMPLEMENTER_TYPE = "orchid:implementer";

/**
 * Whether a registered agent may start now, for `orchid agent start` (its own session, #106) and
 * the Agent tool's spawn guard (a subagent, without a supervisor): one gate for both. The reason it
 * may not, or undefined once it may, its task moved to running through the task's gate.
 *
 * Idle starts no worker; when the roadmap is done, one whose task is fix work still starts
 * (workerStartRefusal, the one rule; an unknown agent has no task, so it waits too). The agent must be queued.
 * A stream must be open and has one editor at a time. The task must be ready to work on: planned,
 * dependencies done. A reviewer of a task already past running (verifying or done) leaves it
 * there (#37); `--kind` is self-declared, so on any other task a reviewer passes the gate as an
 * implementer.
 */
export function spawnProblem(ctx: { project: Project; config: OrchidConfig }, agentId: string, actor: string, tool = "agent start", workerType?: string, reason?: string): string | undefined {
  const { ledger } = ctx.project;
  const config = ctx.config;
  const agent = ledger.getAgent(agentId);
  const idle = workerStartRefusal(ledger, agent?.task_id, config, checking(ledger, agent?.id, agent?.task_id));
  if (idle) {
    ledger.logEvent("idle.refused", { tool, agent: agentId, via: actor }, actor);
    return idle;
  }
  if (!agent) {
    ledger.logEvent("guard.denied", { tool, reason: "unknown agent" }, actor);
    return `no agent ${agentId}. Register the worker first with \`${config.hookCommand} agent register --role worker --task <id>\`.`;
  }
  // A cause in the machine (#500): every start would fail the same way, so none starts until it is fixed.
  const held = envStartProblem(ledger, agent.id, config.hookCommand);
  if (held) {
    ledger.logEvent("env.refused", { tool, agent: agent.id, via: actor }, actor);
    return held;
  }
  if (agent.status !== "queued") {
    ledger.logEvent("guard.denied", { tool, agent: agent.id, reason: `agent is ${agent.status}` }, actor);
    return `agent ${agent.id} is ${agent.status}, not queued. Register a new worker for a new start.`;
  }
  const stream = agent.stream_id ? ledger.getStream(agent.stream_id) : undefined;
  if (stream && gateMode(config, "editor") !== "off") {
    const editor = agent.kind === "implementer" ? activeEditor(ledger, stream.id, agent.id) : undefined;
    const problem =
      stream.status !== "open"
        ? `stream ${stream.id} is ${stream.status}, not open`
        : editor
          ? `stream ${stream.id} already has an editor (${editor.id} on ${editor.task_id ?? "?"}); one editing agent per stream`
          : undefined;
    if (problem) {
      const event = { gate: "editor", tool, agent: agent.id, stream: stream.id, reason: problem } satisfies GateEventPayload;
      if (gateMode(config, "editor") === "block") {
        ledger.logEvent("gate.blocked", event, actor);
        return `not starting ${agent.id}: ${problem}.`;
      }
      ledger.logEvent("gate.would_block", event, actor);
    }
  }
  const task = agent.task_id ? ledger.getTask(agent.task_id) : undefined;
  // A checking agent Orchid registered for the task (--reproduce, --verify) only checks it: it never starts it.
  const reviewing = (agent.kind === "reviewer" && (task?.status === "verifying" || task?.status === "done")) || isCheckerFor(ledger, agent.id, task?.id);
  if (task && !reviewing && config.enforcement !== "off") {
    const gate = checkMove({ ledger, orchidDir: ctx.project.paths.dir, root: ctx.project.paths.root, config }, task, "running");
    const outcome = enforce(ledger, effectiveMode(ledger, config, gate.gate, task), task, "running", gate, {
      actor, reason, requireReason: gate.gate === "deps" && actor !== "cli", hookCommand: config.hookCommand,
    });
    if (!outcome.applied) return `not starting ${agent.id}. ${outcome.warning ?? gate.reason}`;
    if (task.status === "running") return undefined;
    // An implementer starting now owns it: an earlier one that ended keeps no claim on it (#500). Other
    // types (a diagnoser registered with --task, say) leave the owner as it was.
    const takesOver = agent.kind === "implementer" && workerType === IMPLEMENTER_TYPE;
    ledger.updateTask(task.id, { status: "running", owner_agent: takesOver ? agent.id : (task.owner_agent ?? agent.id) });
  }
  return undefined;
}
