import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe } from "../jobs/process-probe.js";
import { inodeText } from "./identity.js";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const HOLDER = "holder";
const SWEEP_MS = 60_000;
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function see(lock) {
    try {
        const s = lstatSync(lock, { bigint: true });
        return { kind: s.isDirectory() ? "dir" : "file", id: `${inodeText(s)}:${s.birthtimeNs}:${s.mtimeNs}:${s.isDirectory()}`, mtimeMs: Number(s.mtimeMs) };
    }
    catch {
        return undefined;
    }
}
/** The holder text at `lock`, or undefined when there is none to read. */
function read(lock, kind = "dir") {
    try {
        return readFileSync(kind === "dir" ? path.join(lock, HOLDER) : lock, "utf8");
    }
    catch {
        return undefined;
    }
}
function parse(text) {
    try {
        const h = JSON.parse(text ?? "");
        if (!(typeof h.pid === "number" && typeof h.host === "string" && typeof h.token === "string" && /^[0-9a-f]+$/.test(h.token)))
            return undefined;
        // A start in a form this reader does not give (an earlier form's) is not one it can check.
        return { ...h, start: typeof h.start === "string" && /^(linux|darwin):/.test(h.start) ? h.start : "" };
    }
    catch {
        return undefined;
    }
}
const runPs = (args, options) => execFileSync("/bin/ps", args, { ...options, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
/** The environment `ps` runs in: fixed, so its text does not depend on who asks (locale, time zone). */
export const PS_ENV = { LC_ALL: "C", LANG: "C", TZ: "UTC0", PATH: "/usr/bin:/bin" };
/**
 * A process's start, read the same way for this process and any other, in a fixed environment,
 * or undefined where it cannot be read. Never from the wall clock: Linux gives the boot id and the
 * start in clock ticks since boot; macOS the start `ps` prints in the C locale and UTC.
 */
export function processStart(pid, platform = process.platform, ps = runPs) {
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
            const out = ps(["-o", "lstart=", "-p", String(pid)], { env: { ...PS_ENV } }).trim();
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
/** Make the lock folder `lock` holding `text`, only if nothing is there. False when something is. */
function exclusiveCreate(lock, text, token, io) {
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
        // A rename is an exclusive create only onto a folder that holds something: POSIX refuses a
        // folder renamed onto a file (ENOTDIR), but Windows replaces a file at the target, which took
        // a live holder's file lock on the first Windows run. So never rename onto a file: it is left
        // to the judge, like any lock. (Nothing writes a file there now, so no new one can appear
        // between this look and the rename; an empty folder may be replaced, and holds no lock.)
        const there = see(lock);
        if (there && there.kind !== "dir")
            return false;
        io.rename(tmp, lock);
        // What landed must be ours, whole (defence in depth: the sweep moves an old temporary folder
        // aside before deleting anything, so our rename above fails instead). The folder at the lock's
        // name is the one we renamed, so only its holder can be missing or another's. If it is, the
        // lock is not ours: an empty folder is removed (rmdir removes only an empty one), and the
        // caller tries again. A holder there that cannot be read for a moment (Windows) is ours.
        let landed;
        try {
            lstatSync(path.join(lock, HOLDER));
            landed = read(lock) ?? text;
        }
        catch {
            landed = undefined;
        }
        if (landed !== text) {
            try {
                rmdirSync(lock);
            }
            catch {
                // Not empty: someone else's lock, or nothing there.
            }
            return false;
        }
        return true;
    }
    catch (err) {
        const code = err.code;
        // Something at the lock's name: a lock folder (never empty: ENOTEMPTY or EEXIST on POSIX), a
        // file (ENOTDIR, EEXIST), or anything on Windows (EPERM, EACCES). ENOENT: the sweep took our
        // temporary folder (only after a clock step); try again.
        // Any of these may also mean the lock was moved aside between the rename and a look at it:
        // false either way, and the caller tries again until its wait runs out.
        if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR" || code === "EPERM" || code === "EACCES" || code === "EISDIR")
            return false;
        throw err;
    }
    finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}
const RETRY = new Set(["EPERM", "EACCES", "EBUSY"]);
/**
 * Remove what is at `lock` while `still(seen, text)` says it is the one meant: moved aside under a
 * name of our own, then deleted. The rename is retried for `io.releaseMs` (Windows refuses it while
 * a file in the folder is open); false when what is there is another one, and an error when it
 * cannot be moved.
 */
function remove(lock, still, token, io) {
    const aside = `${lock}.${token}.gone`;
    const until = Date.now() + io.releaseMs;
    for (let pause = 5;; pause = Math.min(pause * 2, 200)) {
        const seen = see(lock);
        if (!seen || !still(seen, read(lock, seen.kind)))
            return false;
        try {
            io.rename(lock, aside);
            break;
        }
        catch (err) {
            const code = err.code ?? "";
            if (code === "ENOENT")
                return false;
            if (!RETRY.has(code) || Date.now() >= until)
                throw new Error(`Orchid could not remove the lock ${lock} (${code || err.message}); other Orchid processes wait for it until it is removed.`, { cause: err });
            sleep(pause);
        }
    }
    rmSync(aside, { recursive: true, force: true });
    return true;
}
function me() {
    return { pid: process.pid, host: os.hostname(), start: ownStart(), token: randomBytes(12).toString("hex") };
}
/** Whether what is at a lock's name is gone: a holder provably gone, or something that says nothing and is older than the grace. */
function judge(seen, text, io) {
    const h = parse(text);
    if (h)
        return holderGone(h);
    return Date.now() - seen.mtimeMs > io.graceMs;
}
/** The name of a lock's takeover marker: for its token, or for what it is on disk when it names none. */
function markerOf(lock, seen, text) {
    const token = parse(text)?.token ?? `x${createHash("sha256").update(`${seen.id}\0${text ?? ""}`).digest("hex").slice(0, 24)}`;
    return `${lock}.takeover-${token}`;
}
/**
 * Remove `lock`, seen as `seen` holding `held`, if this process wins the right to: the exclusive
 * create of its marker. False when another process has it.
 */
function takeOver(lock, seen, held, io, depth = 0) {
    if (depth > 8)
        return false;
    const marker = markerOf(lock, seen, held);
    const mine = me();
    const text = JSON.stringify(mine);
    if (!exclusiveCreate(marker, text, mine.token, io)) {
        // Another taker has it, or one died holding it: that marker is taken over the same way.
        const ms = see(marker);
        const other = ms && read(marker, ms.kind);
        if (ms && judge(ms, other, io))
            takeOver(marker, ms, other, io, depth + 1);
        return false;
    }
    try {
        remove(lock, (s, t) => s.id === seen.id && t === held, mine.token, io);
    }
    finally {
        remove(marker, (_, t) => t === text, mine.token, io);
    }
    return true;
}
/**
 * Delete temporary and moved-aside folders of `lock` a crash left, and gone takeover markers. A
 * temporary folder is moved aside under a name of its own before anything in it is deleted: if
 * its builder is still alive (paused, or the clock stepped), its rename into place then fails and
 * it tries again, instead of renaming an emptied folder into place.
 */
export function sweep(lock, io = { rename: renameSync, graceMs: 10_000, releaseMs: 2_000 }) {
    const dir = path.dirname(lock);
    const base = `${path.basename(lock)}.`;
    let names;
    try {
        names = readdirSync(dir).filter((n) => n.startsWith(base));
    }
    catch {
        return;
    }
    for (const n of names) {
        const p = path.join(dir, n);
        const seen = see(p);
        if (!seen)
            continue;
        if (/\.(tmp|gone)$/.test(n)) {
            if (Date.now() - seen.mtimeMs <= SWEEP_MS)
                continue;
            if (n.endsWith(".gone"))
                rmSync(p, { recursive: true, force: true });
            else {
                const aside = `${lock}.${randomBytes(12).toString("hex")}.gone`;
                try {
                    io.rename(p, aside);
                }
                catch {
                    continue;
                }
                rmSync(aside, { recursive: true, force: true });
            }
        }
        else if (n.slice(base.length).startsWith("takeover-")) {
            const text = read(p, seen.kind);
            if (judge(seen, text, io))
                takeOver(p, seen, text, io, 1);
        }
    }
}
/** Run `fn` holding the lock `lock` (a folder made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock(lock, fn, options = {}) {
    const io = { rename: options.rename ?? renameSync, graceMs: options.graceMs ?? 10_000, releaseMs: options.releaseMs ?? 2_000 };
    const waitMs = options.waitMs ?? 30_000;
    const self = me();
    const text = JSON.stringify(self);
    // The wait's own limit; never part of judging a holder that names its process.
    const deadline = Date.now() + waitMs;
    let last;
    // The holder is read when the lock on disk is another one, and otherwise a few times a second,
    // not on every sleep: on Windows an open read blocks the holder's release. (A folder's identity
    // alone cannot say it is another one: a new folder can get a removed one's inode and times.)
    let judged;
    while (!exclusiveCreate(lock, text, self.token, io)) {
        const seen = see(lock);
        if (seen && (judged?.id !== seen.id || Date.now() - judged.at >= 250)) {
            judged = { id: seen.id, at: Date.now() };
            const held = read(lock, seen.kind);
            last = held;
            if (judge(seen, held, io) && takeOver(lock, seen, held, io))
                continue;
        }
        if (Date.now() >= deadline)
            throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${lock}, which another Orchid process holds (${last ?? "unreadable"}).`);
        sleep(20);
    }
    sweep(lock, io);
    let result;
    try {
        result = fn();
    }
    catch (err) {
        try {
            remove(lock, (_, t) => t === text, self.token, io);
        }
        catch (lockErr) {
            // The work's own error is the one thrown; the lock's is still told, never dropped.
            process.emitWarning(lockErr.message, { code: "ORCHID_LOCK" });
        }
        throw err;
    }
    remove(lock, (_, t) => t === text, self.token, io);
    return result;
}
