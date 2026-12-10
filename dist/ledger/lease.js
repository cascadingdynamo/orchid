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
    for (;;) {
        try {
            // A ledger write waits while other writers keep committing (src/db/sqlite.ts waitForLock), but
            // never past this wait's own deadline: then "database is locked" comes back here, and the
            // deadline check below reports the lease wait.
            const done = waitingUntil(deadline, () => {
                last = ledger.getSetting(key);
                if (heldHere(last))
                    return true;
                if (!free(last, options.startOf))
                    return false;
                return ledger.transaction(() => {
                    const now = ledger.getSetting(key);
                    if (!free(now, options.startOf))
                        return false;
                    ledger.setSetting(key, text);
                    return true;
                });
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
