/**
 * What keeps a long-running Orchid process up: one explicit hold, taken when the daemon starts
 * and released by its stop (#515).
 *
 * Node ends a process once nothing holds its event loop: an `await` still pending then ends it
 * with 13 ("unsettled top-level await"). The daemon's own timers are unref'd, so a daemon whose
 * projects are all watch-only (no supervisor, no session, no Discord bot) held nothing and exited
 * right after it started. Its lifetime no longer depends on whichever handles happen to be open:
 * this hold is the one thing that says it runs, until stop() lets it go.
 */
export interface KeepAlive {
  /** True until release(). */
  readonly held: boolean;
  /** Settles when the hold is released. */
  readonly released: Promise<void>;
  /** Let the process end once nothing else runs. A second call changes nothing. */
  release(): void;
}

/** The longest delay a Node timer takes (about 24.8 days); it only needs to exist. */
const MAX_DELAY = 2 ** 31 - 1;

export function holdOpen(): KeepAlive {
  // A ref'd timer is the cheapest handle that holds the event loop open; it never does anything.
  let timer: ReturnType<typeof setInterval> | undefined = setInterval(() => {}, MAX_DELAY);
  let settle!: () => void;
  const released = new Promise<void>((resolve) => (settle = resolve));
  return {
    get held() {
      return timer !== undefined;
    },
    released,
    release() {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
      settle();
    },
  };
}
