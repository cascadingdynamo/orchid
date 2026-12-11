import { terminalSafe } from "../ledger/answer-how.js";
import type { EventKind, Severity } from "./event.js";
import { stderrLine, type EventSink } from "./sink.js";

/**
 * The process's sink, for modules that have no `say` handed to them (Discord's handlers, timers,
 * workers, the job runner). startDaemon installs its sink before anything runs, so what they say
 * goes where the daemon's own lines go (#544 slice 2, design §2.5). Before one is installed (a
 * one-shot command, the keeper), report writes to stderr: the one allowed fallback.
 */
let processSink: EventSink | undefined;

/** Install `sink` for this process; returns the one it replaces, for a daemon to put back when it stops. */
export function setProcessSink(sink: EventSink | undefined): EventSink | undefined {
  const before = processSink;
  processSink = sink;
  return before;
}

/** The sink installed now, if any. */
export function processSinkNow(): EventSink | undefined {
  return processSink;
}

const AUDIENCE = { diagnostic: "diagnostic", "worker.activity": "activity", "orchestrator.step": "activity" } as const;

/**
 * Say `text` as an event of `kind`, through the process's sink. Diagnostics and activity go to
 * supervise.log only under plain `orchid supervise --no-discord`; alerts and lifecycle lines reach
 * the owner.
 */
export function report(kind: EventKind, text: string, o: { severity?: Severity; project?: string } = {}): void {
  const audience = kind in AUDIENCE ? AUDIENCE[kind as keyof typeof AUDIENCE] : "owner";
  const severity = o.severity ?? (audience === "owner" ? "notice" : "info");
  if (!processSink) return stderrLine(terminalSafe(o.project ? `[${o.project}] ${text}` : text));
  processSink.emit({ kind, audience, severity, text, project: o.project });
}

/** An error for a diagnostic line: its stack where it has one, as console.error showed it. */
export function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/**
 * A command's output, echoed as it comes (`orchid run`'s passthrough, src/jobs/exec.ts). In a
 * one-shot command it is the command's own output, byte for byte. In the daemon, which runs agents'
 * jobs and relays their output to them, it is activity for the log, never the owner's terminal.
 */
export function passthrough(stream: "out" | "err", data: Buffer): void {
  if (processSink) {
    const text = data.toString("utf8").replace(/\n$/, "");
    if (text) processSink.emit({ kind: "worker.activity", audience: "activity", severity: "info", text });
    return;
  }
  (stream === "out" ? process.stdout : process.stderr).write(data);
}
