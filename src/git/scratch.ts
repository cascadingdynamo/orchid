import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { pathKey, tryReal } from "../authority/real-path.js";
import { untrusted } from "../setup/empty-dir.js";
import { orchidScratchDir } from "../setup/user-paths.js";

/**
 * Orchid's scratch folders and the worktrees it makes in them (#239): a revert's branch, a release
 * tree. They were made in the temp folder, where an agent can list them and, on native Windows
 * (no sandbox), point a worktree's `.git` file at a git folder it made, whose config then ran
 * during Orchid's `git revert` or `commit` (a gpg.program, a filter, an external diff).
 *
 * Two things hold now, on every OS alike:
 * - The folders are made in Orchid's state folder (src/setup/user-paths.ts), owner-only, which the
 *   sandbox and Orchid's refusals keep from agents.
 * - A worktree Orchid makes there is pinned right after `git worktree add`: its admin folder is found
 *   from the main repository's own records (never from the worktree's `.git` file), and every git
 *   Orchid runs in it is given that folder (GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE), whatever the
 *   `.git` file says by then. Git in a scratch folder that is not pinned does not run at all.
 *
 * The pins live in this process only: the worktree lives as long as the call that made it.
 */

const pins = new Map<string, NodeJS.ProcessEnv>();

/** The scratch root for `env`, made owner-only and checked: a real folder of this user's, open to no one else. */
export function scratchRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = orchidScratchDir(env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const parent = untrusted(lstatSync(path.dirname(root)), false);
  if (parent) throw new Error(`Orchid's state folder ${path.dirname(root)} is ${parent}, so its scratch folders cannot be trusted. Make it a folder of your own that only you can write.`);
  if (process.platform !== "win32" && (lstatSync(root).mode & 0o077) !== 0 && !lstatSync(root).isSymbolicLink()) chmodSync(root, 0o700);
  const problem = untrusted(lstatSync(root), true);
  if (problem) throw new Error(`Orchid's scratch folder ${root} is ${problem}; nothing is made there.`);
  return realpathSync.native(root);
}

/** A new scratch folder `<prefix>XXXXXX` under the scratch root, owner-only. Remove it when done. */
export function scratchDir(prefix: string, env: NodeJS.ProcessEnv = process.env): string {
  return mkdtempSync(path.join(scratchRoot(env), prefix));
}

const readSmall = (p: string): string | undefined => {
  try {
    const s = lstatSync(p);
    return s.isFile() && s.size < 4096 ? readRegularFile(p, PROJECT_FILE_MAX) : undefined;
  } catch {
    return undefined;
  }
};

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The git common dir of the checkout `root` (the owner's), from its own files. */
function commonDirOf(root: string): string | undefined {
  const dotgit = path.join(root, ".git");
  if (isDir(dotgit)) return tryReal(dotgit);
  const gitdir = /^gitdir: (.+?)\r?\n?$/.exec(readSmall(dotgit) ?? "")?.[1];
  if (!gitdir) return undefined;
  const at = path.resolve(root, gitdir);
  const common = readSmall(path.join(at, "commondir"))?.trim();
  return tryReal(common ? path.resolve(at, common) : at);
}

/**
 * The admin folder `<common>/worktrees/<name>` that records `worktree` as its checkout, read from
 * the main repository's records only. Shared with daemon-git.ts for the agents' linked worktrees.
 */
export function adminOf(common: string, worktree: string, matches: (recorded: string) => boolean = (r) => tryReal(path.dirname(r)) === tryReal(worktree)): string | undefined {
  let names: string[] = [];
  try {
    names = readdirSync(path.join(common, "worktrees"));
  } catch {
    return undefined;
  }
  for (const n of names) {
    const admin = path.join(common, "worktrees", n);
    if (!isDir(admin)) continue;
    const recorded = readSmall(path.join(admin, "gitdir"))?.trim();
    // One record whose path cannot be resolved (a link loop) is skipped, not fatal for the rest.
    if (recorded && matches(recorded)) return admin;
  }
  return undefined;
}

/**
 * Pin the worktree `worktree` that `git worktree add` just made from the checkout `root`. False when
 * the main repository records no such worktree; git in it is then refused like any unpinned folder.
 */
export function pinScratchWorktree(root: string, worktree: string): boolean {
  const wt = tryReal(worktree);
  const common = commonDirOf(root);
  if (!wt || !common || !inScratch(wt)) return false;
  const admin = adminOf(common, wt);
  if (!admin) return false;
  pins.set(pathKey(wt), { GIT_DIR: admin, GIT_COMMON_DIR: common, GIT_WORK_TREE: wt });
  return true;
}

/**
 * A bare repository in a new scratch folder, for reading history out of a repository an agent could
 * have written (rework, PR #283 review): Orchid's own config, filled by a hardened fetch
 * (daemon-git.ts historyCopy). Git aimed at the folder is pinned to it, and never lazy-fetches a
 * missing object. Remove it with dropScratchRepo.
 */
export function scratchRepo(prefix: string): { dir: string; gitdir: string } {
  const dir = realpathSync.native(scratchDir(prefix));
  const gitdir = path.join(dir, "repo.git");
  pins.set(pathKey(dir), { GIT_DIR: gitdir, GIT_NO_LAZY_FETCH: "1" });
  return { dir, gitdir };
}

/** Let go of a scratch repository and remove it. */
export function dropScratchRepo(dir: string): void {
  pins.delete(pathKey(dir));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Let go of a pinned worktree (it is being removed). */
export function unpinScratchWorktree(worktree: string): void {
  const wt = tryReal(worktree);
  if (wt) pins.delete(pathKey(wt));
}

/** Whether the resolved path `p` is in the scratch root (by its path; nothing is made). */
function inScratch(p: string): boolean {
  const root = tryReal(orchidScratchDir());
  if (!root) return false;
  const rel = path.relative(pathKey(root), pathKey(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * For git aimed at `dir`: the pinned location when `dir` is in a pinned scratch worktree, "refused"
 * when it is anywhere else in the scratch root, undefined outside it.
 */
export function scratchPin(dir: string): NodeJS.ProcessEnv | "refused" | undefined {
  const at = tryReal(dir);
  if (at === undefined) return inScratch(path.resolve(dir)) ? "refused" : undefined;
  if (!inScratch(at)) return undefined;
  for (let d = at; ; d = path.dirname(d)) {
    const pin = pins.get(pathKey(d));
    if (pin) return pin;
    if (path.dirname(d) === d || !inScratch(d)) return "refused";
  }
}
