import { redactSecrets } from "../ledger/redact.js";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { mixedFailure } from "../bugs/bugs.js";
import type { Agent, Ledger, Run } from "../ledger/ledger.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Self-healing for stream agents (approved by Marc, 2026-12-04). A stream's state lives in
 * Orchid (branch, worktree, tasks, notes, last runs), so its agent is disposable: when one
 * stalls or fails, the task goes back to the front of its stream for a fresh agent in the
 * same worktree, up to `retryBudget` times. After that, or when the same test keeps
 * failing, the task stops and the owner is asked.
 */

/** Summaries that mark an agent stopped by Orchid itself, which do not count as failed attempts. */
const NOT_A_FAILURE = /^Interrupted by (the usage limit|the API budget stop|the owner's pause|Orchid restarting)|flaky test, not counted|\(attempt not counted: run #\d+/;

export function handoffPath(orchidDir: string, streamId: string): string {
  return path.join(orchidDir, "streams", streamId, "HANDOFF.md");
}

/** Overwrite the stream's handoff with where the last agent left off: the per-stream checkpoint. */
export function writeHandoff(orchidDir: string, agent: Agent, summary: string | undefined, when: string): void {
  if (!agent.stream_id) return;
  const file = handoffPath(orchidDir, agent.stream_id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      `# Stream ${agent.stream_id}: last handoff`,
      "",
      `- When: ${when}`,
      `- Agent: ${agent.id} (${agent.kind}), task ${agent.task_id ?? "none"}, ended ${agent.status}`,
      agent.worktree_path ? `- Worktree: ${agent.worktree_path}${agent.branch ? ` on ${agent.branch}` : ""}` : "",
      "",
      "## Its last words",
      "",
      summary?.trim() || "(none recorded)",
      "",
    ]
      .filter((l) => l !== undefined)
      .join("\n"),
  );
}

export type HealOutcome =
  | { action: "respawn"; attempt: number; budget: number; taskId: string; streamId: string | null }
  | { action: "escalate"; attempts: number; taskId: string; questionId: number }
  | { action: "none" };

/**
 * The events that say an agent's session ended for a cause in the machine, not in its work: its
 * sandbox could not start (#498), or it was a re-check's probe that ended without a verdict on the
 * machine (#500). Recorded with the agent, its session and its task.
 */
export const ENVIRONMENT_END_EVENTS = ["worker.sandbox_failed", "worker.probe_unresolved"] as const;

/**
 * Whether `agent`'s last session ended for a cause in the machine (ENVIRONMENT_END_EVENTS). Such an end
 * is no failed attempt and gets no fresh agent: another one would meet the same cause (#498; #500
 * builds its hold and resume on this).
 */
export function endedByEnvironment(ledger: Ledger, agent: Agent): boolean {
  if (!agent.session_id) return false;
  return ENVIRONMENT_END_EVENTS.some((kind) =>
    ledger.listEvents({ kind, limit: 1000, ...(agent.task_id ? { task: agent.task_id } : {}) }).some((e) => e.payload.agent === agent.id && e.payload.session === agent.session_id),
  );
}

/** Failed attempts at a task: its agents that stalled, failed or were abandoned, not counting usage-limit stops or a machine's cause. */
export function failedAttempts(ledger: Ledger, taskId: string): Agent[] {
  return ledger
    .listAgents()
    .filter((a) => a.task_id === taskId && a.kind === "implementer")
    .filter((a) => (a.status === "stalled" || a.status === "failed" || a.status === "abandoned") && !NOT_A_FAILURE.test(a.last_summary ?? ""))
    .filter((a) => !endedByEnvironment(ledger, a));
}

/**
 * A heal card recommends an outcome Orchid can carry out, a re-plan, not "I'll look at it": finding
 * the cause is the diagnoser's job, and its finding replaces the card (#285 F4).
 */
const HEAL_CHOICES = { options: ["Re-plan the task", "Try again", "Drop it", "I'll look at it"], recommend: "Re-plan the task" };

/**
 * An agent stalled or failed. Put its task back at the front of the stream for a fresh agent,
 * or, once the retry budget is spent, block the task and ask the owner.
 */
