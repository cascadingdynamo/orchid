import { existsSync } from "node:fs";
import { archiveBranch, type BranchPlace } from "../git/branches.js";
import type { Actor } from "../authority/actor.js";
import { ConfirmInDiscord, requireOwner } from "../authority/owner-only.js";
import { admittedLock } from "../direction/record.js";
import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * Spikes (#136): short exploration tasks whose code is thrown away. A stream holding a spike task
 * never lands: no push, no PR, no merge, and no record of a merge. This is the one predicate
 * every landing path asks (merge.ts, land.ts, `orchid stream update --status merged`), so the
 * rule has one home. It reads the task kind setting directly (`task.kind:<id>`, the one
 * src/ledger/spec.ts writes), so the low-level landing code needs nothing above it.
 */

const KIND_KEY = (task: string) => `task.kind:${task}`;

export function isSpikeTask(ledger: Ledger, taskId: string): boolean {
  return ledger.getSetting(KIND_KEY(taskId)) === "spike";
}

/** The spike tasks in a stream, done or not. */
export function spikeTasks(ledger: Ledger, stream: string): Task[] {
  return ledger.listTasks().filter((t) => t.stream_id === stream && isSpikeTask(ledger, t.id));
}

/** Whether the stream holds a spike task: then it never lands on main. */
export function isSpikeStream(ledger: Ledger, stream: string | Pick<Stream, "id">): boolean {
  return spikeTasks(ledger, typeof stream === "string" ? stream : stream.id).length > 0;
}

/** Why a spike stream is refused a push, a PR or a merge: one sentence, naming the tasks. */
export function spikeNeverLands(ledger: Ledger, stream: string): string | undefined {
  const spikes = spikeTasks(ledger, stream);
  if (!spikes.length) return undefined;
  const which = spikes.map((t) => t.id).join(", ");
  return `Stream ${stream} is a spike (${which}): spike code never lands on main, so it gets no push, no PR and no merge. Record what it taught in the stream notes; its branch is kept.`;
}

/** Event logged when finishSpikeStream closes a spike stream. */
export const SPIKE_FINISHED = "stream.spike_finished";

/** The event `orchid task done --finding` records; the stream notes get the same line. */
export const SPIKE_FINDING = "spike.finding";

/** The notes line `orchid task done <id> --finding` writes, which the done gate looks for. */
export const findingLine = (taskId: string, text: string) => `Finding (${taskId}): ${text.replace(/\s+/g, " ").trim()}`;

/**
 * Whether the spike has its finding recorded: a `spike.finding` event for it, or a line in its
 * stream's notes (`notesFile`, streamNotesPath in next.ts) that starts `Finding (<id>):` or `Finding <id>:`. A plain `Finding:` line counts
 * when the stream holds no other spike, so the notes stay free-form.
 */
export function hasFinding(ledger: Ledger, task: Task, notesFile: string | undefined): boolean {
  if (ledger.eventsSince(0, SPIKE_FINDING).some((e) => e.payload.task === task.id)) return true;
  if (!task.stream_id || !notesFile || !existsSync(notesFile)) return false;
  const file = notesFile;
  const alone = spikeTasks(ledger, task.stream_id).length === 1;
  const id = task.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`\\bFinding\\s*(?:\\(${id}\\)|${id})\\s*:\\s*\\S`, "i");
  const plain = /\bFinding\s*:\s*\S/i;
  return readText(file)
    .split(LINE_BREAK)
    .some((l) => named.test(l) || (alone && plain.test(l)));
}

/**
 * A spike stream whose tasks are all done or dropped is finished: it is dropped (it never merges),
 * its branch is kept and archived here as refs/archive/<name> (not pushed: spike code stays on
 * this machine), and its slot is free. Returns what was done, or undefined when it is not finished.
 */
export function finishSpikeStream(ledger: Ledger, place: BranchPlace, stream: string): { branch?: string; archive?: string; problem?: string } | undefined {
  const s = ledger.getStream(stream);
  if (!s || s.status === "merged" || s.status === "dropped" || !isSpikeStream(ledger, stream)) return undefined;
  const tasks = ledger.listTasks().filter((t) => t.stream_id === stream);
  if (tasks.some((t) => t.status !== "done" && t.status !== "dropped")) return undefined;
  ledger.updateStream(stream, { status: "dropped" });
  const out: { branch?: string; archive?: string; problem?: string } = s.branch ? { branch: s.branch } : {};
  if (s.branch) {
    const a = archiveBranch(place, s.branch, { local: true });
    if (a.ref) out.archive = a.ref;
    if (a.problem) out.problem = a.problem;
  }
  ledger.logEvent(SPIKE_FINISHED, { stream, tasks: tasks.map((t) => t.id), ...out });
  return out;
}

/**
 * Why putting these tasks in `stream` would mix a spike with normal work, or undefined. A spike
 * stream never lands, so normal work in it would never land either: each kind keeps its own
 * stream. `change` is what the caller is about to do (a task joining, or a task's kind changing).
 */
