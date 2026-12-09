import { closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import path from "node:path";
/**
 * The error codes of a write to a pipe whose reader has gone. EPIPE everywhere; on Windows libuv
 * reports a broken pipe (ERROR_BROKEN_PIPE) as EOF and a closing one (ERROR_NO_DATA) as EPIPE.
 */
const CLOSED_PIPE_CODES = new Set(["EPIPE", "EOF"]);
const isClosedPipe = (err) => CLOSED_PIPE_CODES.has(String(err.code));
/** The exit code of a command whose output pipe closed: 128 + SIGPIPE (13), as the shell reports it. */
export const CLOSED_PIPE_EXIT = 141;
/** A command: a closed output pipe ends it with CLOSED_PIPE_EXIT. */
export function endOnClosedPipe(streams, exit) {
    for (const stream of streams) {
        stream.on("error", (err) => {
            if (isClosedPipe(err))
                exit(CLOSED_PIPE_EXIT);
            else
                throw err;
        });
    }
}
/** The daemon: a closed output pipe is swallowed and reported once per stream; the process keeps running. */
export function keepRunningOnClosedPipe(streams, closed) {
    for (const stream of streams) {
        let told = false;
        stream.on("error", (err) => {
            if (!isClosedPipe(err))
                throw err;
            if (!told)
                closed(stream);
            told = true;
        });
    }
}
/** Whether the command line runs the daemon (`orchid supervise`, with or without the keeper). */
export function runsDaemon(argv) {
    return argv.find((a) => !a.startsWith("-")) === "supervise";
}
/** The size past which the daemon's log is rotated: the old one is kept as `<file>.1`, replacing an older one. */
export const LOG_MAX_BYTES = 4 * 1024 * 1024;
/** Log files this process has opened and set to 0o600; a rotated one is set again when made anew. */
const secured = new Set();
/** Append, create 0o600, and never through a symbolic link (O_NOFOLLOW, where the OS has it). */
const APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
/**
 * Append a line to the daemon's log (supervise.log), made readable by its owner only (0o600, it may
 * name projects and paths), and rotated once it passes `max` bytes so it never fills the disk.
 * The rotation is on its own: when the rename fails (the old log held open, say) the line is still
 * appended. The file is opened without following a link, and its mode set once per file and
 * process, not on every line. Never throws: with nowhere left to write, the daemon keeps running.
 */
export function appendLog(file, text, max = LOG_MAX_BYTES) {
    try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        if (existsSync(file) && statSync(file).size >= max) {
            renameSync(file, `${file}.1`);
            secured.delete(file);
        }
    }
    catch {
        // No rotation this time: the line is appended to the log as it is.
    }
    try {
        const fd = openSync(file, APPEND, 0o600);
        try {
            if (!secured.has(file)) {
                fchmodSync(fd, 0o600);
                secured.add(file);
            }
            writeSync(fd, text.endsWith("\n") ? text : `${text}\n`);
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        // Nowhere left to write.
    }
}