export function healAfterFailure(ledger: Ledger, config: OrchidConfig, agent: Agent, why: string): HealOutcome {
  const taskId = agent.task_id;
  const task = taskId ? ledger.getTask(taskId) : undefined;
  if (!task || task.status === "done" || task.status === "dropped" || task.status === "blocked") return { action: "none" };
  // A machine's cause, not the work's: a fresh agent would fail the same way, so none is started (#498).
  if (endedByEnvironment(ledger, agent)) return { action: "none" };
  // The same code also passed every command that failed here, so the failure is not shown to be the agent's: note it so it is not counted against the retries.
  // The agent may have failed on something no run shows, so the note names that run and gives no cause.
  const mixed = mixedFailure(ledger, agent);
  if (mixed) {
    ledger.updateAgent(agent.id, { last_summary: `${agent.last_summary ?? why} (attempt not counted: run #${mixed.id}'s command also passed on the same commit)` }, "supervisor");
  }
  const attempts = failedAttempts(ledger, task.id).length;
  if (attempts > config.retryBudget) {
    const q = ledger.askQuestion({
      agent_id: `heal:${task.id}`,
      // The diagnoser's report updates this card (the same subject) instead of adding a second one.
      subject: `heal:${task.id}`,
      text: `${task.id} (${task.title}) has failed ${attempts} times (latest: ${agent.id} ${why}). It is paused. What next?`,
      ...HEAL_CHOICES,
      why: `It failed ${attempts} times; another try without a change usually fails the same way, so re-plan it (the diagnoser's finding replaces this card when it has one).`,
    });
    ledger.transaction(() => {
      ledger.updateTask(task.id, { status: "blocked" });
      ledger.logEvent("task.escalated", { task: task.id, reason: "retry budget spent", attempts, question: q.id }, "supervisor");
    });
    return { action: "escalate", attempts, taskId: task.id, questionId: q.id };
  }
  ledger.transaction(() => {
    // Paused tasks come first in `orchid next`, so a fresh agent picks it up in the same stream.
    ledger.updateTask(task.id, { status: "paused" });
    ledger.db.prepare("UPDATE tasks SET owner_agent = NULL WHERE id = ?").run(task.id);
    ledger.logEvent("task.respawn", { task: task.id, agent: agent.id, why, attempt: attempts + 1, budget: config.retryBudget }, "supervisor");
  });
  return { action: "respawn", attempt: attempts, budget: config.retryBudget, taskId: task.id, streamId: agent.stream_id };
}

/**
 * A fingerprint of a failed run's output: the last lines of its log with numbers, times
 * and hex ids blanked, so the same failure on different runs matches.
 */
export function failureSignature(log: string): string {
  const tail = log
    .split(LINE_BREAK)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-30)
    .map((l) => l.replace(/\b[0-9a-f]{7,40}\b/gi, "#").replace(/\d+(\.\d+)?/g, "0"))
    .join("\n");
  return createHash("sha256").update(tail).digest("hex").slice(0, 16);
}

function runSignature(run: Run): string | undefined {
  if (!run.log_path || !existsSync(run.log_path)) return undefined;
  return failureSignature(readFileSync(run.log_path, "utf8"));
}

/**
 * After a failed run: when the task's last `repeatFailureLimit` runs all failed the same
 * way, stop the task and ask the owner, instead of letting agents loop on it.
 */
export function checkRepeatedFailure(ledger: Ledger, config: OrchidConfig, run: Run): { escalated: boolean; questionId?: number } {
  if (!run.task_id || run.exit_code === 0 || config.repeatFailureLimit < 2) return { escalated: false };
  const recent = ledger.listRuns({ task_id: run.task_id, limit: config.repeatFailureLimit }).filter((r) => r.kind === run.kind);
  if (recent.length < config.repeatFailureLimit || recent.some((r) => r.exit_code === 0)) return { escalated: false };
  const sigs = recent.map(runSignature);
  if (sigs.some((s) => !s) || new Set(sigs).size !== 1) return { escalated: false };
  const task = ledger.getTask(run.task_id);
  if (!task || task.status === "blocked") return { escalated: false };
  const q = ledger.askQuestion({
    agent_id: `heal:${task.id}`,
    subject: `heal:${task.id}`,
    text: `${task.id} (${task.title}) failed the same way ${recent.length} runs in a row (\`${redactSecrets(run.command)}\`, log ${run.log_path}). It is paused. What next?`,
    ...HEAL_CHOICES,
    why: `It failed the same way ${recent.length} runs in a row, so retrying alone will not fix it; re-plan it (the diagnoser's finding replaces this card when it has one).`,
  });
  ledger.transaction(() => {
    ledger.updateTask(task.id, { status: "blocked" });
    ledger.logEvent("task.escalated", { task: task.id, reason: "same failure repeated", runs: recent.map((r) => r.id), question: q.id }, "orchid-run");
  });
  return { escalated: true, questionId: q.id };
}

/** Append a line to the stream's notes (used for handoff history the next agent should see). */
export function noteStream(orchidDir: string, streamId: string, line: string, when: string): void {
  const file = path.join(orchidDir, "streams", streamId, "NOTES.md");
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `- ${when.slice(0, 10)}: ${line}\n`);
}
