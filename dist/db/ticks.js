/**
 * Recurring timers that touch a database (the ledger, mostly). A timer outlives its database when
 * the database closes first: shutdown out of order, or a test whose teardown closed it. Its next
 * tick then throws "database is not open" (ERR_INVALID_STATE) from inside a timer, where nothing
 * can catch it and the process dies (#178, #193).
 *
 * everyTick() is setInterval for those timers. Before each tick it asks `live` whether what the
 * tick touches is still open, and stops itself when it is not. A tick (or a promise it returns)
 * that fails stops the timer, silently, only when the database really closed: `live` is now false,
 * or the error is SQLite's own closed-database message. Any other error leaves the timer running
 * and goes to `onError`; without one, a tick's throw is thrown as before and a failed promise is
 * logged (never an unhandled rejection). Every running tick is listed, so tests can fail on one
 * left running (test/setup-env.ts).
 */
import { errorText, report } from "../output/report.js";
const running = new Set();
/**
 * True for the errors SQLite gives once its database (or a statement of it) is closed. By message:
 * their code, ERR_INVALID_STATE, is one Node also uses for streams and fetch.
 */
export function isClosedDbError(err) {
    if (!err || typeof err !== "object")
        return false;
    const message = err.message;
    return typeof message === "string" && /database is not open|statement has been finalized/i.test(message);
}
/** Run `fn` every `ms` until stopped, or until what it touches has closed. `label` names it in leak reports. */
export function everyTick(label, fn, ms, options = {}) {
    let timer;
    const tick = {
        label,
        stop() {
            if (timer)
                clearInterval(timer);
            timer = undefined;
            running.delete(tick);
        },
        get running() {
            return timer !== undefined;
        },
    };
    /** The database closed under the tick: stop, nothing to tell. */
    const closed = (err) => (options.live !== undefined && !options.live()) || isClosedDbError(err);
    const failed = (err, async) => {
        if (closed(err)) {
            tick.stop();
            return;
        }
        if (options.onError)
            options.onError(err);
        else if (async)
            report("diagnostic", `${label} failed: ${errorText(err)}`, { severity: "error" });
        else
            throw err;
    };
    const settle = (value) => {
        if (value && typeof value.then === "function") {
            void Promise.resolve(value).catch((err) => {
                try {
                    failed(err, true);
                }
                catch (thrown) {
                    report("diagnostic", `${label} failed: ${errorText(thrown)}`, { severity: "error" });
                }
            });
        }
    };
    timer = setInterval(() => {
        if (options.live && !options.live()) {
            tick.stop();
            return;
        }
        let out;
        try {
            out = fn();
        }
        catch (err) {
            failed(err, false);
            return;
        }
        if (Array.isArray(out))
            out.forEach(settle);
        else
            settle(out);
    }, ms);
    if (!options.keepAlive)
        timer.unref?.();
    running.add(tick);
    return tick;
}
/** The ticks running now, for leak checks. */
export function runningTicks() {
    return [...running];
}
