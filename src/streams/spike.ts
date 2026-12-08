import type { Ledger, Stream, Task } from "../ledger/ledger.js";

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
