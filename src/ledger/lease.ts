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
 * - **Waiters take turns, first come first served** (#549). A waiter that finds the lease taken
 *   writes its place in line: a row `lease-wait:<name>:<token>` naming it, with a number one past
 *   the line's last. The lease is claimed only by the waiter first in line among the places still
 *   live; a claim by a process not in line waits while anyone is in line. Without the line the
 *   lease barged: a holder that releases and claims again at once (a run of snapshot passes) always
 *   beat waiters that read the row a few times a second, so one waiter could sit out its whole
 *   `waitMs` behind two busy processes (#549: a Windows runner, each turn a few hundred ms, the
 *   third process waited past 20 s). In line, a waiter waits for at most the turns of those ahead.
 * - **One rule says whether a place is live** (livePlace), for every reader of the line: the
 *   claim's check of who is first, and the claim's removal of dead places. A place is live while
 *   its waiter is not provably gone (holderGone, as for a holder) and its row keeps changing: a
 *   waiter rewrites its place with a new beat every REFRESH_MS, and a reader that has seen the
 *   same row for PLACE_STALE_MS on its own monotonic clock skips it. So a place outlives its
 *   waiter by a few seconds at most, whatever left it: a crash, a waiter whose pid was reused (on
 *   Windows no start is recorded), another host's waiter, or a give-up whose removal failed. No
 *   wall clock is read: readers never compare clocks, only whether the row moved. A waiter checks
 *   its own place on each read; gone (a ledger reset, or a reader that judged it dead), it takes a
 *   new one. Its place is removed when it claims, and in a `finally` when it gives up, that
 *   removal bounded by the wait's own deadline (a little past it at most, as for any write here):
 *   a giving-up waiter never waits behind a busy ledger past `waitMs`, and a place it failed to
 *   remove is free to this process at once and dead to the rest once it stops moving.
 * - A ledger this process cannot write (one opened read-only) still waits as before the line: a
 *   place it cannot write is not taken, and the wait reads the row until `waitMs`.
 * - **Waiting** reads the row a few times a second, each read its own short read transaction, up
 *   to `waitMs`, timed on the monotonic clock (a wall-clock step neither ends the wait early nor
 *   makes it endless); past that it throws an error with `code` LEASE_WAIT, and the caller fails
 *   as a failed write would (a snapshot that fails makes every delete ask, and says another Orchid
 *   process held backup.git).
 * - A ledger that cannot be read, or a free lease that cannot be written, fails the same way, with
 *   the reason. A ledger reset (the row gone) is like a holder that crashed: the next claim takes
 *   the lease.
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

/** The tokens of this process's places in line now: a place naming this process with any other token is one it failed to remove. */
const waiting = new Set<string>();

/** How often a waiter rewrites its place with a new beat, so readers see it is still there. */
const REFRESH_MS = 250;
/** How long a reader sees a place unchanged before it counts as dead: many beats, so a slow or busy waiter keeps its place. */
export const PLACE_STALE_MS = 2_000;
/** How far past the wait's deadline removing a place may wait for the ledger's write lock. */
const LEAVE_GRACE_MS = 250;

const waitPrefix = (name: string) => `lease-wait:${name}:`;

interface Place {
  key: string;
  value: string;
  holder: Holder | undefined;
  ticket: number;
}

/** The line for lease `name`, in order. A place that does not parse is never ahead of anyone (only a damaged ledger holds one). */
function line(ledger: Ledger, name: string): Place[] {
  return ledger
    .settingsWithPrefix(waitPrefix(name))
    .map(({ key, value }) => {
      let ticket = Number.POSITIVE_INFINITY;
      try {
        const t = (JSON.parse(value) as { ticket?: unknown }).ticket;
        if (typeof t === "number" && Number.isFinite(t)) ticket = t;
      } catch {
        /* not a place: never ahead */
      }
      return { key, value, holder: parseHolder(value), ticket };
    })
    .sort((a, b) => a.ticket - b.ticket || (a.key < b.key ? -1 : 1));
}

/**
 * What one claim has seen of the line: each place's row and since when (performance.now()) it has
 * been that row. A place whose row has not moved for PLACE_STALE_MS is dead to this claim.
 */
type Sightings = Map<string, { value: string; since: number }>;

/**
 * The one rule for whether a place in line is live, used by every reader of the line: it names a
 * waiter that is not provably gone (holderGone), is not a place this process left behind, and has
 * moved within PLACE_STALE_MS as this claim has seen it.
 */
function livePlace(p: Place, startOf: LeaseOptions["startOf"], seen: Sightings): boolean {
  if (!p.holder || p.ticket === Number.POSITIVE_INFINITY) return false;
  if (isOwnProcess(p.holder)) return waiting.has(p.holder.token);
  if (holderGone(p.holder, startOf)) return false;
  const now = performance.now();
  const s = seen.get(p.key);
  if (!s || s.value !== p.value) {
    seen.set(p.key, { value: p.value, since: now });
    return true;
  }
  return now - s.since < PLACE_STALE_MS;
}

/** Whether a claim by `token` waits for someone ahead of it in line: anyone in line, when `token` has no place. */
function behind(places: Place[], token: string, startOf: LeaseOptions["startOf"], seen: Sightings): boolean {
  for (const p of places) {
    if (p.holder?.token === token && isOwnProcess(p.holder)) return false;
    if (livePlace(p, startOf, seen)) return true;
  }
  return false;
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
  // This claim's place in line, once it has one (its key names this claim's token).
  const place = `${waitPrefix(name)}${self.token}`;
  const seen: Sightings = new Map();
  let queued = false;
  // Set when this process cannot write a place (a read-only ledger): it then waits without one.
  let placeless = false;
  let ticket = 0;
  let beat = 0;
  let beatAt = 0;
  const writePlace = () => {
    ledger.setSetting(place, JSON.stringify({ ...self, ticket, beat: ++beat }));
    beatAt = performance.now();
  };
  const leaveLine = () => {
    if (!queued) return;
    // Dropped first: a place left behind is then free to this process, whether or not the delete works.
    waiting.delete(self.token);
    queued = false;
    try {
      // Bounded like every write of the wait: a busy ledger never keeps a giving-up waiter past its deadline.
      waitingUntil(Math.max(deadline, performance.now()) + LEAVE_GRACE_MS, () => ledger.db.prepare("DELETE FROM kv WHERE key = ?").run(place));
    } catch {
      /* a place left behind stops moving, so every other reader skips it within PLACE_STALE_MS (livePlace) */
    }
  };
  try {
    for (;;) {
      try {
        // A ledger write waits while other writers keep committing (src/db/sqlite.ts waitForLock), but
        // never past this wait's own deadline: then "database is locked" comes back here, and the
        // deadline check below reports the lease wait.
        const done = waitingUntil(deadline, () => {
          last = ledger.getSetting(key);
          if (heldHere(last)) return true;
          const places = line(ledger, name);
          // This claim's place was removed by someone else (a ledger reset, or judged dead): it takes a new one below.
          if (queued && !places.some((p) => p.key === place)) {
            waiting.delete(self.token);
            queued = false;
          }
          const mayClaim = (row: string | undefined, ps: Place[]) => free(row, options.startOf) && !behind(ps, self.token, options.startOf, seen);
          if (mayClaim(last, places)) {
            const claimed = ledger.transaction(() => {
              const now = line(ledger, name);
              if (!mayClaim(ledger.getSetting(key), now)) return false;
              ledger.setSetting(key, text);
              // Dead places, and this claim's own, leave the line with the claim.
              for (const p of now) if (p.key === place || !livePlace(p, options.startOf, seen)) ledger.setSetting(p.key, undefined);
              return true;
            });
            if (claimed) {
              waiting.delete(self.token);
              queued = false;
              return true;
            }
          }
          if (!queued && !placeless) {
            try {
              ledger.transaction(() => {
                ticket = line(ledger, name).reduce((max, p) => (p.ticket === Number.POSITIVE_INFINITY ? max : Math.max(max, p.ticket)), 0) + 1;
                writePlace();
              });
              waiting.add(self.token);
              queued = true;
            } catch (err) {
              if (busy(err)) throw err;
              // A place this process cannot write: it waits without one, as before the line.
              placeless = true;
            }
          } else if (queued && performance.now() - beatAt >= REFRESH_MS) {
            ledger.transaction(() => {
              // Rewritten only while it is still there: a place removed meanwhile is taken again on the next read.
              if (ledger.getSetting(place) !== undefined) writePlace();
            });
          }
          return false;
        });
        if (done) break;
      } catch (err) {
        if (!busy(err)) throw unavailable(err);
      }
      if (performance.now() >= deadline) throw Object.assign(new Error(`Orchid waited ${waitMs} ms for the ${name} lease, held by another Orchid process (${last ?? "unreadable"}).`), { code: LEASE_WAIT });
      sleep(POLL_MS);
    }
  } finally {
    leaveLine();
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
