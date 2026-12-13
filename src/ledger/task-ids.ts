import type { Ledger } from "./ledger.js";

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
  // `<stream>-sync-<12 hex of main>` (mainFirst), whether or not the stream exists yet (#638: a stream
  // named later would make it one), and `<open stream>-sync-<merged stream>` (src/streams/merge.ts afterMerged).
  { what: "a merge-main task's (src/streams/merge.ts)", is: (id, streams) => /.-sync-[0-9a-f]{12}$/.test(id) || [...streams].some((s) => id.startsWith(`${s}-sync-`) && streams.has(id.slice(s.length + 6))) },
];

/** Why `id` can't be given by hand, or undefined when it is free to use. */
export function reservedIdReason(ledger: Pick<Ledger, "listStreams">, id: string): string | undefined {
  const streams = new Set(ledger.listStreams().map((s) => s.id));
  const r = FORMS.find((x) => x.is(id, streams));
  return r ? `the id ${id} has the form of ${r.what}, which Orchid makes itself. Choose another id` : undefined;
}

/** Whether Orchid made the task itself, by its id's form. */
export const isGeneratedId = (ledger: Pick<Ledger, "listStreams">, id: string) => reservedIdReason(ledger, id) !== undefined;

/** Where Orchid notes that it made a merge-main task (src/streams/merge.ts), and from what. */
export const syncMadeKey = (task: string) => `sync.made:${task}`;

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Orchid's own note on a merge-main task it made (#638): undefined for any other task, whatever its
 * id. `main` and `head` (full ids) when mainFirst made it: the main to merge in and the head it goes
 * into, so the merge Orchid vouches for is exactly git's own merge of the two.
 */
export function syncMade(ledger: Pick<Ledger, "getSetting">, task: string): { main?: string; head?: string } | undefined {
  const raw = ledger.getSetting(syncMadeKey(task));
  if (raw === undefined) return undefined;
  try {
    const { main, head } = JSON.parse(raw) as { main?: unknown; head?: unknown };
    return typeof main === "string" && typeof head === "string" && FULL_SHA.test(main) && FULL_SHA.test(head) ? { main, head } : {};
  } catch {
    return {};
  }
}
