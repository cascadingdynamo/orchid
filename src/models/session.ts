import type { OrchidConfig } from "../config.js";
import type { Project } from "../ledger/project.js";
import { isBoundReviewer } from "../streams/blind-review.js";
import type { ModelEvent, StartOptions } from "../supervisor/session.js";
import { MODEL_ROLES, type ModelRole } from "./config.js";
import { criticalWork } from "./critical.js";
import { lastVerified } from "../authority/real-base.js";
import { BELOW_TOP, pickModel } from "./pick.js";
import { recordDecline, recordRunning, recordSelection, topDeclined, type SessionWork } from "./record.js";
import { report } from "../output/report.js";

/**
 * The one call a session start makes for its model (#256): pick it for the session's role and
 * work, record the choice, and hand back what goes into StartOptions. The orchestrator's start
 * (src/supervisor/supervisor.ts) and a worker's (WorkerPool.start, src/supervisor/workers.ts) both
 * pass it to sessionStartOptions (src/supervisor/session-start.ts), where it is required.
 */

export interface SessionModelInput {
  /** The session id Orchid gives the session. */
  session: string;
  /** The orchestrator's session says its role; a worker's is read from its type and agent. */
  role?: ModelRole;
  /** The ledger agent a worker session runs. */
  agent?: string;
  /** The worker type it runs as (`orchid:implementer`). */
  workerType?: string;
}

export type SessionModel = Pick<StartOptions, "model" | "fallbackModel" | "onModel">;

export function sessionModel(project: Project, config: OrchidConfig, input: SessionModelInput): SessionModel {
  const { ledger } = project;
  const agent = input.agent ? ledger.getAgent(input.agent) : undefined;
  const task = agent?.task_id ? ledger.getTask(agent.task_id) : undefined;
  const streamId = agent?.stream_id ?? task?.stream_id ?? undefined;
  const stream = streamId ? ledger.getStream(streamId) : undefined;
  const role = input.role ?? (agent ? workerRole(project, input.workerType ?? "", agent) : "implementer");
  const work: SessionWork = { session: input.session, role, agent: agent?.id, task: task?.id, stream: stream?.id };
  // What makes work critical is read only when models are configured: unset changes nothing.
  const sel = pickModel(config, {
    role,
    critical: config.models ? criticalWork({ root: project.paths.root, orchidDir: project.paths.dir, config, role, base: lastVerified(ledger), task, stream }) : undefined,
    declinedTop: config.models?.allowTop ? topDeclined(ledger, work) : undefined,
  });
  recordSelection(ledger, work, sel);
  const onModel = (e: ModelEvent) => {
    // A record that fails must not end the session; the next start records again.
    try {
      if (!ledger.isOpen) return;
      if (e.type === "running") recordRunning(ledger, input.session, e.model, sel.why);
      else recordDecline(ledger, input.session, e, { tier: sel.tier, next: config.models?.tiers[BELOW_TOP] });
    } catch (err) {
      report("diagnostic", `recording the model of session ${input.session} failed: ${(err as Error).message}`, { severity: "error" });
    }
  };
  return { model: sel.model, ...(sel.fallbackModel ? { fallbackModel: sel.fallbackModel } : {}), onModel };
}

/** A worker type's role: `orchid:<role>` (plugin/agents), a bound blind reviewer, or by the agent's kind. */
export function workerRole(project: Project, type: string, agent: { id: string; kind: string }): ModelRole {
  if (isBoundReviewer(project.ledger, agent.id)) return "blind-reviewer";
  const name = type.replace(/^orchid:/, "");
  if ((MODEL_ROLES as readonly string[]).includes(name) && name !== "orchestrator") return name as ModelRole;
  return agent.kind === "reviewer" ? "reviewer" : "implementer";
}
