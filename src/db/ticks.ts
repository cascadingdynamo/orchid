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

/** A recurring timer from everyTick(). */
export interface Tick {
  readonly label: string;
  /** Clear the timer. Safe to call more than once. */
  stop(): void;
  readonly running: boolean;
}

export interface TickOptions {
  /** Checked before each tick: false stops the timer without running it (e.g. `() => ledger.isOpen`). */
  live?: () => boolean;
  /** Keep the process alive while the timer runs. Off by default, as the timers here always were. */
  keepAlive?: boolean;
  /** Where a failure goes that is not a closed database (an alert, the daemon's log); the timer keeps running. */
  onError?: (err: unknown) => void;
}

const running = new Set<Tick>();

/**
 * True for the errors SQLite gives once its database (or a statement of it) is closed. By message:
 * their code, ERR_INVALID_STATE, is one Node also uses for streams and fetch.
 */
export function isClosedDbError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && /database is not open|statement has been finalized/i.test(message);
}

/** Run `fn` every `ms` until stopped, or until what it touches has closed. `label` names it in leak reports. */
export function everyTick(label: string, fn: () => unknown, ms: number, options: TickOptions = {}): Tick {
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick: Tick = {
    label,
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      running.delete(tick);
    },
    get running() {
      return timer !== undefined;
    },
  };
  /** The database closed under the tick: stop, nothing to tell. */
  const closed = (err: unknown) => (options.live !== undefined && !options.live()) || isClosedDbError(err);
  const failed = (err: unknown, async: boolean) => {
    if (closed(err)) {
      tick.stop();
      return;
    }
    if (options.onError) options.onError(err);
    else if (async) report("diagnostic", `${label} failed: ${errorText(err)}`, { severity: "error" });
    else throw err;
  };
  const settle = (value: unknown) => {
    if (value && typeof (value as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(value).catch((err) => {
        try {
          failed(err, true);
        } catch (thrown) {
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
    let out: unknown;
    try {
      out = fn();
    } catch (err) {
      failed(err, false);
      return;
    }
    if (Array.isArray(out)) out.forEach(settle);
    else settle(out);
  }, ms);
  if (!options.keepAlive) timer.unref?.();
  running.add(tick);
  return tick;
}

/** The ticks running now, for leak checks. */
export function runningTicks(): Tick[] {
  return [...running];
}
