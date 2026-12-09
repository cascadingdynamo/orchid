import { holderGone, isOwnProcess, ownHolder, parseHolder, type Holder } from "../fs/process-holder.js";
import type { Ledger } from "./ledger.js";
import { inWriteTransaction, waitingUntil } from "./open.js";

/**
 * A lease in the project's ledger between Orchid's processes (#324, #369; #317 class 3): the
 * daemon, each hook process and `orchid undo` all reach the same work on backup.git, and all of
 * them hold the project's ledger. The lease is one row (`lease:<name>` in kv) naming its holder
 * (src/fs/process-holder.ts). It replaced a lock made of folders and renames: a filesystem has no
 * compare-and-swap, so that lock needed temporary folders, takeover markers, sweeps and per-OS
 * rename rules to act like one, and each was a place to get wrong. SQLite gives it whole:
 *
 * - **Claimed** in one short write transaction (BEGIN IMMEDIATE): the row is written only when
 *   there is none, or its holder is provably gone (holderGone: never a live one, never another
 *   host's, no clock read). A row is written whole, so none is ever seen half written.
 * - **The work runs between two transactions**, never inside one: it runs git (a fetch, a gc),
 *   which never runs under the ledger's write lock (#372). Claiming inside an open write
 *   transaction is refused.
 * - **Released** by its holder only, in a `finally`: the row is deleted where it still names this
 *   holder. Should that delete fail, the row still names this live process; this process is
 *   never shut out by it: it keeps the tokens of the leases it holds now (`held`), and a row
 *   naming this process with a token it does not hold now is free to it. Other processes wait
 *   until it claims again (its next claim replaces the row, and releases it) or ends.
 * - **Not reentrant:** a claim of a lease this process already holds would wait on itself; it is
 *   refused at once.
 * - **Waiting** reads the row a few times a second, each read its own short read transaction, up
 *   to `waitMs`, timed on the monotonic clock (a wall-clock step neither ends the wait early nor
 *   makes it endless); past that it throws an error with `code` LEASE_WAIT, and the caller fails
 *   as a failed write would (a snapshot that fails makes every delete ask, and says another Orchid
 *   process held backup.git).
 * - A ledger that cannot be read or written fails the same way, with the reason. A ledger reset
 *   (the row gone) is like a holder that crashed: the next claim takes the lease.
 *
 * Waiting is synchronous: the callers are synchronous chains of git spawns (a snapshot pass, a
 * prune) that already block the daemon's event loop while they run.
 */
export interface LeaseOptions {
  /** How long to wait for the lease before giving up (ms). */
  waitMs?: number;
  /** Reads a process's start (tests replace it). */
  startOf?: (pid: number) => string | undefined;
}

const POLL_MS = 50;

/** The `code` of the error a lease wait that ran out throws. */
export const LEASE_WAIT = "ORCHID_LEASE_WAIT";

/** The tokens of the leases this process holds now: a row naming this process with any other token is one it failed to release. */
const held = new Set<string>();

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether a lease row can be taken: none, one that names no holder (only a damaged ledger holds one), or a holder provably gone. */
function free(text: string | undefined, startOf: LeaseOptions["startOf"]): boolean {
  if (text === undefined) return true;
  const h = parseHolder(text);
  if (!h) return true;
  // This process's own row from a release that failed: nothing here holds it now.
  if (isOwnProcess(h)) return !held.has(h.token);
  return holderGone(h, startOf);
}

/** Whether the row names a lease this process holds now. */
function heldHere(text: string | undefined): boolean {
  const h = parseHolder(text);
  return !!h && isOwnProcess(h) && held.has(h.token);
}

const busy = (err: unknown) => /database is locked|busy/i.test((err as Error).message);

/** Run `fn` holding the ledger lease `name`. */
export function withLease<T>(ledger: Ledger, name: string, fn: () => T, options: LeaseOptions = {}): T {
  if (inWriteTransaction()) throw new Error(`Orchid cannot take the ${name} lease inside a ledger write transaction: the work under it runs git, which never runs under the ledger's write lock.`);
  const key = `lease:${name}`;
  const self: Holder = ownHolder();
  const text = JSON.stringify(self);
  const unavailable = (err: unknown) => new Error(`Orchid could not use the ledger for the ${name} lease (${(err as Error).message}); the work it guards did not run.`, { cause: err });
  // The wait's own limit; never part of judging a holder.
  const waitMs = options.waitMs ?? 30_000;
  const deadline = performance.now() + waitMs;
  let last: string | undefined;
  for (;;) {
    try {
      // A ledger write waits while other writers keep committing (src/db/sqlite.ts waitForLock), but
      // never past this wait's own deadline: then "database is locked" comes back here, and the
      // deadline check below reports the lease wait.
      const done = waitingUntil(deadline, () => {
        last = ledger.getSetting(key);
        if (heldHere(last)) return true;
        if (!free(last, options.startOf)) return false;
        return ledger.transaction(() => {
          const now = ledger.getSetting(key);
          if (!free(now, options.startOf)) return false;
          ledger.setSetting(key, text);
          return true;
        });
      });
      if (done) break;
    } catch (err) {
      if (!busy(err)) throw unavailable(err);
    }
    if (performance.now() >= deadline) throw Object.assign(new Error(`Orchid waited ${waitMs} ms for the ${name} lease, held by another Orchid process (${last ?? "unreadable"}).`), { code: LEASE_WAIT });
    sleep(POLL_MS);
  }
  if (heldHere(last)) throw new Error(`Orchid already holds the ${name} lease in this process; a claim inside its own work would wait on itself.`);
  held.add(self.token);
  // The token is dropped whether or not the delete worked: a row left behind is then free to this process (free).
  const release = () => {
    try {
      ledger.db.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(key, text);
    } finally {
      held.delete(self.token);
    }
  };
  let result: T;
  try {
    result = fn();
  } catch (err) {
    try {
      release();
    } catch (releaseErr) {
      process.emitWarning(`Orchid could not release the ${name} lease (${(releaseErr as Error).message}); other Orchid processes wait until this process takes it again or ends.`, { code: "ORCHID_LEASE" });
    }
    throw err;
  }
  try {
    release();
  } catch (err) {
    throw new Error(`Orchid could not release the ${name} lease (${(err as Error).message}); other Orchid processes wait until this process takes it again or ends.`);
  }
  return result;
}
