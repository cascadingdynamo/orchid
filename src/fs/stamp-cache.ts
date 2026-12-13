import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "./regular-file.js";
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
 * - One stamp is of content, not stat data: a git index (stampIndexFile), by its size and the
 *   checksum git writes at its end. A git may rewrite an index without changing a byte (Apple Git
 *   2.54's write-tree does on every run, #667), and a hash has no tick, so the two-second rule
 *   does not apply to it.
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
  /** getFound's inputs per key as its last read named them, kept or not: what to stamp before the next read. */
  private readonly found = new Map<string, string[]>();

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
   * includes), from one read that gives both (#437: never a second process to find the inputs).
   * `known` are the inputs known before the read (the config file itself); with them, every input
   * an earlier read of `key` found is stamped before and after `read()`. The answer is kept only
   * when every input it names (`inputs`; undefined: they cannot be told, nothing is kept) was
   * stamped, and none changed. An input it names that was not stamped (an include just added) is
   * learned, and read once more with it stamped. Kept answers are checked against their inputs:
   * while those are unchanged, so is what `read()` would name, since it reads only them.
   */
  getFound(key: string, known: readonly string[], read: () => { value: T; inputs: string[] | undefined }): T {
    const hit = this.entries.get(key);
    if (hit?.inputs && stampEntries(hit.inputs).text === hit.stamp) return hit.value;
    this.entries.delete(key);
    let stamped = [...new Set([...known, ...(this.found.get(key) ?? [])])];
    for (let round = 0; ; round++) {
      const before = stampEntries(stamped);
      const r = read();
      if (!r.inputs) return r.value;
      const after = stampEntries(stamped);
      const unstamped = r.inputs.filter((f) => !stamped.includes(f));
      this.found.set(key, [...new Set([...known, ...r.inputs])]);
      if (!unstamped.length) {
        if (after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS) this.entries.set(key, { stamp: before.text, value: r.value, inputs: stamped });
        return r.value;
      }
      if (round > 0) return r.value;
      stamped = [...stamped, ...unstamped];
    }
  }

  /** Drop the answers whose key `match` names (what an operation removed), or all of them. */
  forget(match: (key: string) => boolean = () => true): void {
    for (const key of [...this.entries.keys()]) if (match(key)) this.entries.delete(key);
    for (const key of [...this.found.keys()]) if (match(key)) this.found.delete(key);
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
 * A stamp of a git index file's content: its size and the checksum git writes at its end (a hash of
 * every byte before it). Not its mtime, ctime or inode: some git rewrites an index whose bytes it
 * did not change (Apple Git 2.54's write-tree renames a fresh copy over it on every run, #667), and a
 * stamp of that file would change on every read, so an answer about the index would never be kept.
 * A content hash also has no timestamp tick for a second write to hide in, so its `newest` is never
 * recent. Undefined when there is none to trust (missing, or written with index.skipHash, so no checksum).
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
    return { text: `${file}:${s.size}:${tail.toString("hex")}`, newest: -Infinity };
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
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readRegularFile(dot, PROJECT_FILE_MAX));
        if (!m) return undefined;
        gitdir = path.resolve(dir, m[1]!);
      }
    }
    gitdir = realpathSync(gitdir);
    if (!statSync(path.join(gitdir, "HEAD")).isFile()) return undefined;
    let common = gitdir;
    let named: string | undefined;
    try {
      named = readRegularFile(path.join(gitdir, "commondir"), PROJECT_FILE_MAX).trim();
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
