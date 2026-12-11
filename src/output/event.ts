/**
 * What Orchid says while it runs, as typed events (#544 slice 2, design §2.2). Every line the
 * daemon used to print through one untyped `log` is one of these, so where it goes is decided by
 * what it is, in one place (src/output/sink.ts): the owner's terminal, the activity a window
 * collapses, or supervise.log only.
 */

/** Who the event is for. Plain `orchid supervise --no-discord` prints `owner` only; supervise.log gets all three. */
export type Audience = "owner" | "activity" | "diagnostic";

export type Severity = "info" | "notice" | "warning" | "error";

export type EventKind =
  /** The orchestrator's answer to the owner: the last text of a turn a message from the owner started. */
  | "orchestrator.reply"
  /** Every other step's text: activity, never the owner's terminal. */
  | "orchestrator.step"
  /** Actor traces, timed passes, sync results: what Orchid did on its own. */
  | "worker.activity"
  /** A question block Orchid built (src/ledger/answer-how.ts), printed as it is. */
  | "question"
  /** Warnings and errors that need or inform the owner: what Discord posts in #alerts. */
  | "alert"
  /** Start, stop, update, state changes the owner must know (halted, paused, limited). */
  | "lifecycle"
  /** Everything else: supervise.log, on demand only. */
  | "diagnostic";

export interface OrchidEvent {
  /** Monotonic per process. */
  id: number;
  /** This process: a restart is visible as a new run. */
  run: string;
  /** ISO time. */
  at: string;
  /** The project's name; absent for machine-wide events. */
  project?: string;
  kind: EventKind;
  severity: Severity;
  audience: Audience;
  /** The full text. Agent text may be in it: every sink makes it safe for where it goes (terminalSafe), unless `block`. */
  text: string;
  /** A one-line form for the terminal; the full text then goes to supervise.log, which the line names. */
  brief?: string;
  /** Orchid needs the owner: marked with NEEDS_YOU (`>>`) where the terminal is the owner's interface (#495, #503). */
  needsYou?: boolean;
  /** Text Orchid built itself, already safe and marked line by line (question blocks): printed as it is, never escaped again. */
  block?: boolean;
}

/** An event as its source hands it over: the sink numbers and times it. */
export type EventInput = Omit<OrchidEvent, "id" | "at" | "run">;
