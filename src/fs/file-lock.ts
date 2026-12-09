import { closeSync, constants, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";

/**
 * A lock between Orchid's processes on one file's read-modify-write (#324; #317 class 3). The
 * daemon, each hook process and `orchid undo` can all write the same file in a place agents cannot
 * write (orchid-tips.json in backup.git): without a lock, two that interleave lose one's update.
 *
 * - The lock is a file made with O_CREAT | O_EXCL (never through a link), holding who made it:
 *   process id, host and a random token. It is removed by its maker only (the token must match).
 * - Waiting is synchronous (the callers are synchronous git chains), in short sleeps, up to
 *   `waitMs`; past that it throws, and the caller fails as a failed write would.
 * - A lock left by a process that is gone (same host, process id not running) or older than
 *   `staleMs` is taken over: moved aside under a unique name first, and put back when what was
 *   moved is not the lock that was judged stale (another process took it over in between).
 */
export interface FileLockOptions {
  /** How long to wait for the lock before giving up (ms). */
  waitMs?: number;
  /** A lock older than this is taken to be left behind (ms). */
  staleMs?: number;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Whether the lock text `held` (in `file`) was left by a process that is gone, or is older than `staleMs`. */
function leftBehind(file: string, held: string, staleMs: number): boolean {
  const [pid, host] = held.split(" ");
  if (host === hostname() && Number(pid) > 0) {
    try {
      process.kill(Number(pid), 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
  }
  try {
    return Date.now() - statSync(file).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

/** Run `fn` holding the lock `file` (made beside what it guards, e.g. `<file>.lock`). */
export function withFileLock<T>(file: string, fn: () => T, options: FileLockOptions = {}): T {
  const waitMs = options.waitMs ?? 30_000;
  const staleMs = options.staleMs ?? 10 * 60_000;
  const token = `${process.pid} ${hostname()} ${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = read(file);
    if (held !== undefined && leftBehind(file, held, staleMs)) {
      const aside = `${file}.${token.split(" ")[2]}`;
      try {
        renameSync(file, aside);
      } catch {
        continue;
      }
      // Another process took the stale lock over in between: put its lock back, if the name is still free.
      if (read(aside) !== held) {
        try {
          linkSync(aside, file);
        } catch {
          // Someone holds it now; theirs stands.
        }
      }
      rmSync(aside, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`Orchid waited ${Math.round(waitMs / 1000)} s for ${file}, which another Orchid process holds (${held ?? "unreadable"}).`);
    sleep(20);
  }
  try {
    return fn();
  } finally {
    if (read(file) === token) rmSync(file, { force: true });
  }
}
