import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe } from "../jobs/process-probe.js";

/**
 * A lock between Orchid's processes on one file's read-modify-write (#324; #317 class 3). The
 * daemon, each hook process and `orchid undo` can all write the same file in a place agents cannot
 * write (orchid-tips.json in backup.git): without a lock, two that interleave lose one's update.
 * Correct by construction, not by timing:
 *
 * - **Exclusive and whole.** A lock is a folder holding one `holder` file. It is built complete
 *   under a temporary name and renamed into place. Renaming a folder onto a folder that has
 *   something in it fails on every OS and filesystem (no hard links needed, FAT included), and a
 *   lock folder always has its holder file in it, so the rename is an exclusive create and a lock
 *   is never seen empty or half written.
 * - **Who holds it** is in the holder file: process id, host, the process's start and a random
 *   token. The start is read with the same reader that later checks it (Linux: the boot id and
 *   the start ticks from /proc; macOS: `ps -o lstart`, read once per process), never worked out
 *   from the wall clock, so a clock step (a time sync after resume, a VM resume, a manual change)
 *   cannot make a live holder look gone. Where there is no reader (Windows), the start is not
 *   recorded.
 * - **Never taken from a live holder**, however long it holds (a long gc): only when it is
 *   provably gone, on the same host: its process is not running, or its process id now names a
 *   process with another start. A holder whose start cannot be read, from another host, or a lock
 *   that cannot be read, is waited for and never taken.
 * - **Takeover without a race.** Who removes a gone holder's lock is decided by the exclusive
 *   create of a marker named for that lock's token: one process wins it, checks the lock is still
 *   that one, moves it aside under its own unique name and deletes it, then removes its marker. The
 *   lock can change meanwhile only through that same marker, so nothing fresh is ever moved. Every
 *   process then tries the exclusive create again; the losers wait. A marker left by a taker that
 *   died is taken over the same way.
 * - **Released by its maker only**: the holder file must still hold its token.
 *
 * Waiting is synchronous, in short sleeps, up to `waitMs`; past that it throws and the caller fails
 * as a failed write would. The callers are synchronous chains of git spawns (a snapshot pass, a
 * prune) that already block the daemon's event loop while they run; the lock is held only by
 * another Orchid process's tip save or prune, so a wait is about as long as one of those.
 */
export interface FileLockOptions {
  /** How long to wait for the lock before giving up (ms). */
  waitMs?: number;
}

export interface Holder {
  pid: number;
  host: string;
  /** The process's start as processStart reads it, or "" where there is no reader. */
  start: string;
  token: string;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const HOLDER = "holder";

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The holder text of the lock folder `lock`, or undefined when there is none to read. */
function read(lock: string): string | undefined {
  try {
    return readFileSync(path.join(lock, HOLDER), "utf8");
  } catch {
    return undefined;
  }
}

function parse(text: string | undefined): Holder | undefined {
  try {
    const h = JSON.parse(text ?? "") as Holder;
    return typeof h.pid === "number" && typeof h.host === "string" && typeof h.start === "string" && typeof h.token === "string" && /^[0-9a-f]+$/.test(h.token) ? h : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A process's start, read the same way for this process and any other, or undefined where it
 * cannot be read. Never from the wall clock: Linux gives the boot id and the start in clock ticks
 * since boot; macOS gives the start ps reports, kept as the text ps prints.
 */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "linux") {
    const ticks = osProcessProbe.startToken(pid);
    let boot: string | undefined;
    try {
      boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      boot = undefined;
    }
    return ticks && boot ? `linux:${boot}:${ticks}` : undefined;
  }
  if (platform === "darwin") {
    try {
      const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      return out ? `darwin:${out}` : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** This process's start, read once (a process's start never changes). */
const own: { start?: string } = {};
function ownStart(): string {
  own.start ??= processStart(process.pid) ?? "";
  return own.start;
}

/**
 * Whether `h` is provably gone. Never true for a live holder: only when its process is not
 * running, or its process id names a process whose start, read the same way it was recorded,
 * differs. Nothing here reads the clock.
 */
export function holderGone(h: Holder, startOf: (pid: number) => string | undefined = processStart): boolean {
  if (h.host !== os.hostname()) return false;
  try {
    process.kill(h.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  if (!h.start) return false;
  const now = startOf(h.pid);
  return now !== undefined && now !== h.start;
}

/**
 * Make the lock folder `lock` holding `text`, only if there is none: built under a temporary name,
 * renamed into place. False when a lock is there.
 */
function exclusiveCreate(lock: string, text: string, token: string): boolean {
  const tmp = `${lock}.${token}.tmp`;
  mkdirSync(tmp, { mode: 0o700 });
  try {
    const fd = openSync(path.join(tmp, HOLDER), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, lock);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A lock folder is never empty, so the rename fails onto one: ENOTEMPTY or EEXIST (POSIX), EPERM (Windows).
    if (code === "ENOTEMPTY" || code === "EEXIST" || (code === "EPERM" && existsSync(lock))) return false;
    throw err;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Remove the lock folder `lock`, which holds `text`: moved aside under a name of our own, then deleted. */
function remove(lock: string, text: string, token: string): void {
  if (read(lock) !== text) return;
  const aside = `${lock}.${token}.gone`;
  try {
    renameSync(lock, aside);
  } catch {
    return;
  }
  rmSync(aside, { recursive: true, force: true });
}

function me(): Holder {
  return { pid: process.pid, host: os.hostname(), start: ownStart(), token: randomBytes(12).toString("hex") };
}

/**
 * Remove `lock`, which held `held` (text) whose holder is gone, if this process wins the right to:
 * the exclusive create of a marker named for its token. False when another process has it.
 */
function takeOver(lock: string, held: string, holder: Holder, depth = 0): boolean {
  if (depth > 8) return false;
  const marker = `${lock}.takeover-${holder.token}`;
  const mine = me();
  const text = JSON.stringify(mine);
  if (!exclusiveCreate(marker, text, mine.token)) {
    // Another taker has it, or one died holding it: that marker is taken over the same way.
    const other = read(marker);
    const h = parse(other);
    if (other !== undefined && h && holderGone(h)) takeOver(marker, other, h, depth + 1);
    return false;
  }
  try {
    remove(lock, held, mine.token);
  } finally {
    remove(marker, text, mine.token);
  }
  return true;
}

/** Run `fn` holding the lock `lock` (a folder made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock<T>(lock: string, fn: () => T, options: FileLockOptions = {}): T {
  const waitMs = options.waitMs ?? 30_000;
  const self = me();
  const text = JSON.stringify(self);
  // The wait's own limit; never part of judging a holder.
  const deadline = Date.now() + waitMs;
  // Whether a holder is gone is asked once per lock seen, not on every sleep (it may start a process).
  let judged: { held: string; gone: boolean } | undefined;
  while (!exclusiveCreate(lock, text, self.token)) {
    const held = read(lock);
    if (held !== undefined) {
      if (judged?.held !== held) {
        const h = parse(held);
        judged = { held, gone: !!h && holderGone(h) };
      }
      if (judged.gone && takeOver(lock, held, parse(held)!)) continue;
    }
    if (Date.now() >= deadline) throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${lock}, which another Orchid process holds (${held ?? "unreadable"}).`);
    sleep(judged?.gone ? 2 : 20);
  }
  try {
    return fn();
  } finally {
    remove(lock, text, self.token);
  }
}
