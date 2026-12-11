import { NEEDS_YOU, terminalSafe } from "../ledger/answer-how.js";
import { appendLog } from "../cli/pipes.js";
import type { EventInput, EventKind, OrchidEvent, Severity } from "./event.js";

/**
 * Where Orchid's events go (#544 slice 2, design §2.5). Nothing in src writes to the console except
 * through a sink, the stderr fallback in report.ts, and the few writers the console guard lists
 * (test/output/console-guard.test.ts).
 *
 * - PlainSink: `orchid supervise --no-discord`. The terminal gets owner lines only (owner lines,
 *   alerts, lifecycle, question blocks), each `>>`-marked when Orchid needs the owner; supervise.log
 *   gets every event, so the log is complete.
 * - LineSink: every event on one writer, as the daemon printed it before. With Discord (the
 *   terminal is not the owner's interface there) and in tests.
 * - FileSink: supervise.log.
 * - MemorySink: tests.
 * - The keeper's link to a window (LinkSink) comes with the window (#544 slice 4).
 */
export interface EventSink {
  emit(e: EventInput): void;
}

const RUN = String(process.pid);
let nextId = 0;

/** The event with its number, run and time. */
export function stamp(e: EventInput): OrchidEvent {
  return { ...e, id: ++nextId, run: RUN, at: new Date().toISOString() };
}

/** One event as a plain line, safe for a terminal: `[project] text`, or Orchid's own block as it is. */
export function plainLine(e: EventInput, text = e.text): string {
  if (e.block) return text;
  return terminalSafe(`${e.project ? `[${e.project}] ` : ""}${text}`);
}

/** The terminal's form: the brief one with a pointer to the full text when there is a log, marked when Orchid needs the owner and `mark` is on. */
function terminalLine(e: EventInput, mark: boolean, where?: string): string {
  const line = plainLine(e, e.brief && where ? `${e.brief} Full text: ${where}` : e.text);
  return mark && e.needsYou && !e.block ? `${NEEDS_YOU} ${line}` : line;
}

/** Where the full text of a brief line goes, and where that is, for the line to name. */
export interface DetailLog {
  write(text: string): void;
  where: string;
}

/**
 * Every event on one writer, as the daemon always printed it: one line each, a brief line's full
 * text in `detail` when there is one. `mark`: the terminal is the owner's interface (no Discord).
 */
export class LineSink implements EventSink {
  constructor(
    private readonly out: (line: string) => void,
    private readonly o: { mark: boolean; detail?: DetailLog },
  ) {}

  emit(e: EventInput): void {
    if (e.brief && this.o.detail) this.o.detail.write(plainLine(e));
    this.out(terminalLine(e, this.o.mark, this.o.detail?.where));
  }
}

/** supervise.log: every event, with its time. */
export class FileSink implements EventSink {
  constructor(
    readonly where: string,
    private readonly append: (file: string, text: string) => void = appendLog,
  ) {}

  emit(e: EventInput): void {
    this.append(this.where, `${new Date().toISOString()} ${plainLine(e)}`);
  }
}

/**
 * `orchid supervise --no-discord`: the owner's terminal shows what is for the owner, marked when
 * Orchid needs them; per-step text, traces, timed passes, Discord setup and timer failures go to
 * the log only. The log gets every event, the printed ones too.
 */
export class PlainSink implements EventSink {
  constructor(
    private readonly out: (line: string) => void,
    private readonly log: FileSink,
  ) {}

  emit(e: EventInput): void {
    this.log.emit(e);
    if (e.audience === "owner") this.out(terminalLine(e, true, this.log.where));
  }
}

/** Tests: every event, stamped, in order. */
export class MemorySink implements EventSink {
  readonly events: OrchidEvent[] = [];

  emit(e: EventInput): void {
    this.events.push(stamp(e));
  }

  /** The lines a terminal would print, with PlainSink's rule (owner only) or every one. */
  lines(o: { ownerOnly?: boolean } = {}): string[] {
    return this.events.filter((e) => !o.ownerOnly || e.audience === "owner").map((e) => terminalLine(e, true));
  }
}

/** This process's standard output, one line per call: the daemon's writer when it is given none. */
export const stdoutLine = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

/** The error output, one line per call: report's writer before a sink is installed. */
export const stderrLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** What a caller says, by what it is; each picks the kind, audience and severity once, here. */
export interface Say {
  /** A reply to a turn the owner started. */
  reply(text: string): void;
  /** The orchestrator's text from any other step: activity. */
  step(text: string): void;
  /** What Orchid did on its own: activity. */
  activity(text: string): void;
  /** Start, stop, update, and the states the owner must know. */
  lifecycle(text: string, o?: { severity?: Severity }): void;
  /** What Discord posts in #alerts: the owner sees it on whichever surface they use. */
  alert(text: string, o?: { severity?: Severity; brief?: string; needsYou?: boolean }): void;
  /** Orchid needs the owner: marked. */
  needsYou(text: string): void;
  /** A question block Orchid built, printed as it is. */
  question(block: string): void;
  /** supervise.log only. */
  diag(text: string, o?: { severity?: Severity }): void;
}

/** A Say that emits to `sink`, for `project` (none: machine-wide). */
export function sayTo(sink: EventSink, project?: string): Say {
  const emit = (kind: EventKind, audience: EventInput["audience"], severity: Severity, text: string, extra: Partial<EventInput> = {}) => sink.emit({ project, kind, audience, severity, text, ...extra });
  return {
    reply: (text) => emit("orchestrator.reply", "owner", "info", text),
    step: (text) => emit("orchestrator.step", "activity", "info", text),
    activity: (text) => emit("worker.activity", "activity", "info", text),
    lifecycle: (text, o) => emit("lifecycle", "owner", o?.severity ?? "info", text),
    alert: (text, o) => emit("alert", "owner", o?.severity ?? "notice", text, { brief: o?.brief, needsYou: o?.needsYou }),
    needsYou: (text) => emit("alert", "owner", "warning", text, { needsYou: true }),
    question: (block) => emit("question", "owner", "notice", block, { block: true }),
    diag: (text, o) => emit("diagnostic", "diagnostic", o?.severity ?? "info", text),
  };
}
