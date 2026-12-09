import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe } from "../jobs/process-probe.js";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const HOLDER = "holder";
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/** The holder text of the lock folder `lock`, or undefined when there is none to read. */
function read(lock) {
    try {
        return readFileSync(path.join(lock, HOLDER), "utf8");
    }
    catch {
        return undefined;
    }
}
function parse(text) {
    try {
        const h = JSON.parse(text ?? "");
        return typeof h.pid === "number" && typeof h.host === "string" && typeof h.start === "string" && typeof h.token === "string" && /^[0-9a-f]+$/.test(h.token) ? h : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * A process's start, read the same way for this process and any other, or undefined where it
 * cannot be read. Never from the wall clock: Linux gives the boot id and the start in clock ticks
 * since boot; macOS gives the start ps reports, kept as the text ps prints.
 */
export function processStart(pid, platform = process.platform) {
    if (platform === "linux") {
        const ticks = osProcessProbe.startToken(pid);
        let boot;
        try {
            boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
        }
        catch {
            boot = undefined;
        }
        return ticks && boot ? `linux:${boot}:${ticks}` : undefined;
    }
    if (platform === "darwin") {
        try {
            const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
            return out ? `darwin:${out}` : undefined;
        }
        catch {
            return undefined;
        }
    }
    return undefined;
}
/** This process's start, read once (a process's start never changes). */
const own = {};
function ownStart() {
    own.start ??= processStart(process.pid) ?? "";
    return own.start;
}
/**
 * Whether `h` is provably gone. Never true for a live holder: only when its process is not
 * running, or its process id names a process whose start, read the same way it was recorded,
 * differs. Nothing here reads the clock.
 */
export function holderGone(h, startOf = processStart) {
    if (h.host !== os.hostname())
        return false;
    try {
        process.kill(h.pid, 0);
    }
    catch (err) {
        if (err.code === "ESRCH")
            return true;
    }
    if (!h.start)
        return false;
    const now = startOf(h.pid);
    return now !== undefined && now !== h.start;
}
/**
 * Make the lock folder `lock` holding `text`, only if there is none: built under a temporary name,
 * renamed into place. False when a lock is there.
 */
function exclusiveCreate(lock, text, token) {
    const tmp = `${lock}.${token}.tmp`;
    mkdirSync(tmp, { mode: 0o700 });
    try {
        const fd = openSync(path.join(tmp, HOLDER), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
        try {
            writeSync(fd, text);
        }
        finally {
            closeSync(fd);
        }
        renameSync(tmp, lock);
        return true;
    }
    catch (err) {
        const code = err.code;
        // A lock folder is never empty, so the rename fails onto one: ENOTEMPTY or EEXIST (POSIX), EPERM (Windows).
        if (code === "ENOTEMPTY" || code === "EEXIST" || (code === "EPERM" && existsSync(lock)))
            return false;
        throw err;
    }
    finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}
/** Remove the lock folder `lock`, which holds `text`: moved aside under a name of our own, then deleted. */
function remove(lock, text, token) {
    if (read(lock) !== text)
        return;
    const aside = `${lock}.${token}.gone`;
    try {
        renameSync(lock, aside);
    }
    catch {
        return;
    }
    rmSync(aside, { recursive: true, force: true });
}
function me() {
    return { pid: process.pid, host: os.hostname(), start: ownStart(), token: randomBytes(12).toString("hex") };
}
/**
 * Remove `lock`, which held `held` (text) whose holder is gone, if this process wins the right to:
 * the exclusive create of a marker named for its token. False when another process has it.
 */
function takeOver(lock, held, holder, depth = 0) {
    if (depth > 8)
        return false;
    const marker = `${lock}.takeover-${holder.token}`;
    const mine = me();
    const text = JSON.stringify(mine);
    if (!exclusiveCreate(marker, text, mine.token)) {
        // Another taker has it, or one died holding it: that marker is taken over the same way.
        const other = read(marker);
        const h = parse(other);
        if (other !== undefined && h && holderGone(h))
            takeOver(marker, other, h, depth + 1);
        return false;
    }
    try {
        remove(lock, held, mine.token);
    }
    finally {
        remove(marker, text, mine.token);
    }
    return true;
}
/** Run `fn` holding the lock `lock` (a folder made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock(lock, fn, options = {}) {
    const waitMs = options.waitMs ?? 30_000;
    const self = me();
    const text = JSON.stringify(self);
    // The wait's own limit; never part of judging a holder.
    const deadline = Date.now() + waitMs;
    // Whether a holder is gone is asked once per lock seen, not on every sleep (it may start a process).
    let judged;
    while (!exclusiveCreate(lock, text, self.token)) {
        const held = read(lock);
        if (held !== undefined) {
            if (judged?.held !== held) {
                const h = parse(held);
                judged = { held, gone: !!h && holderGone(h) };
            }
            if (judged.gone && takeOver(lock, held, parse(held)))
                continue;
        }
        if (Date.now() >= deadline)
            throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${lock}, which another Orchid process holds (${held ?? "unreadable"}).`);
        sleep(judged?.gone ? 2 : 20);
    }
    try {
        return fn();
    }
    finally {
        remove(lock, text, self.token);
    }
}
