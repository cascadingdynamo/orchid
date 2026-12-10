/**
 * The one way an Orchid process with a single stop sequence listens for stop signals (#517).
 *
 * A stop signal can arrive more than once while that sequence runs. In a terminal, Ctrl-C goes to
 * the whole foreground process group, so `orchid supervise`'s child gets SIGINT from the terminal
 * and again from its keeper; an impatient second Ctrl-C or a service manager's repeated SIGTERM
 * does the same. A one-shot handler (`process.once`) is gone after the first, so the next signal
 * fell to Node's default and killed the process mid-stop: sessions, ledger writes and the lock
 * left half done.
 *
 * So the handlers stay installed for the life of the process and only the first signal acts:
 * repeats while stopping are no-ops, said nowhere (one Ctrl-C under a keeper is two signals, so a
 * "still stopping" line or a force-exit on the third would fire on an ordinary second press).
 * A stuck stop is ended with SIGKILL. Node's signal handlers keep no process alive, so leaving
 * them installed never holds an exit.
 */

type SignalSource = Pick<NodeJS.EventEmitter, "on" | "off">;

export const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

export interface StopSignals {
  /** True once a stop signal arrived or `begin` was called. */
  readonly stopping: boolean;
  /** A stop begun another way (the dashboard's Stop, an update): later signals are no-ops too. */
  begin(): void;
  /** Take the handlers away (tests; a process that exits leaves them). */
  dispose(): void;
}

export function onStopSignals(onStop: (signal: StopSignal) => void, proc: SignalSource = process): StopSignals {
  let stopping = false;
  const handler = (signal: StopSignal) => {
    if (stopping) return;
    stopping = true;
    onStop(signal);
  };
  for (const s of STOP_SIGNALS) proc.on(s, handler);
  return {
    get stopping() {
      return stopping;
    },
    begin() {
      stopping = true;
    },
    dispose() {
      for (const s of STOP_SIGNALS) proc.off(s, handler);
    },
  };
}
