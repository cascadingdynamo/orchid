import type { Ledger, Task } from "./ledger.js";

/** What follows `<stream>-sync-` in a merge-main task's id: 12 hex of main (mainFirst) or the merged stream (afterMerged). */
function syncOf(id: string, stream: string, streams: ReadonlySet<string>): string | undefined {
  const rest = id.startsWith(`${stream}-sync-`) ? id.slice(stream.length + 6) : undefined;
  return rest !== undefined && (streams.has(rest) || /^[0-9a-f]{12}$/.test(rest)) ? rest : undefined;
}

/**
 * Task ids Orchid makes itself (#428 review, H1). Their generators count or key by these forms, and
 * some of them carry authority: a finish task is admitted under its stream's approved work, a
 * pre-merge finding is a fix round. A task filed or proposed with one of these ids could make a
 * generator fail ("already exists") or pass as Orchid's own work, so nobody files one by hand, and
 * an agent does not rewrite one. The one place the reserved forms are listed, each anchored to the
 * exact shape its generator makes, so ordinary ids (`cloud-sync-ui`, `my-finish-line`) stay free.
 */
const FORMS: { what: string; is: (id: string, streams: ReadonlySet<string>) => boolean }[] = [
  // `<stream>-finish-<12 hex of the head>`, `-<n>` when taken (src/streams/finish.ts admitFinish).
  { what: "a finish task's (src/streams/finish.ts)", is: (id) => /^.+-finish-[0-9a-f]{12}(?:-\d+)?$/.test(id) },
  // `PRE-<stream>-<n>` and `REV-<stream>-<n>`, counted by prefix (src/streams/blind-review.ts).
  { what: "a pre-merge review finding's (src/streams/blind-review.ts)", is: (id) => id.startsWith("PRE-") },
  { what: "a post-merge review finding's (src/streams/blind-review.ts)", is: (id) => id.startsWith("REV-") },
  // `<open stream>-sync-<merged stream>` (src/streams/merge.ts afterMerged), and `<stream>-sync-<12 hex of main>` (mainFirst).
  { what: "a merge-main task's (src/streams/merge.ts)", is: (id, streams) => [...streams].some((s) => syncOf(id, s, streams) !== undefined) },
];

/** Why `id` can't be given by hand, or undefined when it is free to use. */
export function reservedIdReason(ledger: Pick<Ledger, "listStreams">, id: string): string | undefined {
  const streams = new Set(ledger.listStreams().map((s) => s.id));
  const r = FORMS.find((x) => x.is(id, streams));
  return r ? `the id ${id} has the form of ${r.what}, which Orchid makes itself. Choose another id` : undefined;
}

/** Whether Orchid made the task itself, by its id's form. */
export const isGeneratedId = (ledger: Pick<Ledger, "listStreams">, id: string) => reservedIdReason(ledger, id) !== undefined;

/**
 * A merge-main task's target (#638): `{ main }` with the main commit its id names (mainFirst), `{}`
 * for one queued after a merge (afterMerged: main as it is when it finishes); undefined for any other task.
 */
export function mergeMainTarget(ledger: Pick<Ledger, "listStreams">, task: Pick<Task, "id" | "stream_id">): { main?: string } | undefined {
  if (!task.stream_id) return undefined;
  const rest = syncOf(task.id, task.stream_id, new Set(ledger.listStreams().map((s) => s.id)));
  return rest === undefined ? undefined : /^[0-9a-f]{12}$/.test(rest) ? { main: rest } : {};
}