export function kindMix(ledger: Ledger, stream: string, change: { task: string; spike: boolean }[]): string | undefined {
  const kinds = new Map(ledger.listTasks().filter((t) => t.stream_id === stream).map((t) => [t.id, isSpikeTask(ledger, t.id)] as const));
  for (const c of change) kinds.set(c.task, c.spike);
  const spikes = [...kinds].filter(([, s]) => s).map(([id]) => id);
  const normal = [...kinds].filter(([, s]) => !s).map(([id]) => id);
  if (!spikes.length || !normal.length) return undefined;
  return `Stream ${stream} would hold spike ${spikes.join(", ")} and normal work ${normal.join(", ")}. A spike never lands, so normal work beside it would not land either: give the spike a stream of its own (orchid stream open <name> --task <id>).`;
}

/** Logged once per spike when it reaches its budget; the Discord bot says so in the stream's thread. */
export const SPIKE_BUDGET_REACHED = "spike.budget_reached";

interface SpikeCount {
  calls: number;
  /** When its first tool call came (ms). */
  since: number;
  told: boolean;
}

/**
 * Count one tool call by an agent working on a spike (the PreToolUse hook calls this) and return
 * the one notice for the agent when the spike first reaches its budget (`spikes.budget`): tool
 * calls across its agents, or minutes since its first call. Nothing is stopped or blocked; later
 * calls are counted and get no notice. Undefined for any other task.
 */
export function countSpikeCall(ledger: Ledger, budget: { minutes: number; toolCalls: number }, agent: { id: string; task_id: string | null; stream_id: string | null }, cmd = "orchid", now = Date.now()): string | undefined {
  const task = agent.task_id;
  if (!task || !isSpikeTask(ledger, task)) return undefined;
  const key = `spike.calls:${task}`;
  return ledger.db
    .transaction(() => {
      const c = (JSON.parse(ledger.getSetting(key) ?? "null") as SpikeCount | null) ?? { calls: 0, since: now, told: false };
      c.calls++;
      const minutes = Math.floor((now - c.since) / 60_000);
      const reached = c.calls >= budget.toolCalls || minutes >= budget.minutes;
      const tell = reached && !c.told;
      if (tell) c.told = true;
      ledger.setSetting(key, JSON.stringify(c));
      if (!tell) return undefined;
      ledger.logEvent(SPIKE_BUDGET_REACHED, { task, stream: agent.stream_id, agent: agent.id, calls: c.calls, minutes, budget }, "hook");
      return (
        `Orchid: spike ${task} has reached its budget (${budget.minutes} minutes or ${budget.toolCalls} tool calls; it is at ${minutes} minutes and ${c.calls} calls). ` +
        `Record what it taught and stop: \`${cmd} task done ${task} --finding "<what you learned>"\`. If the question needs more, say so in the finding; the orchestrator asks the owner.`
      );
    })
    .immediate();
}

/**
 * Why a task's kind is locked, or undefined. A kind is locked once the task has left
 * inbox/planned/ready, once a spike has its finding, or once its spike stream was finished:
 * flipping it then would let work skip gates (a spike done with a finding turned normal and
 * landed, #136 review), and once the task was admitted to planned work on proof of a failure
 * (#286 D2). One rule for every path that changes a kind.
 */
export function kindLockReason(ledger: Ledger, task: Task): string | undefined {
  if (!["inbox", "planned", "ready"].includes(task.status)) return `it is ${task.status}`;
  // Admission read the kind (#286 D2): changing it after would admit what admission refused.
  const admitted = admittedLock(ledger, task.id);
  if (admitted) return admitted;
  if (ledger.eventsSince(0, SPIKE_FINDING).some((e) => e.payload.task === task.id)) return "it has a recorded spike finding";
  if (ledger.eventsSince(0, SPIKE_FINISHED).some((e) => ((e.payload.tasks ?? []) as string[]).includes(task.id))) return "its spike stream was finished";
  return undefined;
}

/** Refuse a change of `task`'s kind to `to` by anyone but the owner while the kind is locked. Same kind: nothing to check. */
export function requireKindChange(ledger: Ledger, who: Actor, task: Task, from: string, to: string): void {
  if (from === to) return;
  const why = kindLockReason(ledger, task);
  if (!why) return;
  try {
    requireOwner(who, "task.kind");
  } catch (err) {
    if (err instanceof ConfirmInDiscord) throw err;
    throw new Error(`Refused: ${task.id}'s kind is locked (${why}). ${(err as Error).message}`);
  }
}

/** A spike stream, or one a spike finished: reopening it is the owner's. */
export function spikeStreamEver(ledger: Ledger, stream: string): boolean {
  return isSpikeStream(ledger, stream) || ledger.eventsSince(0, SPIKE_FINISHED).some((e) => e.payload.stream === stream);
}

/** The branches of spike streams, live or finished: archived here only, never pushed (tidyBranches' localOnly). */
export function spikeBranches(ledger: Ledger): Set<string> {
  return new Set(ledger.listStreams().flatMap((s) => (s.branch && spikeStreamEver(ledger, s.id) ? [s.branch] : [])));
}
