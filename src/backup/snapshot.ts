import { agentAreaOf, agentPlaceOf, agentRepoGit, cloneProblem, execGit, HARDENED_FETCH, mirrorDir, syncMirror } from "../git/daemon-git.js";
import { PROJECT_FILE_MAX, readRegularBytes, readRegularFile } from "../fs/regular-file.js";
import { copyIntoPlace, dropJailScratch, jailScratch, placeJail } from "../authority/place-jail.js";
import { readlinkSync, renameSync, symlinkSync } from "node:fs";
import { copyIndex } from "../git/index-copy.js";
import { canWriteTreeAt, removeName, replaceFile, safeFolder, writeTreeAt } from "../fs/daemon-write.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { GIT_OUTPUT } from "../text/lines.js";
import { IGNORE_ORCHID, inOrchidDir } from "../git/own-state.js";
import { SANDBOX_PLACEHOLDERS } from "../git/owner-files.js";
import { forgetStampCaches, resolveGitDirs, StampCache, stampIndexFile, stampRefs, type GitDirs } from "../fs/stamp-cache.js";
import type { Ledger } from "../ledger/ledger.js";
import { LEASE_WAIT, withLease } from "../ledger/lease.js";
import { redactSecrets } from "../ledger/redact.js";

/**
 * Snapshots of agents' worktrees, kept where no agent can write (#80). The destructive-command
 * checks read the command; a delete through `node -e`, a test script or a Write of empty content
 * gets past any reading. This layer does not depend on catching the command: before every agent
 * Bash command and on a timer, Orchid copies the worktree (untracked files that are not ignored
 * included) and every branch and tag tip into `<project>/.orchid/backup.git`, which the sandbox
 * keeps read-only for agents.
 *
 * Every git command here runs in backup.git, never in the worktree's own repository: a worktree's
 * `.git` file and admin folder are agents' to write, and git run by Orchid outside the sandbox must
 * not read a config an agent wrote (core.fsmonitor runs a program). backup.git's config is Orchid's.
 * The worktree is read only as files (GIT_WORK_TREE), its .gitignore as patterns. Objects are
 * copied in (fetch, add), never borrowed through alternates, so a wrecked `.git` loses nothing here.
 */

export interface BackupOptions {
  /** Days snapshots and saved tips are kept. */
  retentionDays: number;
  /** Minutes between timed snapshots of each active worktree. */
  intervalMinutes: number;
  /** Files larger than this many MB are left out of a snapshot (and named in its message). */
  maxFileMb: number;
}

export const DEFAULT_BACKUPS: BackupOptions = { retentionDays: 14, intervalMinutes: 5, maxFileMb: 20 };

