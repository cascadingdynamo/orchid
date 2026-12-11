import { holderGone, isOwnProcess, ownHolder, parseHolder } from "../fs/process-holder.js";
import { inWriteTransaction, waitingUntil } from "./open.js";
const POLL_MS = 50;
/** The `code` of the error a lease wait that ran out throws. */
export const LEASE_WAIT = "ORCHID_LEASE_WAIT";
/** The tokens of the leases this process holds now: a row naming this process with any other token is one it failed to release. */
const held = new Set();
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/** Whether a lease row can be taken: none, one that names no holder (only a damaged ledger holds one), or a holder provably gone. */
function free(text, startOf) {
    if (text === undefined)
        return true;
    const h = parseHolder(text);
    if (!h)
        return true;
    // This process's own row from a release that failed: nothing here holds it now.
    if (isOwnProcess(h))
        return !held.has(h.token);
    return holderGone(h, startOf);
}
/** The tokens of this process's places in line now: a place naming this process with any other token is one it failed to remove. */
const waiting = new Set();
/** How often a waiter rewrites its place with a new beat, so readers see it is still there. */
const REFRESH_MS = 250;
/** How long a reader sees a place unchanged before it counts as dead: many beats, so a slow or busy waiter keeps its place. */
export const PLACE_STALE_MS = 2_000;
/** How far past the wait's deadline removing a place may wait for the ledger's write lock. */
const LEAVE_GRACE_MS = 250;
const waitPrefix = (name) => `lease-wait:${name}:`;
/** The line for lease `name`, in order. A place that does not parse is never ahead of anyone (only a damaged ledger holds one). */
function line(ledger, name) {
    return ledger
        .settingsWithPrefix(waitPrefix(name))
        .map(({ key, value }) => {
        let ticket = Number.POSITIVE_INFINITY;
        try {
            const t = JSON.parse(value).ticket;
            if (typeof t === "number" && Number.isFinite(t))
                ticket = t;
        }
        catch {
            /* not a place: never ahead */
        }
        return { key, value, holder: parseHolder(value), ticket };
    })
        .sort((a, b) => a.ticket - b.ticket || (a.key < b.key ? -1 : 1));
}
/**
 * The one rule for whether a place in line is live, used by every reader of the line: it names a
 * waiter that is not provably gone (holderGone), is not a place this process left behind, and has
 * moved within PLACE_STALE_MS as this claim has seen it.
 */
function livePlace(p, startOf, seen) {
    if (!p.holder || p.ticket === Number.POSITIVE_INFINITY)
        return false;
    if (isOwnProcess(p.holder))
        return waiting.has(p.holder.token);
    if (holderGone(p.holder, startOf))
        return false;
    const now = performance.now();
    const s = seen.get(p.key);
    if (!s || s.value !== p.value) {
        seen.set(p.key, { value: p.value, since: now });
        return true;
    }
    return now - s.since < PLACE_STALE_MS;
}
/** Whether a claim by `token` waits for someone ahead of it in line: anyone in line, when `token` has no place. */
function behind(places, token, startOf, seen) {
    for (const p of places) {
        if (p.holder?.token === token && isOwnProcess(p.holder))
            return false;
        if (livePlace(p, startOf, seen))
            return true;
    }
    return false;
}
/** Whether the row names a lease this process holds now. */
function heldHere(text) {
    const h = parseHolder(text);
    return !!h && isOwnProcess(h) && held.has(h.token);
}
const busy = (err) => /database is locked|busy/i.test(err.message);
/** Run `fn` holding the ledger lease `name`. */
export function withLease(ledger, name, fn, options = {}) {
    if (inWriteTransaction())
        throw new Error(`Orchid cannot take the ${name} lease inside a ledger write transaction: the work under it runs git, which never runs under the ledger's write lock.`);
    const key = `lease:${name}`;
    const self = ownHolder();
    const text = JSON.stringify(self);
    const unavailable = (err) => new Error(`Orchid could not use the ledger for the ${name} lease (${err.message}); the work it guards did not run.`, { cause: err });
    // The wait's own limit; never part of judging a holder.
    const waitMs = options.waitMs ?? 30_000;
    const deadline = performance.now() + waitMs;
    let last;
    // This claim's place in line, once it has one (its key names this claim's token).
    const place = `${waitPrefix(name)}${self.token}`;
    const seen = new Map();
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
        if (!queued)
            return;
        // Dropped first: a place left behind is then free to this process, whether or not the delete works.
        waiting.delete(self.token);
        queued = false;
        try {
            // Bounded like every write of the wait: a busy ledger never keeps a giving-up waiter past its deadline.
            waitingUntil(Math.max(deadline, performance.now()) + LEAVE_GRACE_MS, () => ledger.db.prepare("DELETE FROM kv WHERE key = ?").run(place));
        }
        catch {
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
                    if (heldHere(last))
                        return true;
                    const places = line(ledger, name);
                    // This claim's place was removed by someone else (a ledger reset, or judged dead): it takes a new one below.
                    if (queued && !places.some((p) => p.key === place)) {
                        waiting.delete(self.token);
                        queued = false;
                    }
                    const mayClaim = (row, ps) => free(row, options.startOf) && !behind(ps, self.token, options.startOf, seen);
                    if (mayClaim(last, places)) {
                        const claimed = ledger.transaction(() => {
                            const now = line(ledger, name);
                            if (!mayClaim(ledger.getSetting(key), now))
                                return false;
                            ledger.setSetting(key, text);
                            // Dead places, and this claim's own, leave the line with the claim.
                            for (const p of now)
                                if (p.key === place || !livePlace(p, options.startOf, seen))
                                    ledger.setSetting(p.key, undefined);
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
                        }
                        catch (err) {
                            if (busy(err))
                                throw err;
                            // A place this process cannot write: it waits without one, as before the line.
                            placeless = true;
                        }
                    }
                    else if (queued && performance.now() - beatAt >= REFRESH_MS) {
                        ledger.transaction(() => {
                            // Rewritten only while it is still there: a place removed meanwhile is taken again on the next read.
                            if (ledger.getSetting(place) !== undefined)
                                writePlace();
                        });
                    }
                    return false;
                });
                if (done)
                    break;
            }
            catch (err) {
                if (!busy(err))
                    throw unavailable(err);
            }
            if (performance.now() >= deadline)
                throw Object.assign(new Error(`Orchid waited ${waitMs} ms for the ${name} lease, held by another Orchid process (${last ?? "unreadable"}).`), { code: LEASE_WAIT });
            sleep(POLL_MS);
        }
    }
    finally {
        leaveLine();
    }
    if (heldHere(last))
        throw new Error(`Orchid already holds the ${name} lease in this process; a claim inside its own work would wait on itself.`);
    held.add(self.token);
    // The token is dropped whether or not the delete worked: a row left behind is then free to this process (free).
    const release = () => {
        try {
            ledger.db.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(key, text);
        }
        finally {
            held.delete(self.token);
        }
    };
    let result;
    try {
        result = fn();
    }
    catch (err) {
        try {
            release();
        }
        catch (releaseErr) {
            process.emitWarning(`Orchid could not release the ${name} lease (${releaseErr.message}); other Orchid processes wait until this process takes it again or ends.`, { code: "ORCHID_LEASE" });
        }
        throw err;
    }
    try {
        release();
    }
    catch (err) {
        throw new Error(`Orchid could not release the ${name} lease (${err.message}); other Orchid processes wait until this process takes it again or ends.`);
    }
    return result;
}
