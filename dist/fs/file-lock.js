import { closeSync, constants, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function read(file) {
    try {
        return readFileSync(file, "utf8");
    }
    catch {
        return undefined;
    }
}
/** Whether the lock text `held` (in `file`) was left by a process that is gone, or is older than `staleMs`. */
function leftBehind(file, held, staleMs) {
    const [pid, host] = held.split(" ");
    if (host === hostname() && Number(pid) > 0) {
        try {
            process.kill(Number(pid), 0);
        }
        catch (err) {
            if (err.code === "ESRCH")
                return true;
        }
    }
    try {
        return Date.now() - statSync(file).mtimeMs > staleMs;
    }
    catch {
        return false;
    }
}
/** Run `fn` holding the lock `file` (made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock(file, fn, options = {}) {
    const waitMs = options.waitMs ?? 30_000;
    const staleMs = options.staleMs ?? 10 * 60_000;
    const token = `${process.pid} ${hostname()} ${randomBytes(8).toString("hex")}`;
    const deadline = Date.now() + waitMs;
    for (;;) {
        try {
            const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
            try {
                writeSync(fd, token);
            }
            finally {
                closeSync(fd);
            }
            break;
        }
        catch (err) {
            if (err.code !== "EEXIST")
                throw err;
        }
        const held = read(file);
        if (held !== undefined && leftBehind(file, held, staleMs)) {
            const aside = `${file}.${token.split(" ")[2]}`;
            try {
                renameSync(file, aside);
            }
            catch {
                continue;
            }
            // Another process took the stale lock over in between: put its lock back, if the name is still free.
            if (read(aside) !== held) {
                try {
                    linkSync(aside, file);
                }
                catch {
                    // Someone holds it now; theirs stands.
                }
            }
            rmSync(aside, { force: true });
            continue;
        }
        if (Date.now() >= deadline)
            throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${file}, which another Orchid process holds (${held ?? "unreadable"}).`);
        sleep(20);
    }
    try {
        return fn();
    }
    finally {
        if (read(file) === token)
            rmSync(file, { force: true });
    }
}
