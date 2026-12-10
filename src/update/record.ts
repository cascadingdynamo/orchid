import { existsSync, readFileSync, renameSync } from "node:fs";
import { installedVersion, installKind, readUpdateState, shellGit, updateStateFile, type Shell, type UpdateState, type UpdateStatus } from "./update.js";

/**
 * Whether the update record (update.json) still describes this install (#488). The record is an
 * intent persisted across processes and days; the install can move without it (a manual
 * `git pull`, another update, a reset). Acting on a record whose world has moved on is how a
 * two-day-old record moved the install back below a migrated ledger. So every reader goes through
 * currentUpdateRecord, and a record is acted on (applied, finished, rolled back, announced) only
 * while the install is at a commit that record expects for its status.
 */

/** The commits the install may be at while a record in each status is still current. */
const EXPECTED: Record<UpdateStatus, ("from" | "to")[]> = {
  // Not applied yet: the install is where the update starts.
  requested: ["from"],
  // The keeper is applying it: the install moves from `from` to `to` before the record says "applied".
  ready: ["from", "to"],
  // Applied, and in its rollback window or past it.
  applied: ["to"],
  done: ["to"],
  // Put back on `from`.
  "rolled-back": ["from"],
  // Failed with the rollback failed or refused: it may be on either.
  failed: ["from", "to"],
};

/** Where the install is now, in the record's terms: a commit for a checkout, a v-version for an npm install. */
function installAt(shell: Shell, root: string, record: UpdateState): { at: string } | { why: string } {
  const kind = installKind(root);
  if ((record.kind ?? "checkout") !== kind) return { at: `a ${kind} install` };
  if (kind === "npm") return { at: `v${installedVersion(root) ?? "0.0.0"}` };
  const head = shellGit(shell, ["rev-parse", "HEAD"], root);
  return head.ok ? { at: head.out.trim() } : { why: head.why };
}

export interface RecordCheck {
  /** The record, when it is still current: the only one a caller may act on. */
  state?: UpdateState;
  /** The record was stale and this call dropped it: say this once (no later call sees the record). */
  dropped?: string;
  /** The record is stale, but `drop` was off: what `orchid update --status` shows. */
  stale?: string;
  /** Where the install is could not be read: act on nothing this time. */
  unverified?: string;
}

const short = (x: string) => (/^[0-9a-f]{40,64}$/.test(x) ? x.slice(0, 7) : x);

/**
 * The update record if it still describes the install at `root`. A stale one is moved aside to
 * update.json.stale-<time> beside it (kept, not deleted) when `drop` is set, and `dropped` says so;
 * the move is a rename, so of several processes reading at once only one says it.
 */
export function currentUpdateRecord(shell: Shell, root: string, env: NodeJS.ProcessEnv, o: { drop: boolean }): RecordCheck {
  const state = readUpdateState(env);
  if (!state) return {};
  const where = installAt(shell, root, state);
  if ("why" in where) return { unverified: `Could not tell whether the update record still applies, so Orchid does not act on it: ${where.why}` };
  const expected = EXPECTED[state.status]?.map((k) => state[k]) ?? [];
  if (expected.includes(where.at)) return { state };
  const what = `The update record (${state.status}, ${short(state.from)} → ${short(state.to)}, from ${state.requestedAt || "an unknown time"}) no longer matches the install, which is at ${short(where.at)}`;
  if (!o.drop) return { stale: `${what}. Orchid drops it at its next start and changes nothing.` };
  const file = updateStateFile(env);
  const kept = `${file}.stale-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    renameSync(file, kept);
  } catch (err) {
    // Another process moved it first and says so; anything else leaves it unacted-on.
    if (!existsSync(file)) return {};
    return { unverified: `${what}, and it could not be moved aside (${(err as Error).message}); Orchid does not act on it.` };
  }
  // A new record written between the read and the move is not the stale one: put it back untouched.
  if (JSON.stringify(JSON.parse(readFileSync(kept, "utf8"))) !== JSON.stringify(state)) {
    if (!existsSync(file)) renameSync(kept, file);
    return {};
  }
  return { dropped: `${what}. Orchid dropped it and changed nothing; it is kept at ${kept}.` };
}
