/**
 * The one way an Orchid process with a single stop sequence listens for stop signals (#517).
 *
 * A stop signal can arrive more than once while that sequence runs. In a terminal, Ctrl+C goes to
 * the whole foreground process group, so `orchid supervise`'s child gets SIGINT from the terminal
 * and again from its keeper. A one-shot handler (`process.once`) is gone after the first, so the
 * next signal fell to Node's default and killed the process mid-stop: sessions, ledger writes and
 * the lock left half done.
 *
 * So the handlers stay installed for the life of the process, and only the first signal starts
 * the stop. The copies of one press arrive within milliseconds of each other, so a signal within
 * PRESS_GAP_MS of the last press is a copy and does nothing. A signal later than that is a
 * deliberate press: the first one says the stop is still running and how to force it, the next
 * one exits at once with 130 (128 + SIGINT), as a stuck start or stop must stay stoppable from
 * the keyboard. Node's signal handlers keep no process alive, so leaving them installed never
 * holds an exit.
 */
import { report } from "../output/report.js";

type SignalSource = Pick<NodeJS.EventEmitter, "on" | "off">;

export const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

/** Signals closer together than this are copies of one press (the terminal's and the keeper's). */
export const PRESS_GAP_MS = 1000;

/** The exit of a forced stop: 128 + SIGINT, as a shell reports a process Ctrl+C ended. */
export const FORCED_EXIT = 130;

export const STILL_STOPPING = "Still stopping... press Ctrl+C again to force.";

export interface StopSignals {
  /** True once a stop signal arrived or `begin` was called. */
  readonly stopping: boolean;
  /** A stop begun another way (the dashboard's Stop, an update): it counts as the first press. */
  begin(): void;
  /** Take the handlers away (tests; a process that exits leaves them). */
  dispose(): void;
}

export interface StopSignalOptions {
  proc?: SignalSource;
  now?: () => number;
  /** Where "Still stopping..." goes. */
  say?: (text: string) => void;
  /** A forced stop. */
  exit?: (code: number) => void;
}

export function onStopSignals(onStop: (signal: StopSignal) => void, options: StopSignalOptions = {}): StopSignals {
  const proc = options.proc ?? process;
  const now = options.now ?? Date.now;
  const say = options.say ?? ((text: string) => report("lifecycle", text));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let stopping = false;
  let lastPress = 0;
  let presses = 0;
  const handler = (signal: StopSignal) => {
    const t = now();
    if (!stopping) {
      stopping = true;
      lastPress = t;
      onStop(signal);
      return;
    }
    if (t - lastPress < PRESS_GAP_MS) return;
    lastPress = t;
    presses++;
    if (presses === 1) say(STILL_STOPPING);
    else exit(FORCED_EXIT);
  };
  for (const s of STOP_SIGNALS) proc.on(s, handler);
  return {
    get stopping() {
      return stopping;
    },
    begin() {
      if (stopping) return;
      stopping = true;
      lastPress = now();
    },
    dispose() {
      for (const s of STOP_SIGNALS) proc.off(s, handler);
    },
  };
}

/**
 * Whether a keeper sends a stop signal on to its child. Not on Windows: there `child.kill()` ends
 * the child at once (TerminateProcess), cutting its stop short, and the child shares the console,
 * so it gets Ctrl+C itself.
 */
export function forwardsStopSignals(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}