export function backupsConfig(raw: unknown, file: string): BackupOptions {
  if (raw === undefined) return { ...DEFAULT_BACKUPS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: backups must be an object`);
  const out = { ...DEFAULT_BACKUPS, ...(raw as Partial<BackupOptions>) };
  for (const k of ["retentionDays", "intervalMinutes", "maxFileMb"] as const) {
    if (!(typeof out[k] === "number" && out[k] > 0)) throw new Error(`${file}: backups.${k} must be a number above 0`);
  }
  return out;
}

/** The ledger event a hook writes when a snapshot fails, told once (src/supervisor/sandboxing.ts snapshotFailed); chat posts it in #alerts. */
export const BACKUP_FAILED = "backup.failed";

export function backupDir(root: string): string {
  return path.join(root, ".orchid", "backup.git");
}

/** A snapshot's name for a worktree path: its folder name, made safe for a ref. */
export function worktreeKey(worktree: string): string {
  // A ref part may not start with a dot (.orchestrator) or end in .lock.
  return path.basename(worktree).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "_").replace(/\.lock$/, "_lock") || "root";
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function fromStamp(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : NaN;
}

/**
 * git in backup.git, with only the environment it needs (no GIT_* an agent's shell set leaks in).
 * No system config and none of the settings Orchid's git carries from it (exact), on Windows too:
 * core.autocrlf would change the bytes a snapshot stores and writes back. It runs in the project
 * root, never where the process happens to be (a hook's or the orchestrator's place, PR #283
 * round 5): with GIT_DIR named, the root's own repository is not read, and a path is relative to
 * the work tree's top (GIT_WORK_TREE, the root being outside it).
 */
function bgit(root: string, args: string[], extra: Record<string, string> = {}, input?: string, run: typeof execGit = execGit): string {
  // Only a read may run outside backup.git's lease (#368): every git that writes to or deletes from it runs under the lease.
  if (!BACKUP_READS.has(args[0]!) && !leased.has(path.resolve(root))) throw new Error(`Orchid ran git ${args[0]} in ${backupDir(root)} without holding its lease; every git that writes there runs under it (src/backup/snapshot.ts withBackupLease).`);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  // Every snapshot index gets git's checksum (its cache key, stampIndexFile) and stays one file (the
  // scratch copy takes only it), whatever the owner's global config says (feature.manyFiles, index.skipHash, core.splitIndex).
  // No maintenance behind a fetch (gc.auto=0 does not stop it): it repacks outside the lease, and takes away the folder a snapshot writes to.
  return run(["-c", "index.skipHash=false", "-c", "core.splitIndex=false", "-c", "maintenance.auto=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    maxBuffer: 64 * 1024 * 1024,
    exact: true,
    env: { ...env, GIT_DIR: backupDir(root), GIT_CONFIG_NOSYSTEM: "1", ...extra },
  }).trim();
}

/** The git commands that only read backup.git (and, for ls-files, a snapshot index): the only ones bgit runs outside its lease. */
const BACKUP_READS = new Set(["for-each-ref", "ls-files", "cat-file", "rev-parse", "diff-tree"]);

/** Make backup.git (bare, Orchid's own config) when it is missing. Under its lease (it writes the config). */
function ensureBackup(root: string): void {
  const dir = backupDir(root);
  if (!existsSync(path.join(dir, "HEAD"))) {
    mkdirSync(dir, { recursive: true });
    execGit(["init", "-q", "--bare", dir], { cwd: root, stdio: "ignore" });
    bgit(root, ["config", "core.hooksPath", "/dev/null"]);
    bgit(root, ["config", "gc.auto", "0"]);
  }
  // Orchid's own folder is never work to keep, whatever the project's .gitignore says (#457): without
  // the line, each pass stored backup.git's new objects and the live ledger, and the next pass found
  // those as new. Every git here runs with backup.git as its git dir, so its info/exclude applies to
  // every place snapshotted; written again when missing or changed (a backup.git from before #457).
  const exclude = path.join(dir, "info", "exclude");
  if (readIfExists(exclude) !== `${IGNORE_ORCHID}\n`) {
    mkdirSync(path.dirname(exclude), { recursive: true });
    writeFileSync(exclude, `${IGNORE_ORCHID}\n`);
  }
}

/** The commit a worktree's HEAD names, read from files (never by running git in the worktree). */
export function worktreeHead(root: string, worktree: string): string | undefined {
  const place = agentPlaceOf(worktree);
  if (place && place.place === path.resolve(worktree)) {
    try {
      if (lstatSync(path.join(worktree, ".git")).isDirectory()) return execGit(["-C", worktree, "rev-parse", "--verify", "-q", "HEAD^{commit}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    } catch {
      return undefined;
    }
  }
  let gitdir: string;
  const dot = path.join(worktree, ".git");
  try {
    if (lstatSync(dot).isDirectory()) gitdir = dot;
    else {
      const m = /^gitdir:\s*(.+)$/m.exec(readRegularFile(dot, 4096));
      if (!m) return undefined;
      gitdir = path.resolve(worktree, m[1]!.trim());
    }
    // Read without waiting: an agent can put a FIFO where HEAD is (#375).
    const head = readRegularFile(path.join(gitdir, "HEAD"), 4096).trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return head;
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    if (!ref) return undefined;
    // Resolved in the main repository, whose config agents cannot change.
    return execGit(["-C", root, "rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const tipsFile = (root: string) => path.join(backupDir(root), "orchid-tips.json");

/**
 * backup.git's lease between Orchid's processes (#324, #369, #368): the daemon, each hook process
 * and `orchid undo` snapshot, save tips and restore, and the daemon prunes. Every one of those is
 * one whole operation under the lease, so none interleaves with another:
 *
 * - The prune's `gc --prune=now` deletes every object no ref names. A snapshot names its objects
 *   only at its end (add, write-tree, commit-tree, then update-ref), as a tip save does (fetch);
 *   a gc between the first and the last would delete objects of a snapshot whose ref is then
 *   saved, and an approval would go ahead on a backup that cannot be restored.
 * - The prune removes the snapshot indexes (they may name objects gc deleted): never one a
 *   snapshot is using.
 * - orchid-tips.json is read and written with the refs it describes: a prune that deletes a saved
 *   tip and drops its record cannot interleave with a save that read the record before and writes
 *   it back after (the record would name a ref that is gone).
 * - A restore reads a snapshot's objects while no prune can delete them.
 *
 * It is held by construction: bgit refuses any git but a read in backup.git unless this process
 * holds the lease for that root now (`leased`). Taken again inside itself (a snapshot pass that
 * saves tips and snapshots each place), it is already held and the work just runs. A row in the
 * project's ledger (src/ledger/lease.ts), which every one of those processes holds; the git runs
 * outside any ledger transaction.
 */
export function withBackupLease<T>(ledger: Ledger, root: string, fn: () => T): T {
  const key = path.resolve(root);
  if (leased.has(key)) return fn();
  return withLease(ledger, "backup", () => {
    leased.add(key);
    try {
      return fn();
    } finally {
      leased.delete(key);
    }
  });
}

/** The project roots whose backup.git lease this process holds now (withBackupLease). */
const leased = new Set<string>();

/** Which tip of each ref backup.git holds, and the ref it is saved as (orchid-tips.json). */
type SavedTips = Record<string, { sha: string; saved: string }>;

function readSavedTips(root: string): SavedTips {
  try {
    const raw = JSON.parse(readFileSync(tipsFile(root), "utf8")) as Record<string, unknown>;
    // An entry without the ref it is saved as (the file's first form) cannot be checked against a prune: dropped, so saved again.
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => v && typeof v === "object" && typeof (v as { sha?: unknown }).sha === "string" && typeof (v as { saved?: unknown }).saved === "string")) as SavedTips;
  } catch {
    return {};
  }
}

/**
 * Save every branch and tag tip of the main repository that changed since the last save, under
 * refs/tips/<stamp>/..., so a rewritten or deleted branch's old commits stay reachable here.
 */
export function saveTips(ledger: Ledger, root: string, now = new Date()): number {
  return withBackupLease(ledger, root, () => {
    ensureBackup(root);
    return saveTipsLocked(root, now);
  });
}

function saveTipsLocked(root: string, now: Date): number {
  const current = currentTips(root);
  const saved = readSavedTips(root);
  const changed = Object.entries(current).filter(([ref, sha]) => saved[ref]?.sha !== sha);
  if (!changed.length) return 0;
  const at = stamp(now);
  const fetched: SavedTips = {};
  // From the main repository, and from each clone's mirror (daemon-owned): never from a clone itself.
  const bySource = new Map<string, string[]>();
  const places = clonePlaces(root);
  for (const [ref] of changed) {
    const m = /^refs\/places\/([^/]+)\/(heads\/.+)$/.exec(ref);
    const place = m ? places.get(m[1]!) : undefined;
    const p = place ? agentPlaceOf(place) : undefined;
    const source = m ? (p ? mirrorDir(p) : undefined) : path.join(root, ".git");
    if (!source) continue;
    const target = `refs/tips/${at}/${ref.slice(5)}`;
    bySource.set(source, [...(bySource.get(source) ?? []), `+${m ? `refs/${m[2]}` : ref}:${target}`]);
    fetched[ref] = { sha: current[ref]!, saved: target };
  }
  for (const [source, specs] of bySource) bgit(root, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", source, ...specs]);
  writeFileSync(tipsFile(root), JSON.stringify({ ...saved, ...fetched }));
  return changed.length;
}

export interface Snapshot {
  ref: string;
  commit: string;
  tree: string;
  /** Files left out for size. */
  skipped: string[];
  /** Git repositories inside the worktree (submodules too), left out whole. */
  nested: string[];
  /** False when the tree was the same as the last snapshot's (nothing new was stored). */
  stored: boolean;
}

/** A worktree's latest snapshot: its ref, commit, tree and time. */
export interface LatestSnapshot {
  ref: string;
  commit: string;
  tree: string;
  /** The HEAD commit it was taken on, "" for none. */
  parent: string;
  at: number;
}

/** Every worktree's latest snapshot, by key (taken at or before `before`), from one git: what a pass over several places shares. */
export function latestSnapshots(root: string, before = Infinity, key?: string): Map<string, LatestSnapshot> {
  const out = new Map<string, LatestSnapshot>();
  if (!existsSync(backupDir(root))) return out;
  const lines = bgit(root, ["for-each-ref", "--format=%(objectname) %(tree) %(refname) %(parent)", key ? `refs/snapshots/${key}/` : "refs/snapshots/"]);
  for (const l of lines ? lines.split(GIT_OUTPUT) : []) {
    const [commit, tree, ref, parent = ""] = l.split(" ");
    const parts = ref!.split("/");
    const at = fromStamp(parts.at(-1)!.replace(/-\d+$/, ""));
    if (!(at <= before) || parts.length !== 4) continue;
    const k = parts[2]!;
    const seen = out.get(k);
    // Same second: the later -n suffix wins, as the sort by name did.
    if (!seen || at > seen.at || (at === seen.at && suffix(ref!) > suffix(seen.ref))) out.set(k, { ref: ref!, commit: commit!, tree: tree!, parent, at });
  }
  return out;
}

const suffix = (ref: string) => Number(/-(\d+)$/.exec(ref)?.[1] ?? 1);

/** The latest snapshot ref of a worktree, with its tree. */
export function latestSnapshot(root: string, key: string, before = Infinity): LatestSnapshot | undefined {
  return latestSnapshots(root, before, key).get(key);
}

export interface SnapshotOptions {
  now?: Date;
  maxFileMb?: number;
  force?: boolean;
  label?: string;
  /** The worktree's HEAD commit, when the caller has just read it (one git fewer). */
  head?: string;
  /** Every worktree's latest snapshot, from latestSnapshots() earlier in the same pass. */
  latest?: Map<string, LatestSnapshot>;
  /** Told when the snapshot index was made again after repeated write-tree failures (the ledger keeps it). */
  onRebuild?: (why: string) => void;
}

/** Consecutive write-tree failures (not a missing object) in one place before its snapshot index is made again. */
export const WRITE_TREE_RETRIES = 3;
const AT_WRITE_TREE = Symbol("write-tree");
/** git's empty tree, in both object formats. */
const isEmptyTree = (tree: string) => tree === "4b825dc642cb6eb9a060e54bf8d69288fbee4904" || tree === "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const readIfExists = (file: string): string => {
  try {
    return readRegularFile(file, PROJECT_FILE_MAX);
  } catch {
    return "";
  }
};

/**
 * An empty tree is a snapshot of nothing. When files that `add -A` should have taken are there (it
 * leaves none of them behind), the tree is wrong and must never become the latest snapshot: the
 * failure is told and no delete runs until a snapshot works.
 */
export function refuseEmptySnapshot(root: string, worktree: string, work: Record<string, string>, skipped: string[], nested: string[]): void {
  const left = new Set([...skipped, ...nested]);
  const files = bgit(root, ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", ":(top)"], work)
    .split("\0")
    .filter((f) => f && !left.has(f) && !left.has(f.replace(/\/$/, "")));
  if (files.length) throw new Error(`Orchid's snapshot of ${worktree} came out empty, but ${files.length} file${files.length === 1 ? " is" : "s are"} there (${files[0]}${files.length > 1 ? ", ..." : ""}); it was not stored.`);
}

/**
 * Snapshot a worktree's files into backup.git: its HEAD commit (fetched in) as the parent, the
 * working tree, untracked files that are not ignored included, as the tree. Skipped when the tree
 * is the same as the last snapshot's, unless `force` (an undo point always gets its own ref).
 * An unchanged worktree costs two git (ls-files, add); the head is read only to store a commit.
 */
export function snapshotWorktree(ledger: Ledger, root: string, worktree: string, options: SnapshotOptions = {}): Snapshot | undefined {
  if (!existsSync(worktree)) return undefined;
  return withBackupLease(ledger, root, () => snapshotLocked(root, worktree, options));
}

function snapshotLocked(root: string, worktree: string, options: SnapshotOptions): Snapshot {
  ensureBackup(root);
  const now = options.now ?? new Date();
  const key = worktreeKey(worktree);
  // A persistent index per worktree keeps `add -A` fast (git reuses the stat data of unchanged files).
  const indexDir = path.join(backupDir(root), "orchid-index");
  mkdirSync(indexDir, { recursive: true });
  const index = path.join(indexDir, key);
  const max = (options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb) * 1024 * 1024;
  // Everything below is read from the files and the index as they are NOW, and is read again whole
  // after the index was removed (`capture(true)`): nothing decided before a rebuild is reused after
  // it (PR #283 review: a listing made against the old index let `add` be skipped, and an empty tree
  // became the latest snapshot).
  const capture = (rebuilt: boolean): Pick<Snapshot, "tree" | "skipped" | "nested"> => {
    // Gitlinks are dropped from Orchid's own index first, read again on every snapshot (PR #283 round
    // 5): git compares none, an ignored one cannot make `add` fail on its exclusion, and a nested
    // repository replaced by plain files is snapshotted again. So is anything in Orchid's own folder
    // an index from before #457 holds: `add -A` would keep a tracked entry, ignored or not.
    dropUnkept(root, index);
    // Every git that reads the place's files runs on a scratch git folder and index of its own (#537
    // re-review): in the place jail only the place and that folder are bound, never backup.git.
    const scratch = scratchFor(root, index);
    try {
      const work = scratch.work(worktree);
      const candidates = bgit(root, ["ls-files", "-z", "--full-name", "--others", "--modified", "--exclude-standard", "--", ":(top)"], work)
        .split("\0")
        .filter(Boolean);
      const skipped = candidates.filter((f) => {
        try {
          const s = lstatSync(path.join(worktree, f));
          return s.isFile() && s.size > max;
        } catch {
          return false;
        }
      });
      // The worktree's own .git file is not work to keep, nor is a nested repository (ls-files lists
      // one as `dir/`): its files are its own repository's, and git would keep only a gitlink, which
      // later snapshots leave out (Orchid's git compares no gitlink, src/git/daemon-git.ts noNestedRepos).
      // Nothing else untracked and nothing modified (ls-files checks racily clean entries by content):
      // `add` would change nothing, and is not run (unless the index was just made again: then it holds
      // nothing, and the listing says nothing about what it should). It would still rewrite the index
      // whenever an entry is racily clean (a file's mtime in the index's own second), which drops the
      // index's cached trees and the cached answer below with it.
      const nested = candidates.filter((f) => f.endsWith("/")).map((f) => f.slice(0, -1));
      if (rebuilt || candidates.length > nested.length) {
        bgit(root, ["add", "-A", "--", ":(top)", ":(top,exclude,literal).git", ...[...skipped, ...nested].map((f) => `:(top,exclude,literal)${f}`)], work);
        scratch.keep(root, index);
      }
      // A project .gitignore can re-include it (`!.orchid/`) past backup.git's info/exclude: taken out again.
      if (candidates.some(inOrchidDir)) dropEntries(root, index);
      let tree: string;
      try {
        tree = indexTree(root, index);
      } catch (err) {
        throw Object.assign(err as Error, { [AT_WRITE_TREE]: true });
      }
      if (isEmptyTree(tree)) refuseEmptySnapshot(root, worktree, work, skipped, nested);
      return { tree, skipped, nested };
    } finally {
      dropJailScratch(scratch.dir);
    }
  };
  // The index is only a cache of file stats: it is made again from the files when it names objects a
  // failed snapshot left behind (would fail every snapshot from now on), when git cannot read it at
  // all (unreadableIndex, whichever read fails first), and when write-tree failed
  // WRITE_TREE_RETRIES times running for any other reason (a damaged index would not mend by itself
  // before the daily prune). Any other failure would come back the same, and rehashing every file
  // each time would not mend it.
  const failsFile = `${index}.fails`;
  const remake = (): Pick<Snapshot, "tree" | "skipped" | "nested"> => {
    rmSync(index, { force: true });
    rmSync(failsFile, { force: true });
    return capture(true);
  };
  let took: Pick<Snapshot, "tree" | "skipped" | "nested">;
  try {
    took = capture(false);
    rmSync(failsFile, { force: true });
  } catch (err) {
    if (missingObject(err) || unreadableIndex(err)) {
      took = remake();
    } else if ((err as Record<symbol, unknown>)?.[AT_WRITE_TREE]) {
      const n = (Number(readIfExists(failsFile)) || 0) + 1;
      if (n < WRITE_TREE_RETRIES) {
        writeFileSync(failsFile, String(n));
        throw err;
      }
      options.onRebuild?.(`write-tree failed ${n} times running in ${worktree}; the snapshot index was made again from the files. Last error: ${String((err as Error).message).split(GIT_OUTPUT)[0]}`);
      took = remake();
    } else {
      throw err;
    }
  }
  const { tree, skipped } = took;
  const last = options.latest ? options.latest.get(key) : latestSnapshot(root, key);
  const same = last && !options.force && last.tree === tree ? { ref: last.ref, commit: last.commit, ...took, stored: false } : undefined;
  if (same && (options.head ?? last!.parent) === last!.parent) return same;
  // saveTips copies every branch tip in first; a commit no branch holds (a stopped rebase, a detached HEAD) is fetched here.
  let head = options.head ?? worktreeHead(root, worktree);
  if (head) {
    try {
      bgit(root, ["cat-file", "-e", `${head}^{commit}`]);
    } catch {
      try {
        bgit(root, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", commitSource(root, worktree), head]);
        bgit(root, ["cat-file", "-e", `${head}^{commit}`]);
      } catch {
        // Taken without its commit, every file counts as never committed: more is asked about, not less.
        head = undefined;
      }
    }
  }
  // The same files on another commit are another snapshot: what is uncommitted is read against its parent (snapshotChanges).
  if (same && (head ?? "") === last!.parent) return same;
  const message = [`snapshot ${worktree} ${now.toISOString()}${options.label ? ` (${options.label})` : ""}`, ...(skipped.length ? ["", `Left out (over ${options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb} MB): ${skipped.join(", ")}`] : [])].join("\n");
  const commit = bgit(root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], { GIT_AUTHOR_NAME: "Orchid", GIT_AUTHOR_EMAIL: "orchid@localhost", GIT_COMMITTER_NAME: "Orchid", GIT_COMMITTER_EMAIL: "orchid@localhost" });
  const at = stamp(now);
  // Created only where no ref is yet (an empty old value): a second snapshot in the same second takes the next -n.
  for (let n = 1; ; n++) {
    const ref = n === 1 ? `refs/snapshots/${key}/${at}` : `refs/snapshots/${key}/${at}-${n}`;
    try {
      bgit(root, ["update-ref", ref, commit, ""]);
      return { ref, commit, ...took, stored: true };
    } catch (err) {
      if (n >= 50 || !refExists(root, ref)) throw err;
    }
  }
}

/** Where Orchid reads the commits of `worktree`: an agent's clone through its mirror, never the clone itself; else the main repository. */
function commitSource(root: string, worktree: string): string {
  const clone = [...clonePlaces(root).values()].find((p) => path.resolve(p) === path.resolve(worktree));
  const place = clone ? agentPlaceOf(clone) : undefined;
  return place ? syncMirror(place) : path.join(root, ".git");
}

/** Why a snapshot failed, as a fixed category: the alert's text and its dedupe key. The raw stderr goes to the ledger only. */
export const FAILURE_CATEGORIES = ["lease", "index-write", "lock", "missing-object", "permission", "gate-refusal", "other"] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export function failureCategory(err: unknown): FailureCategory {
  const e = err as { message?: string; stderr?: string | Buffer };
  const text = `${e?.message ?? ""}\n${e?.stderr ?? ""}`;
  // Another Orchid process held backup.git (a prune's gc, or another snapshot pass) for the whole wait: not git's failure.
  if ((err as { code?: unknown })?.code === LEASE_WAIT) return "lease";
  if (/Orchid runs no git|its index could not be read|came out empty|was not stored/.test(text)) return "gate-refusal";
  if (missingObject(err)) return "missing-object";
  if (/\.lock\b|cannot lock|could not lock|unable to lock|another git process/i.test(text)) return "lock";
  if (/permission denied|operation not permitted|\bEACCES\b|\bEPERM\b|insufficient permission/i.test(text)) return "permission";
  if (/unable to write (?:new )?index|index file|could not write (?:the )?index|\bindex\b.*\b(?:corrupt|signature|checksum)/i.test(text)) return "index-write";
  return "other";
}

const CATEGORY_WORDS: Record<FailureCategory, string> = {
  lease: "another Orchid process was saving or pruning backups and did not finish within 30 seconds",
  "index-write": "git could not write its snapshot index",
  lock: "a git lock was held",
  "missing-object": "the snapshot store is missing an object",
  permission: "git was denied access to a file",
  "gate-refusal": "Orchid's git checks refused the snapshot",
  other: "git failed and did not say why",
};

/**
 * Why a snapshot failed, for the owner and the agent: in Orchid's words and git's own first error, on one
 * line, with no secret or home folder in it. `quoted`: how git's words are shown, since an agent picks
 * the file names in them.
 */
export function failureText(err: unknown, quoted = (said: string) => said): string {
  const e = err as { message?: string; stderr?: string | Buffer };
  const category = failureCategory(err);
  // Another failure than git's (a full disk) says so itself; "Command failed" only repeats the command.
  const said = /^(?:error|fatal): .+/m.exec(`${e?.stderr ?? ""}\n${e?.message ?? ""}`)?.[0] ?? (category === "other" && !/^Command failed/.test(e?.message ?? "") ? e?.message?.split(GIT_OUTPUT)[0] : undefined);
  const plain = said && redactSecrets(said).replaceAll(homedir(), "~").replace(/(\/Users|\/home|[A-Z]:[\\/]Users)[\\/][^\\/\s'"]+/g, "~").replace(/[\s.]+$/, "");
  return !plain ? CATEGORY_WORDS[category] : category === "other" ? quoted(plain) : `${CATEGORY_WORDS[category]}: ${quoted(plain)}`;
}

/**
 * Whether a git failure says the snapshot index itself cannot be read (corrupt, a format this git
 * does not know, a split index whose shared half is gone, #667 review). Any read of it can be the
 * first to fail (the gitlink check is), and it would fail the same way every time: it is made again.
 */
function unreadableIndex(err: unknown): boolean {
  const e = err as { message?: string; stderr?: string | Buffer };
  return /index file open failed|index file corrupt|bad signature 0x|bad index file sha1 signature|bad index version|index file smaller than expected|index uses \S+ extension, which we do not understand/.test(`${e?.message ?? ""}\n${e?.stderr ?? ""}`);
}

/** Whether a git failure says an object is missing (an index naming one: `invalid object <mode> <id> for <path>`). */
function missingObject(err: unknown): boolean {
  const e = err as { message?: string; stderr?: string | Buffer };
  return /\binvalid object [0-7]+ [0-9a-f]{40,64}\b|\bunable to read [0-9a-f]{40,64}\b|\bmissing (?:blob|tree) [0-9a-f]{40,64}\b/.test(`${e?.message ?? ""}\n${e?.stderr ?? ""}`);
}

/**
 * The tree of a snapshot index: write-tree, or its last answer while the index file is unchanged (see indexTrees).
 * Apple Git 2.54 trusts the index's cached trees without checking their objects are there: with the
 * root tree gone it prints its id and exits 0 (#667), so a lost snapshot would never be stored
 * again. The root tree is checked (a file stat while it is loose, as a tree just written is; one
 * `cat-file` once it is packed), and when it is missing the trees are built again from the entries:
 * `--ignore-cache-tree`, hidden in git ("only useful for debugging") and kept here on purpose. Not
 * on every run: on a 50,000-file place with loose objects it took 320 ms against 28 ms.
 * shortcut: on Apple's git a cached subtree or blob whose object alone is gone (its root still
 * there) is not caught; gc never leaves that (a root keeps all it names), only damage by hand or an
 * unclean shutdown (git syncs no loose object by default) could. Upgrade if one is ever seen.
 */
function indexTree(root: string, index: string): string {
  return indexTrees.get(index, () => stampIndexFile(index), () => {
    const env = { GIT_INDEX_FILE: index };
    const tree = bgit(root, ["write-tree"], env);
    return treeStored(root, tree) ? tree : bgit(root, ["write-tree", "--ignore-cache-tree"], env);
  });
}

/** Whether backup.git holds the tree `tree`: its loose file, else asked of git (packed). */
function treeStored(root: string, tree: string): boolean {
  if (existsSync(path.join(backupDir(root), "objects", tree.slice(0, 2), tree.slice(2)))) return true;
  try {
    bgit(root, ["cat-file", "-e", `${tree}^{tree}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * A scratch git folder for one snapshot's reads of a place (#537 re-review): a bare repository
 * with backup.git's config and exclude file, no objects, and a link to (or copy of) the place's
 * snapshot index. Its `work` runs git on the place with it; `keep` moves the objects git wrote into
 * backup.git and its index over the snapshot index, outside the jail.
 */
function scratchFor(root: string, index: string) {
  const dir = jailScratch(root);
  const backup = backupDir(root);
  mkdirSync(path.join(dir, "objects"));
  mkdirSync(path.join(dir, "refs"));
  mkdirSync(path.join(dir, "info"));
  writeFileSync(path.join(dir, "HEAD"), "ref: refs/heads/snapshot\n");
  writeFileSync(path.join(dir, "config"), readIfExists(path.join(backup, "config")));
  writeFileSync(path.join(dir, "info", "exclude"), readIfExists(path.join(backup, "info", "exclude")));
  const own = path.join(dir, "index");
  // A copy, not a link: a link would change the index's stamp, and every cache keyed on it. A copy
  // that keeps the index's age: git checks a racily clean entry by content only while the index is
  // not newer than it (src/git/index-copy.ts).
  if (existsSync(index)) copyIndex(index, own);
  return {
    dir,
    work: (worktree: string) => ({ GIT_DIR: dir, GIT_WORK_TREE: worktree, GIT_INDEX_FILE: own }),
    keep: (root_: string, to: string) => {
      moveObjects(path.join(dir, "objects"), path.join(backupDir(root_), "objects"));
      if (existsSync(own)) renameSync(own, to);
    },
  };
}

/** Move the object files (loose, and packs) git wrote into a scratch folder's `from` into backup.git's `to`: plain files only, an object already there kept. */
function moveObjects(from: string, to: string): void {
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (!e.isDirectory() || !(/^[0-9a-f]{2}$/.test(e.name) || e.name === "pack")) continue;
    const dest = path.join(to, e.name);
    mkdirSync(dest, { recursive: true });
    for (const f of readdirSync(path.join(from, e.name), { withFileTypes: true })) {
      if (!f.isFile() || existsSync(path.join(dest, f.name))) continue;
      renameSync(path.join(from, e.name, f.name), path.join(dest, f.name));
    }
  }
}

/**
 * Take every gitlink, and every entry in Orchid's own folder, out of a snapshot index (`file`). Read and written as data, with no work tree: `ls-files --stage` and
 * `update-index --index-info` compare nothing, so no git starts in a nested repository.
 */
function dropUnkept(root: string, file: string): void {
  if (!existsSync(file)) return;
  gitlinkFree.get(file, () => stampIndexFile(file), () => {
    dropEntries(root, file);
    return true;
  });
}

/**
 * Remove every gitlink and every entry in Orchid's own folder from an index file, uncached: the
 * snapshot index (dropUnkept) and a restore's index, which may hold a snapshot from before #457.
 */
function dropEntries(root: string, file: string): void {
  const index = { GIT_INDEX_FILE: file };
  // "160000 <id> <stage>\t<path>": removed by mode 0 with a null id of the same length.
  const unkept = bgit(root, ["ls-files", "-z", "--stage"], index)
    .split("\0")
    .filter((e) => e.startsWith("160000 ") || inOrchidDir(e.slice(e.indexOf("\t") + 1)));
  if (unkept.length) {
    const removals = unkept.map((e) => `0 ${"0".repeat(e.split(" ")[1]!.length)}\t${e.slice(e.indexOf("\t") + 1)}\0`);
    bgit(root, ["update-index", "-z", "--index-info"], index, removals.join(""));
  }
}

function refExists(root: string, ref: string): boolean {
  try {
    bgit(root, ["rev-parse", "--verify", "-q", ref]);
    return true;
  } catch {
    return false;
  }
}

/** Snapshot the worktree and save the tips: what runs before an agent's command and on the timer. */
export function backupNow(ledger: Ledger, root: string, worktree: string | undefined, options: SnapshotOptions = {}): Snapshot | undefined {
  return withBackupLease(ledger, root, () => {
    saveTips(ledger, root, options.now);
    return worktree ? snapshotWorktree(ledger, root, worktree, options) : undefined;
  });
}

/** Drop snapshots and saved tips older than the retention, then let git drop what nothing names. */
export function pruneBackups(ledger: Ledger, root: string, retentionDays: number, now = new Date()): number {
  if (!existsSync(backupDir(root))) return 0;
  return withBackupLease(ledger, root, () => pruneLocked(root, retentionDays, now));
}

function pruneLocked(root: string, retentionDays: number, now: Date): number {
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  const out = bgit(root, ["for-each-ref", "--format=%(refname)", "refs/snapshots/", "refs/tips/", "refs/undo/"]);
  const old = (out ? out.split(GIT_OUTPUT) : []).filter((ref) => {
    const part = ref.startsWith("refs/tips/") || ref.startsWith("refs/undo/") ? ref.split("/")[2]! : ref.split("/").pop()!.replace(/-\d+$/, "");
    const at = fromStamp(part.replace(/-\d+$/, ""));
    return Number.isFinite(at) && at < cutoff;
  });
  if (!old.length) return 0;
  bgit(root, ["update-ref", "--stdin"], {}, old.map((r) => `delete ${r}\n`).join(""));
  // orchid-tips.json says which tips backup.git holds: a tip whose saved ref went is not held any
  // more, and is saved again at the next saveTips (else a branch deleted later could not be restored).
  const gone = new Set(old);
  const saved = readSavedTips(root);
  const kept = Object.fromEntries(Object.entries(saved).filter(([, v]) => !gone.has(v.saved)));
  if (existsSync(tipsFile(root))) writeFileSync(tipsFile(root), JSON.stringify(kept));
  bgit(root, ["gc", "-q", "--prune=now"]);
  // gc deleted what no ref names: blobs and trees the snapshot indexes may still list for files
  // unchanged since (add skips them by their stat data), so write-tree would fail on them. The
  // indexes start again (the next add of each worktree hashes every file once), and so do the
  // cached trees. A restore's index (restore-<pid>) is its own run's, and is left to it.
  const indexDir = path.join(backupDir(root), "orchid-index");
  for (const name of existsSync(indexDir) ? readdirSync(indexDir) : []) if (!name.startsWith("restore-")) rmSync(path.join(indexDir, name), { recursive: true, force: true });
  for (const cache of [indexTrees, gitlinkFree]) cache.forget((index) => index.startsWith(indexDir + path.sep) && !path.basename(index).startsWith("restore-"));
  return old.length;
}

/** Write a snapshot's files back into `worktree` (made again when it was deleted). Files it lacks are left alone. */
export function restoreFiles(ledger: Ledger, root: string, commit: string, worktree: string): number {
  return withBackupLease(ledger, root, () => restoreFilesLocked(root, commit, worktree));
}

function restoreFilesLocked(root: string, commit: string, worktree: string): number {
  mkdirSync(worktree, { recursive: true });
  // The index and the checked-out files in a folder made for this restore alone (jailScratch),
  // outside the place: on macOS the copy into the place binds it read-only, and nothing else of Orchid's.
  const own = jailScratch(root);
  try {
    const index = path.join(own, "index");
    bgit(root, ["read-tree", commit], { GIT_INDEX_FILE: index });
    // A snapshot from before #457 may hold .orchid/ (the ledger, backup.git's own files): never written back.
    dropEntries(root, index);
    if (agentAreaOf(worktree) !== undefined) restoreIntoPlace(root, worktree, own, index);
    else bgit(root, ["checkout-index", "-a", "-f"], { GIT_WORK_TREE: worktree, GIT_INDEX_FILE: index });
    return bgit(root, ["ls-files", "-z", "--stage"], { GIT_INDEX_FILE: index }).split("\0").filter(Boolean).length;
  } finally {
    dropJailScratch(own);
  }
}

/**
 * A restore into an agent's place (#537 re-review): git writes the snapshot's files into a folder
 * of Orchid's own, never into the place, and they go into the place from there. On Linux by
 * daemon-write.ts writeTreeAt, which opens each folder from the one above it and never follows a
 * link, so nothing is written outside the place, race or not. On macOS by a copy inside the place
 * jail, where the place is the only folder it can write. On native Windows (no jail, no openat)
 * by replaceFile, whose one narrow race is at its rename: agents there run in restricted mode, where
 * a process racing it is a command the owner approved, which could write those files itself.
 */
function restoreIntoPlace(root: string, worktree: string, own: string, index: string): void {
  const files = path.join(own, "files");
  mkdirSync(files);
  bgit(root, ["checkout-index", "-a", "-f"], { GIT_WORK_TREE: files, GIT_INDEX_FILE: index });
  if (canWriteTreeAt()) {
    const failed = writeTreeAt(files, worktree);
    if (failed.length) throw new Error(`Orchid restored ${worktree} except ${failed.length} name${failed.length === 1 ? "" : "s"} it found a link or a file in the way of (${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ", ..." : ""}); it wrote nothing through them.`);
    return;
  }
  const jail = placeJail();
  if (jail) return copyIntoPlace(jail, files, worktree);
  writeTreeInto(files, worktree, worktree);
}

/** The largest file a restore writes back: a snapshot keeps none larger than its own limit. */
const RESTORE_FILE_MAX = 4 * 1024 * 1024 * 1024;

/** Write every file and link under `from` (Orchid's own) to the same name under `to`, inside the place `place`, through daemon-write. */
function writeTreeInto(from: string, to: string, place: string): void {
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) {
      safeFolder(dst, place);
      writeTreeInto(src, dst, place);
    } else if (e.isSymbolicLink()) {
      removeName(dst, place);
      symlinkSync(readlinkSync(src), dst);
    } else if (e.isFile()) replaceFile(dst, readRegularBytes(src, RESTORE_FILE_MAX, { noFollow: true }), place, { mode: lstatSync(src).mode & 0o777 });
  }
}

/** Saved tips of `ref` (refs/heads/x), oldest first, for restoring a rewritten or deleted branch. */
export function savedTips(root: string, ref: string): { at: number; commit: string; saved: string }[] {
  if (!existsSync(backupDir(root))) return [];
  const out = bgit(root, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tips/"]);
  return (out ? out.split(GIT_OUTPUT) : [])
    .map((l) => {
      const [commit, saved] = l.split(" ");
      const parts = saved!.split("/");
      return { at: fromStamp(parts[2]!), commit: commit!, saved: saved!, name: `refs/${parts.slice(3).join("/")}` };
    })
    .filter((t) => t.name === ref)
    .sort((a, b) => a.at - b.at)
    .map(({ at, commit, saved }) => ({ at, commit, saved }));
}

/**
 * Put a commit from backup.git back as `ref`: in the main repository, or for
 * `refs/places/<key>/heads/<b>` as branch <b> of that agent's clone, pushed with its receive side
 * pinned (no hooks of the clone's run).
 */
export function restoreRef(ledger: Ledger, root: string, ref: string, commit: string): void {
  withBackupLease(ledger, root, () => restoreRefLocked(root, ref, commit));
}

function restoreRefLocked(root: string, ref: string, commit: string): void {
  const m = /^refs\/places\/([^/]+)\/heads\/(.+)$/.exec(ref);
  if (m) {
    const place = clonePlaces(root).get(m[1]!);
    if (!place) throw new Error(`The clone ${m[1]} is gone; its saved commit ${commit.slice(0, 9)} is in .orchid/backup.git.`);
    const problem = cloneProblem(place);
    if (problem) throw new Error(`Not restoring into ${place}: ${problem}.`);
    // With no OS sandbox (native Windows) Orchid runs no git in the clone (#537 review): the commit's
    // objects go in as a pack file and the branch as a ref file, written without following a link.
    if (!placeJail()) return restoreIntoCloneUnjailed(root, place, m[2]!, commit);
    // Into the clone, through the one hardened entry (#317): its receive-pack runs no hook, gc or maintenance of the clone's.
    bgit(root, [...HARDENED_FETCH, "push", "-q", "--no-verify", path.join(place, ".git"), `+${commit}:refs/heads/${m[2]}`], {}, undefined, agentRepoGit);
    return;
  }
  execGit(["-C", root, "fetch", "-q", "--no-tags", "--no-write-fetch-head", backupDir(root), `+${commit}:refs/orchid/restored`], { cwd: root, stdio: "ignore" });
  execGit(["-C", root, "update-ref", ref, commit], { cwd: root, stdio: "ignore" });
  execGit(["-C", root, "update-ref", "-d", "refs/orchid/restored"], { cwd: root, stdio: "ignore" });
}

/**
 * Put `commit` back as the branch `branch` of the clone `place` with no git run in the clone: the
 * no-sandbox path of restoreRef. backup.git packs everything the commit reaches into a folder of
 * Orchid's; the pack and its index are written into the clone's objects/pack, and the branch into
 * its loose ref file (which wins over packed-refs), all through daemon-write.ts, which follows no
 * link. The clone's hooks, gc and config play no part. A clone whose refs are a reftable is refused.
 */
function restoreIntoCloneUnjailed(root: string, place: string, branch: string, commit: string): void {
  const gitdir = path.join(place, ".git");
  if (existsSync(path.join(gitdir, "reftable"))) throw new Error(`Not restoring into ${place}: its refs are a reftable, which Orchid writes only with git, and this machine has no OS sandbox to run git there in.`);
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`Not a commit id: ${commit}`);
  const own = jailScratch(root);
  try {
    const name = bgit(root, ["pack-objects", "-q", "--revs", path.join(own, "pack")], {}, `${commit}\n`).trim();
    for (const ext of ["pack", "idx"]) {
      const file = `pack-${name}.${ext}`;
      replaceFile(path.join(gitdir, "objects", "pack", file), readRegularBytes(path.join(own, file), RESTORE_FILE_MAX, { noFollow: true }), place, { mode: 0o444 });
    }
    replaceFile(path.join(gitdir, "refs", "heads", ...branch.split("/")), `${commit}\n`, place);
  } finally {
    dropJailScratch(own);
  }
}

/** Worktrees backed up so far (their keys). */
export function snapshotKeys(root: string): string[] {
  const dir = path.join(backupDir(root), "refs", "snapshots");
  try {
    return readdirSync(dir);
  } catch {
    const out = existsSync(backupDir(root)) ? bgit(root, ["for-each-ref", "--format=%(refname)", "refs/snapshots/"]) : "";
    return [...new Set((out ? out.split(GIT_OUTPUT) : []).map((r) => r.split("/")[2]!))];
  }
}

/**
 * What a snapshot holds that its HEAD does not: modified (M), deleted (D) and new, never committed (A).
 *
 * A file whose only difference is CR at the ends of its lines is not a change (#320). A checkout
 * with core.autocrlf (Git for Windows' default) or an `eol=crlf` attribute writes LF blobs to disk
 * as CRLF; the snapshot stores the bytes on disk exactly (bgit has no autocrlf), so every such file
 * differed from HEAD, and the delete checks asked about places nobody had touched, listing files
 * nobody edited. The worktree's own git calls those files clean. Line endings are compared away the
 * same way on every host, so a change of line endings alone is never reported, whoever made it;
 * what is stored is not touched. A binary file, or a mode change, still counts.
 */
export function snapshotChanges(root: string, commit: string): { path: string; status: "M" | "D" | "A"; blob: string }[] {
  // One git: against its parent, or (--root) every file added when it has none. A recent git leaves a
  // file whose lines differ only by a CR at their end out of the list itself; an older one lists it
  // with 0 lines added and 0 removed in --numstat, and it is left out here.
  // -z: any name as it is, where git otherwise quotes one with an accent, a quote or a line break in it.
  const out = bgit(root, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", "--raw", "--numstat", "--ignore-cr-at-eol", "--root", commit]).split("\0");
  // ":<old mode> <new mode> <old blob> <new blob> <status>", then its path; after those, "<added>\t<removed>\t<path>".
  const raw: [entry: string, path: string][] = [];
  let i = 0;
  for (; out[i]?.startsWith(":"); i += 2) raw.push([out[i]!, out[i + 1]!]);
  const unchangedLines = new Set(out.slice(i).filter((l) => l.startsWith("0\t0\t")).map((l) => l.slice(4)));
  return raw.flatMap(([entry, p]) => {
    const [oldMode, newMode, oldBlob, newBlob, s] = entry.slice(1).split(" ");
    if (s === "M" && oldMode === newMode && oldBlob !== newBlob && unchangedLines.has(p)) return [];
    return [{ path: p, status: s === "D" ? "D" : s === "A" ? "A" : "M", blob: newBlob! }];
  });
}

/** The empty file, as git names it. */
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/**
 * The files that differ between two snapshots' trees, without what the sandbox puts there while a command
 * runs: an empty file of a name it keeps (#601), come or gone. Undefined when backup.git no longer holds them.
 */
export function treeChanges(root: string, then: string, now: string): string[] | undefined {
  try {
    // Each file is two fields: `:<mode> <mode> <id> <id> <status>`, then its name.
    const f = bgit(root, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", then, now]).split("\0");
    const left = (how: string, name: string) => /[AD]$/.test(how) && how.includes(EMPTY_BLOB) && SANDBOX_PLACEHOLDERS.includes(name);
    return f.flatMap((name, i) => (i % 2 && !left(f[i - 1]!, name) ? [name] : []));
  } catch {
    return undefined;
  }
}

/** The branch a worktree has checked out, read from its HEAD file. */
export function worktreeBranch(worktree: string): string | undefined {
  try {
    const dot = path.join(worktree, ".git");
    const gitdir = lstatSync(dot).isDirectory() ? dot : path.resolve(worktree, /^gitdir:\s*(.+)$/m.exec(readRegularFile(dot, 4096))![1]!.trim());
    return /^ref:\s*refs\/heads\/(\S+)$/.exec(readRegularFile(path.join(gitdir, "HEAD"), 4096).trim())?.[1];
  } catch {
    return undefined;
  }
}

/** The agents' clones beside the project (src/git/admin.ts), by snapshot key. */
export function clonePlaces(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const area of [`${path.basename(root)}-worktrees`, `${path.basename(root)}-checks`]) {
    const dir = path.join(path.dirname(root), area);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      try {
        if (lstatSync(path.join(dir, n, ".git")).isDirectory()) out.set(worktreeKey(path.join(dir, n)), path.join(dir, n));
      } catch {
        // Not a clone.
      }
    }
  }
  return out;
}

/** A clone's branches, read through its mirror (never git in the clone): `refs/places/<key>/heads/<b>`. */
function cloneTips(root: string, key: string, place: string): Record<string, string> {
  const p = agentPlaceOf(place);
  if (!p) return {};
  let mirror: string;
  try {
    mirror = syncMirror(p);
  } catch {
    return {};
  }
  const lines = listRefs(resolveGitDirs(mirror, true), mirror, ["refs/heads"], () => execGit(["--git-dir", mirror, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], { cwd: root, encoding: "utf8" }).trim());
  return Object.fromEntries((lines ? lines.split(GIT_OUTPUT) : []).map((l) => l.split(" ")).map(([sha, ref]) => [`refs/places/${key}/${ref!.slice(5)}`, sha!]));
}

/** Every branch and tag tip of the main repository now, and every branch of the agents' clones. */
export function currentTips(root: string): Record<string, string> {
  const lines = listRefs(resolveGitDirs(root), root, ["refs/heads", "refs/tags"], () => execGit(["-C", root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], { cwd: root, encoding: "utf8" }).trim());
  const out: Record<string, string> = Object.fromEntries((lines ? lines.split(GIT_OUTPUT) : []).map((l) => l.split(" ")).map(([sha, ref]) => [ref!, sha!]));
  for (const [key, place] of clonePlaces(root)) Object.assign(out, cloneTips(root, key, place));
  return out;
}

/**
 * Git processes are the cost of a snapshot (#284, #193): every agent command snapshots every
 * place, each git a synchronous spawn that blocks the daemon, and slow to start on Windows. Two
 * caches spare the git whose answer cannot have changed. Both are StampCaches (src/fs/stamp-cache.ts,
 * #317): in this process's memory only, checked against the files git itself writes (stamped
 * before and after git runs, at their real paths, never trusted within two seconds of a write),
 * so a change made by anyone (another Orchid process, the owner's git, an agent's git in its
 * clone) is seen:
 *
 * - `refLists`: a repository's `for-each-ref` output (the main repository's branches and tags, a
 *   mirror's branches), against its ref files: HEAD in its git folder; packed-refs, reftable and
 *   the loose refs asked for in its common folder (resolved through a `.git` file and `commondir`).
 *   Git writes a ref by renaming a lock file over it, so every ref write changes the stamp. It
 *   feeds saveTips and currentTips: what backup.git keeps, and the tips an undo point records
 *   (src/authority/undo.ts). Never a permission check: the head the destructive-command checks use
 *   is read fresh for each command (src/supervisor/sandboxing.ts).
 * - `indexTrees`: the tree `write-tree` gave for a snapshot index, against the index file's content
 *   (its size and git's own checksum at its end; not its stat data, which a git that rewrites the
 *   same bytes changes on every run, #667). `add -A` runs whenever ls-files sees a change and
 *   rewrites the index then, so an unchanged stamp means the same tree. Dropped, with the
 *   indexes themselves, when pruneBackups lets git delete objects.
 * - `gitlinkFree`: a snapshot index found to hold no gitlink and nothing of `.orchid/` (dropUnkept), against the same stamp.
 *   Only a write changes what an index holds, and every write changes the stamp; one that dropped
 *   gitlinks rewrote the index while it was read, so that answer is not kept and the next snapshot
 *   reads it again.
 */
const refLists = new StampCache<string>("for-each-ref listings");
const indexTrees = new StampCache<string>("snapshot index trees");
const gitlinkFree = new StampCache<true>("snapshot indexes with no gitlink");

/** `list()` (a for-each-ref of `prefixes`), or its last answer while no ref file in `dirs` changed; nothing is kept when `dirs` could not be resolved. */
function listRefs(dirs: GitDirs | undefined, repo: string, prefixes: string[], list: () => string): string {
  return refLists.get(`${dirs?.common ?? repo}\0${dirs?.gitdir ?? ""}\0${prefixes.join(" ")}`, () => stampRefs(dirs, prefixes), list);
}

/** Forget every cached answer (tests). */
export function forgetGitCaches(): void {
  forgetStampCaches();
}
