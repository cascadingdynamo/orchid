import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, linkSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import { osProcessProbe } from "../jobs/process-probe.js";
import { windowsProgram } from "../shell/system-program.js";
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
function parse(text) {
    try {
        const h = JSON.parse(text ?? "");
        return typeof h.pid === "number" && typeof h.host === "string" && typeof h.token === "string" && /^[0-9a-f]+$/.test(h.token) ? h : undefined;
    }
    catch {
        return undefined;
    }
}
const bootTime = () => Date.now() - os.uptime() * 1000;
function linuxBootId() {
    try {
        return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    }
    catch {
        return undefined;
    }
}
/** A process's start, as Holder.start reads, or undefined when it cannot be told. */
export function processStart(pid, platform = process.platform) {
    if (platform === "linux") {
        const ticks = osProcessProbe.startToken(pid);
        const boot = linuxBootId();
        return ticks && boot ? `linux:${boot}:${ticks}` : undefined;
    }
    if (pid === process.pid)
        return `ms:${Math.round(Date.now() - process.uptime() * 1000)}`;
    try {
        if (platform === "darwin") {
            const t = Date.parse(execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim());
            return Number.isFinite(t) ? `ms:${t}` : undefined;
        }
        if (platform === "win32") {
            const out = execFileSync(windowsProgram("System32\\WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `[DateTimeOffset]::new((Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
            return /^\d+$/.test(out) ? `ms:${out}` : undefined;
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
/** Whether two starts name different processes (undefined: cannot be told). */
function differentStart(was, now) {
    if (!was || !now)
        return undefined;
    if (was.startsWith("linux:") || now.startsWith("linux:"))
        return was !== now;
    // A start time read back (ps keeps whole seconds) is compared within two seconds.
    return Math.abs(Number(was.slice(3)) - Number(now.slice(3))) > 2000;
}
/** Whether `h` is provably gone: never true for a live holder, or one that cannot be told. */
export function holderGone(h) {
    if (h.host !== os.hostname())
        return false;
    try {
        process.kill(h.pid, 0);
    }
    catch (err) {
        if (err.code === "ESRCH")
            return true;
    }
    // The same pid in a later boot is another process.
    if (Math.abs(h.boot - bootTime()) > 10_000)
        return true;
    return differentStart(h.start, processStart(h.pid)) === true;
}
/** Make `file` holding `text`, only if no file has that name. False when one has. */
function exclusiveCreate(file, text, token) {
    const tmp = `${file}.${token}.tmp`;
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try {
        writeSync(fd, text);
    }
    finally {
        closeSync(fd);
    }
    try {
        linkSync(tmp, file);
        return true;
    }
    catch (err) {
        const code = err.code;
        if (code === "EEXIST")
            return false;
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EOPNOTSUPP")
            throw err;
        // No hard links here (FAT): create and write in place.
        try {
            const fd2 = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
            try {
                writeSync(fd2, text);
            }
            finally {
                closeSync(fd2);
            }
            return true;
        }
        catch (e) {
            if (e.code === "EEXIST")
                return false;
            throw e;
        }
    }
    finally {
        rmSync(tmp, { force: true });
    }
}
function me() {
    return { pid: process.pid, host: os.hostname(), boot: Math.round(bootTime()), start: processStart(process.pid) ?? "", token: randomBytes(12).toString("hex") };
}
/**
 * Remove `file`, which held `held` (text) whose holder is gone, if this process wins the right to:
 * the exclusive create of a marker named for its token. Losing is fine: someone else removes it.
 */
function takeOver(file, held, holder, depth = 0) {
    if (depth > 8)
        return false;
    const marker = `${file}.takeover-${holder.token}`;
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
        if (read(file) === held)
            rmSync(file, { force: true });
    }
    finally {
        if (read(marker) === text)
            rmSync(marker, { force: true });
    }
    return true;
}
/** Run `fn` holding the lock `file` (made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock(file, fn, options = {}) {
    const waitMs = options.waitMs ?? 30_000;
    const self = me();
    const text = JSON.stringify(self);
    const deadline = Date.now() + waitMs;
    // Whether a holder is gone is asked once per lock seen, not on every sleep (it may start a process).
    let judged;
    while (!exclusiveCreate(file, text, self.token)) {
        const held = read(file);
        if (held === undefined)
            continue;
        if (judged?.held !== held) {
            const h = parse(held);
            judged = { held, gone: !!h && holderGone(h) };
        }
        // Another process is taking a gone holder's lock over: give it a moment.
        if (judged.gone && takeOver(file, held, parse(held)))
            continue;
        if (Date.now() >= deadline)
            throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${file}, which another Orchid process holds (${held}).`);
        sleep(judged.gone ? 2 : 20);
    }
    try {
        return fn();
    }
    finally {
        if (read(file) === text)
            rmSync(file, { force: true });
    }
}
