import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { inodeText } from "./identity.js";

/**
 * The one way Orchid keeps an answer about files, git or config in memory (#284, #193, #324; the
 * bug class "caches that can return stale answers", #317 class 3). A cached answer is trusted only
 * while every input it was computed from is unchanged, and only when that can be told:
 *
 * - The inputs are stamped (size, mtime, ctime, inode; folders walked or not) before and after the
 *   answer is computed. A write during the computation makes the two differ, and nothing is kept:
 *   the answer may describe either state. What is kept is keyed on the stamp taken before.
 * - The stamp holds ctime, which ordinary writes do not change back (utimes sets mtime, and
 *   changes ctime): a file rewritten to the same size with its old mtime restored still changes
 *   the stamp. It is not proof against everything: on Windows a program can set ChangeTime
 *   (SetFileInformationByHandle), and on FAT ctime is the creation time or a copy of mtime.
 * - The stamped paths are the real ones: a repository's git folder and common folder are resolved
 *   from a `gitdir:` file and a `commondir` file (separate git dir, submodule, linked worktree).
 *   When they cannot be resolved there is no stamp, and nothing is cached. An input that cannot be
 *   stamped means no caching.
 * - A stamp whose newest mtime or ctime is within two seconds of now is not trusted: on a filesystem
 *   with coarse timestamps (FAT and exFAT keep two seconds, SMB may keep one) a second write in the
 *   same tick could change nothing the stamp sees.
 * - What removes the thing an answer describes clears it (`forget`), and every cache is listed
 *   here, so `forgetStampCaches` clears them all.
 *
 * A guard (test/fs/cache-guard.test.ts) fails on any other module-level or long-lived cache in src,
 * unless its allowlist says why it is not one.
 */

/** A stamp of some files: text to compare, and the newest mtime or ctime it holds (ms). */
export interface Stamp {
  text: string;
  newest: number;
}

/** How recent a stamp's newest time may be and still be trusted: the coarsest common tick. */
export const COARSE_MTIME_MS = 2000;

const caches = new Set<StampCache<unknown>>();

/** Answers kept against a stamp of the inputs they were computed from (see the module comment). */
export class StampCache<T> {
  private readonly entries = new Map<string, { stamp: string; value: T; inputs?: string[] }>();

  constructor(readonly name: string) {
    caches.add(this as StampCache<unknown>);
  }

  /**
   * `compute()`, or its last answer for `key` while `stampOf()` is unchanged. `stampOf` returns
   * undefined when there is nothing to trust (the answer is then computed and not kept). An answer
   * `compute` throws is never kept.
   */
  get(key: string, stampOf: () => Stamp | undefined, compute: () => T): T {
    const before = stampOf();
    const hit = this.entries.get(key);
    if (before && hit && hit.stamp === before.text) return hit.value;
    this.entries.delete(key);
    const value = compute();
    const after = stampOf();
    if (before && after && after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS) this.entries.set(key, { stamp: before.text, value });
    return value;
  }

  /**
   * As `get`, for an answer whose inputs are found as it is made (a config file and the files it
   * includes): `find()` names the input files (undefined: they cannot be told, nothing is kept),
   * and the answer is kept against a stamp of those files (stampEntries) before and after
   * `compute()`. Kept answers are checked against the files found when they were made: while those
   * are unchanged, what `find()` would name is too, since it reads only them.
   */
  getFound(key: string, find: () => string[] | undefined, compute: () => T): T {
    const hit = this.entries.get(key);
    if (hit?.inputs && stampEntries(hit.inputs).text === hit.stamp) return hit.value;
    this.entries.delete(key);
    const inputs = find();
    const before = inputs && stampEntries(inputs);
    const value = compute();
    const after = inputs && stampEntries(inputs);
    if (inputs && before && after && after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS) this.entries.set(key, { stamp: before.text, value, inputs: [...inputs] });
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

/** One file's identity: times in nanoseconds, size and exact inode. */
function statText(p: string, s: BigIntStats): string {
  return `${p}:${s.mtimeNs}:${s.ctimeNs}:${s.size}:${inodeText(s)}`;
}

const newestOf = (s: BigIntStats) => Math.max(Number(s.mtimeMs), Number(s.ctimeMs));

/**
 * One stamp of several, or undefined when any of them is (one input that cannot be stamped means
 * no caching). For an answer that depends on more than one kind of input: config files and refs.
 */
export function joinStamps(...stamps: (Stamp | undefined)[]): Stamp | undefined {
  if (stamps.some((s) => !s)) return undefined;
  const all = stamps as Stamp[];
  return { text: all.map((s) => s.text).join("\n"), newest: Math.max(-Infinity, ...all.map((s) => s.newest)) };
}

/**
 * A stamp of each of `paths` itself, links followed, folders not walked: a folder's stamp changes
 * when an entry is added, removed or renamed in it, not when a file in it is written. A missing
 * path stamps as missing, so one that appears later changes the stamp. For answers that depend on
 * which names exist (programs on PATH, the places in a folder) or on a few named files (config).
 */
export function stampEntries(paths: readonly string[]): Stamp {
  const parts: string[] = [];
  let newest = -Infinity;
  for (const p of paths) {
    try {
      const s = statSync(p, { bigint: true });
      parts.push(statText(p, s));
      newest = Math.max(newest, newestOf(s));
    } catch {
      parts.push(`${p}:-`);
    }
  }
  return { text: parts.join("|"), newest };
}

/** A stamp of `paths`: size, mtime, ctime and inode of each, folders walked, links not followed; a missing path stamps as missing. */
export function stampPaths(paths: string[]): Stamp {
  const parts: string[] = [];
  let newest = -Infinity;
  const walk = (p: string) => {
    try {
      const s = lstatSync(p, { bigint: true });
      parts.push(statText(p, s));
      newest = Math.max(newest, newestOf(s));
      if (s.isDirectory()) for (const n of readdirSync(p).sort()) walk(path.join(p, n));
    } catch {
      parts.push(`${p}:-`);
    }
  };
  for (const p of paths) walk(p);
  return { text: parts.join("|"), newest };
}

/**
 * A stamp of a git index file: its size, mtime, ctime, inode and the checksum git writes at its end.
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
    return { text: `${statText(file, s)}:${tail.toString("hex")}`, newest: newestOf(s) };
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
