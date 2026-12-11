import { NEEDS_YOU, terminalSafe } from "../ledger/answer-how.js";
import { appendLog } from "../cli/pipes.js";
const RUN = String(process.pid);
let nextId = 0;
/** The event with its number, run and time. */
export function stamp(e) {
    return { ...e, id: ++nextId, run: RUN, at: new Date().toISOString() };
}
/** One event as a plain line, safe for a terminal: `[project] text`, or Orchid's own block as it is. */
export function plainLine(e, text = e.text) {
    if (e.block)
        return text;
    return terminalSafe(`${e.project ? `[${e.project}] ` : ""}${text}`);
}
/** The terminal's form: the brief one with a pointer to the full text when there is a log, marked when Orchid needs the owner and `mark` is on. */
function terminalLine(e, mark, where) {
    const line = plainLine(e, e.brief && where ? `${e.brief} Full text: ${where}` : e.text);
    return mark && e.needsYou && !e.block ? `${NEEDS_YOU} ${line}` : line;
}
/**
 * Every event on one writer, as the daemon always printed it: one line each, a brief line's full
 * text in `detail` when there is one. `mark`: the terminal is the owner's interface (no Discord).
 */
export class LineSink {
    out;
    o;
    constructor(out, o) {
        this.out = out;
        this.o = o;
    }
    emit(e) {
        if (e.brief && this.o.detail)
            this.o.detail.write(plainLine(e));
        this.out(terminalLine(e, this.o.mark, this.o.detail?.where));
    }
}
/** supervise.log: every event, with its time. */
export class FileSink {
    where;
    append;
    constructor(where, append = appendLog) {
        this.where = where;
        this.append = append;
    }
    emit(e) {
        this.append(this.where, `${new Date().toISOString()} ${plainLine(e)}`);
    }
}
/**
 * `orchid supervise --no-discord`: the owner's terminal shows what is for the owner, marked when
 * Orchid needs them; per-step text, traces, timed passes, Discord setup and timer failures go to
 * the log only. The log gets every event, the printed ones too.
 */
export class PlainSink {
    out;
    log;
    constructor(out, log) {
        this.out = out;
        this.log = log;
    }
    emit(e) {
        this.log.emit(e);
        if (e.audience === "owner")
            this.out(terminalLine(e, true, this.log.where));
    }
}
/** Tests: every event, stamped, in order. */
export class MemorySink {
    events = [];
    emit(e) {
        this.events.push(stamp(e));
    }
    /** The lines a terminal would print, with PlainSink's rule (owner only) or every one. */
    lines(o = {}) {
        return this.events.filter((e) => !o.ownerOnly || e.audience === "owner").map((e) => terminalLine(e, true));
    }
}
/** This process's standard output, one line per call: the daemon's writer when it is given none. */
export const stdoutLine = (line) => {
    process.stdout.write(`${line}\n`);
};
/** The error output, one line per call: report's writer before a sink is installed. */
export const stderrLine = (line) => {
    process.stderr.write(`${line}\n`);
};
/** A Say that emits to `sink`, for `project` (none: machine-wide). */
export function sayTo(sink, project) {
    const emit = (kind, audience, severity, text, extra = {}) => sink.emit({ project, kind, audience, severity, text, ...extra });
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
