import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

/**
 * A reader that stops early (`orchid docs check | head -1`) closes the pipe while orchid still has
 * output to write. Node reports that as an EPIPE `error` event on the stream, and with no listener
 * the process dies with a stack trace (#271).
 *
 * A command ends as a Unix tool killed by SIGPIPE does, without the noise: exit code 141 (128 +
 * SIGPIPE), so a script can tell the output was cut short. The long-running daemon (`orchid
 * supervise`, its keeper and the keeper's child) must never stop because a terminal or a log
 * reader went away: there a closed pipe is noted and the output goes to a file instead. Any other
 * stream error is rethrown, so it still surfaces as before.
 */
type ErrorStream = { on(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown };

/**
 * The error codes of a write to a pipe whose reader has gone. EPIPE everywhere; on Windows libuv
 * reports a broken pipe (ERROR_BROKEN_PIPE) as EOF and a closing one (ERROR_NO_DATA) as EPIPE.
 */
const CLOSED_PIPE_CODES = new Set(["EPIPE", "EOF"]);
const isClosedPipe = (err: NodeJS.ErrnoException) => CLOSED_PIPE_CODES.has(String(err.code));

/** The exit code of a command whose output pipe closed: 128 + SIGPIPE (13), as the shell reports it. */
export const CLOSED_PIPE_EXIT = 141;

/** A command: a closed output pipe ends it with CLOSED_PIPE_EXIT. */
export function endOnClosedPipe(streams: ErrorStream[], exit: (code: number) => void): void {
  for (const stream of streams) {
    stream.on("error", (err) => {
      if (isClosedPipe(err)) exit(CLOSED_PIPE_EXIT);
      else throw err;
    });
  }
}

/** The daemon: a closed output pipe is swallowed and reported once per stream; the process keeps running. */
export function keepRunningOnClosedPipe<S extends ErrorStream>(streams: S[], closed: (stream: S) => void): void {
  for (const stream of streams) {
    let told = false;
    stream.on("error", (err) => {
      if (!isClosedPipe(err)) throw err;
      if (!told) closed(stream);
      told = true;
    });
  }
}

/** Whether the command line runs the daemon (`orchid supervise`, with or without the keeper). */
export function runsDaemon(argv: string[]): boolean {
  return argv.find((a) => !a.startsWith("-")) === "supervise";
}

/** The size past which the daemon's log is rotated: the old one is kept as `<file>.1`, replacing an older one. */
export const LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Append a line to the daemon's log (supervise.log), made readable by its owner only (0o600, it may
 * name projects and paths), and rotated once it passes `max` bytes so it never fills the disk.
 * Never throws: with nowhere left to write, the daemon keeps running regardless.
 */
export function appendLog(file: string, text: string, max = LOG_MAX_BYTES): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file) && statSync(file).size >= max) renameSync(file, `${file}.1`);
    appendFileSync(file, text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    // Nowhere left to write.
  }
}
