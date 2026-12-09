import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { inodeText } from "../fs/identity.js";

/**
 * The one way Orchid keeps a git answer in memory to spare a git process (#284, #193; the bug
 * class "caches that can return stale answers", #317). A cached answer is trusted only while the
 * files git itself writes for that answer are unchanged, and only when that can be told:
 *
 * - The files are stamped (size, mtime, inode, walked through folders) before and after the
 *   answer is computed. A write during the computation makes the two differ, and nothing is kept:
 *   the answer may describe either state. What is kept is keyed on the stamp taken before.
 * - The stamped paths are the real ones: a repository's git folder and common folder are resolved
 *   from a `gitdir:` file and a `commondir` file (separate git dir, submodule, linked worktree).
 *   When they cannot be resolved there is no stamp, and nothing is cached.
 * - A stamp whose newest mtime is within two seconds of now is not trusted: on a filesystem with
 *   coarse timestamps (FAT and exFAT keep two seconds, SMB may keep one) a second write in the same
 *   tick could change nothing the stamp sees.
 * - What removes the thing an answer describes clears it (`forget`), and every cache is listed
 *   here, so `forgetStampCaches` clears them all.
 */

/** A stamp of some files: text to compare, and the newest mtime it holds (ms). */
export interface Stamp {
  text: string;
  newest: number;
}

/** How recent a stamp's newest mtime may be and still be trusted: the coarsest common tick. */
export const COARSE_MTIME_MS = 2000;

const caches = new Set<StampCache<unknown>>();

/** Answers kept against a stamp of the files they were read from (see the module comment). */
export class StampCache<T> {
  private readonly entries = new Map<string, { stamp: string; value: T }>();

  constructor(readonly name: string) {
    caches.add(this as StampCache<unknown>);
  }

  /**
   * `compute()`, or its last answer for `key` while `stampOf()` is unchanged. `stampOf` returns
   * undefined when there is nothing to trust (the answer is then computed and not kept).
   */
  get(key: string, stampOf: () => Stamp | undefined, compute: () => T): T {
    const before = stampOf();
    const hit = this.entries.get(key);
    if (before && hit && hit.stamp === before.text) return hit.value;
    const value = compute();
    const after = stampOf();
    if (before && after && after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS) this.entries.set(key, { stamp: before.text, value });
    else this.entries.delete(key);
    return value;
  }

  /** Drop the answers whose key `match` names (what an operation removed), or all of them. */
  forget(match: (key: string) => boolean = () => true): void {
    for (const key of [...this.entries.keys()]) if (match(key)) this.entries.delete(key);
  }

  /** How many answers are kept (tests). */
  get size(): number {
    return this.entries.size;
  }
}

/** Forget every cached answer of every cache. */
export function forgetStampCaches(): void {
  for (const c of caches) c.forget();
}

/** A stamp of `paths`: size, mtime and inode of each, folders walked; a missing path stamps as missing. */
export function stampPaths(paths: string[]): Stamp {
  const parts: string[] = [];
  let newest = -Infinity;
  const walk = (p: string) => {
    try {
      const s = lstatSync(p, { bigint: true });
      parts.push(`${p}:${s.mtimeNs}:${s.size}:${inodeText(s)}`);
      newest = Math.max(newest, Number(s.mtimeMs));
      if (s.isDirectory()) for (const n of readdirSync(p).sort()) walk(path.join(p, n));
    } catch {
      parts.push(`${p}:-`);
    }
  };
  for (const p of paths) walk(p);
  return { text: parts.join("|"), newest };
}

/**
 * A stamp of a git index file: its size, mtime, inode and the checksum git writes at its end.
 * Undefined when there is none to trust (missing, or written with index.skipHash, so no checksum).
 */
export function stampIndexFile(file: string): Stamp | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const s = fstatSync(fd, { bigint: true });
    if (s.size < 64n) return undefined;
    const tail = Buffer.alloc(32);
    readSync(fd, tail, 0, 32, Number(s.size) - 32);
    if (tail.subarray(12).every((b) => b === 0)) return undefined;
    return { text: `${file}:${s.size}:${s.mtimeNs}:${inodeText(s)}:${tail.toString("hex")}`, newest: Number(s.mtimeMs) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A repository's own git folder (HEAD, per-worktree refs) and its common folder (refs, packed-refs). */
export interface GitDirs {
  gitdir: string;
  common: string;
}

/**
 * The real git folders of a repository given its worktree root (a `.git` folder, or a `.git`
 * file naming one) or, with `bare`, its git folder itself. Read from files, never by running git.
 * Undefined when they cannot be told.
 */
export function resolveGitDirs(dir: string, bare = false): GitDirs | undefined {
  try {
    let gitdir: string;
    if (bare) gitdir = dir;
    else {
      const dot = path.join(dir, ".git");
      if (lstatSync(dot).isDirectory()) gitdir = dot;
      else {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
        if (!m) return undefined;
        gitdir = path.resolve(dir, m[1]!);
      }
    }
    gitdir = realpathSync(gitdir);
    if (!statSync(path.join(gitdir, "HEAD")).isFile()) return undefined;
    let common = gitdir;
    let named: string | undefined;
    try {
      named = readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (named !== undefined) {
      if (!named) return undefined;
      common = realpathSync(path.resolve(gitdir, named));
    }
    return { gitdir, common };
  } catch {
    return undefined;
  }
}

/** A stamp of the ref files a `for-each-ref` of `prefixes` (refs/heads, refs/tags) reads, or undefined when the folders cannot be told. */
export function stampRefs(dirs: GitDirs | undefined, prefixes: string[]): Stamp | undefined {
  if (!dirs) return undefined;
  return stampPaths([path.join(dirs.gitdir, "HEAD"), ...["packed-refs", "reftable", ...prefixes].map((f) => path.join(dirs.common, f))]);
}
