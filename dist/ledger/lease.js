import { holderGone, ownHolder, parseHolder } from "../fs/process-holder.js";
import { inWriteTransaction } from "./open.js";
const POLL_MS = 50;
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/** Whether a lease row can be taken: none, one that names no holder (only a damaged ledger holds one), or a holder provably gone. */
function free(text, startOf) {
    if (text === undefined)
        return true;
    const h = parseHolder(text);
    return !h || holderGone(h, startOf);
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
    const deadline = Date.now() + (options.waitMs ?? 30_000);
    let last;
    for (;;) {
        try {
            last = ledger.getSetting(key);
            if (free(last, options.startOf)) {
                const took = ledger.transaction(() => {
                    const now = ledger.getSetting(key);
                    if (!free(now, options.startOf))
                        return false;
                    ledger.setSetting(key, text);
                    return true;
                });
                if (took)
                    break;
            }
        }
        catch (err) {
            if (!busy(err))
                throw unavailable(err);
        }
        if (Date.now() >= deadline)
            throw new Error(`Orchid waited ${options.waitMs ?? 30_000} ms for the ${name} lease, held by another Orchid process (${last ?? "unreadable"}).`);
        sleep(POLL_MS);
    }
    const release = () => ledger.db.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(key, text);
    let result;
    try {
        result = fn();
    }
    catch (err) {
        try {
            release();
        }
        catch (releaseErr) {
            process.emitWarning(`Orchid could not release the ${name} lease (${releaseErr.message}); other Orchid processes take it once this process has ended.`, { code: "ORCHID_LEASE" });
        }
        throw err;
    }
    try {
        release();
    }
    catch (err) {
        throw new Error(`Orchid could not release the ${name} lease (${err.message}); other Orchid processes take it once this process has ended.`);
    }
    return result;
}
