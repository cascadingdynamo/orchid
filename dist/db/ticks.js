/**
 * Recurring timers that touch a database (the ledger, mostly). A timer outlives its database when
 * the database closes first: shutdown out of order, or a test whose teardown closed it. Its next
 * tick then throws "database is not open" (ERR_INVALID_STATE) from inside a timer, where nothing
 * can catch it and the process dies (#178, #193).
 *
 * everyTick() is setInterval for those timers. Before each tick it asks `live` whether what the
 * tick touches is still open, and stops itself when it is not; a tick (or the promise it returns)
 * that fails because the database closed under it also stops the timer instead of throwing. Any
 * other error is thrown as before. Every running tick is listed, so tests can fail on one left
 * running (test/setup-env.ts).
 */
const running = new Set();
/** True for the errors SQLite gives once its database (or a statement of it) is closed. */
export function isClosedDbError(err) {
    if (!err || typeof err !== "object")
        return false;
    if (err.code === "ERR_INVALID_STATE")
        return true;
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
    const failed = (err) => {
        if (isClosedDbError(err)) {
            tick.stop();
            return;
        }
        throw err;
    };
    const settle = (value) => {
        if (value && typeof value.then === "function")
            void Promise.resolve(value).catch(failed);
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
            failed(err);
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
