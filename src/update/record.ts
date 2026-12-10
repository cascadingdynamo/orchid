import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { BESIDE_JOBS_DB } from "../setup/user-paths.js";
import { installedVersion, installIdentity, installKind, readUpdateState, shellGit, updateStateFile, type Shell, type UpdateState, type UpdateStatus } from "./update.js";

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
  /** The record belongs to another install sharing this state folder: neither acted on nor dropped here. */
  elsewhere?: string;
  /** Where the install is could not be read, or a stale record could not be moved aside safely: act on nothing this time. */
  unverified?: string;
}

const short = (x: string) => (/^[0-9a-f]{40,64}$/.test(x) ? x.slice(0, 7) : x);

/** The folder stale records are moved to, beside update.json (one fixed name, so the sandbox can hide it). */
export function staleUpdatesDir(env: NodeJS.ProcessEnv): string {
  return path.join(path.dirname(updateStateFile(env)), BESIDE_JOBS_DB.staleUpdates);
}

/**
 * The update record if it still describes the install at `root`. A record written for another
 * install (several checkouts can share one state folder) is left alone. A stale one is moved
 * aside into update-stale/ beside it (kept, not deleted) when `drop` is set, and `dropped` says
 * so; the move is a rename, so of several processes reading at once only one says it. This never
 * throws: what it cannot do safely comes back as `unverified`, and nothing acts on the record.
 */
export function currentUpdateRecord(shell: Shell, root: string, env: NodeJS.ProcessEnv, o: { drop: boolean }): RecordCheck {
  const state = readUpdateState(env);
  if (!state) return {};
  if (state.root && installIdentity(state.root) !== installIdentity(root)) {
    return { elsewhere: `The update record (${state.status}, ${short(state.from)} → ${short(state.to)}) is for the Orchid install at ${state.root}, not this one (${root}).` };
  }
  const where = installAt(shell, root, state);
  if ("why" in where) return { unverified: `Could not tell whether the update record still applies, so Orchid does not act on it: ${where.why}` };
  const expected = EXPECTED[state.status]?.map((k) => state[k]) ?? [];
  if (expected.includes(where.at)) return { state };
  const what = `The update record (${state.status}, ${short(state.from)} → ${short(state.to)}, from ${state.requestedAt || "an unknown time"}) no longer matches the install, which is at ${short(where.at)}`;
  if (!o.drop) return { stale: `${what}. Orchid drops it at its next start and changes nothing.` };
  try {
    return dropStale(state, env, what);
  } catch (err) {
    return { unverified: `${what}, and it could not be moved aside safely (${(err as Error).message}); Orchid does not act on it.` };
  }
}

function dropStale(state: UpdateState, env: NodeJS.ProcessEnv, what: string): RecordCheck {
  const file = updateStateFile(env);
  const dir = staleUpdatesDir(env);
  mkdirSync(dir, { recursive: true });
  const kept = path.join(dir, `update-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.json`);
  try {
    renameSync(file, kept);
  } catch (err) {
    // Another process moved it first and says so; anything else leaves it unacted-on.
    if (!existsSync(file)) return {};
    throw err;
  }
  let same = false;
  try {
    same = JSON.stringify(JSON.parse(readFileSync(kept, "utf8"))) === JSON.stringify(state);
  } catch {
    // Unreadable: not provably the stale record, so it goes back.
  }
  if (same) return { dropped: `${what}. Orchid dropped it and changed nothing; it is kept at ${kept}.` };
  // A new record written between the read and the move is not the stale one: put it back, never
  // over a record written since (a hard link fails if the name exists), and keep the moved copy
  // if that happened.
  try {
    linkSync(kept, file);
    unlinkSync(kept);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return {};
}
