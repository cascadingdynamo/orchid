import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { pinScratchWorktree, scratchDir, scratchRoot, unpinScratchWorktree } from "../git/scratch.js";
import { localRunRefused } from "../jobs/exec.js";
import { posixShell, shellArgs } from "../shell/posix.js";
import { shellGit, type Shell } from "../update/update.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * The release tree: a detached worktree in Orchid's scratch folder (src/git/scratch.ts, #239) at the commit being released, with the
 * release's version files and changelog written in. release.checks run there and the release PR's
 * commit is made there, so the owner's checkout (which a running Orchid reads its own version
 * from) never holds an unreleased version, whatever happens to the run. A killed run leaves only
 * its scratch folder, named for its process (orchid-release-<pid>-XXXXXX), which the next release of
 * the same repository removes once that process is gone. Git Orchid runs in the tree is pinned to
 * the checkout's repository, so an agent cannot point the tree's `.git` at a git folder whose config
 * runs a program.
 */

const PREFIX = "orchid-release-";
/** A release tree's folder: the pid of the run that made it, then mkdtemp's six characters. */
const SHAPE = /^orchid-release-(\d+)-[A-Za-z0-9]{6}$/;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove a release tree's folder. Its node_modules is a link to the checkout's packages (a
 * junction on Windows): it is unlinked on its own first, so the recursive remove can never reach
 * through it into the checkout. If the link cannot be removed, neither is the folder.
 */
export function removeReleaseTree(parent: string): void {
  const link = path.join(parent, "wt", "node_modules");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return; // Left for the next run's sweep.
  }
  try {
    rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Left for the next run's sweep.
  }
}

/**
 * One spelling of a path for comparing: symlinks resolved, case folded where the file system
 * ignores case. A path that is gone (a pruned worktree record) is resolved through its nearest
 * folder that is there, so a record written through a link still compares equal (#303 review).
 */
function canonical(p: string): string {
  let at = path.resolve(p);
  const rest: string[] = [];
  let out = at;
  for (;;) {
    try {
      out = path.join(realpathSync.native(at), ...rest);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) break; // Nothing of it is there: compared as written.
      rest.unshift(path.basename(at));
      at = up;
    }
  }
  return process.platform === "win32" || process.platform === "darwin" ? out.toLowerCase() : out;
}

/** True when `child` is inside `parent`. */
function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * True when the release tree in `parent` is a worktree of the repository whose git folder is
 * `commonDir`: its wt/.git file points into that folder's worktrees/. A tree with no such file
 * (still being made, or not a worktree) belongs to no one we know, so it is never ours.
 */
function treeOf(parent: string, commonDir: string): boolean {
  let text: string;
  try {
    text = readRegularFile(path.join(parent, "wt", ".git"), PROJECT_FILE_MAX);
  } catch {
    return false;
  }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  if (!gitdir) return false;
  return inside(canonical(path.resolve(parent, "wt", gitdir)), path.join(commonDir, "worktrees"));
}

/** True when `p` is a folder itself, not a link to one: the sweep never follows a link out of the scratch folder. */
function realFolder(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** How old a dead run's folder with no tree in it must be before the sweep takes it: no `git worktree add` runs that long. */
const EMPTY_AFTER_MS = 60 * 60_000;

/**
 * True when a dead run's folder holds no `wt` at all and was last changed over an hour ago: the run
 * was killed before its `git worktree add` made anything, so the folder belongs to no repository
 * and would otherwise stay forever.
 */
function leftEmpty(parent: string): boolean {
  try {
    lstatSync(path.join(parent, "wt"));
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  try {
    return Date.now() - lstatSync(parent).mtimeMs > EMPTY_AFTER_MS;
  } catch {
    return false;
  }
}

/**
 * Remove this repository's release trees whose run is gone, then drop their worktree records. Only
 * folders of the release tree's exact shape are looked at; only a dead pid in the name and a tree
 * that is a worktree of `root`'s repository removes one. Every release on the machine shares the
 * scratch folder: a live run's tree, another repository's (#292: removing one under a `git worktree
 * add` in progress broke it), a folder whose tree is not there yet, a link of the tree's shape,
 * and anything else in the scratch folder are never touched. A dead run's folder with no `wt` in it at
 * all goes once it is over an hour old (leftEmpty), whichever repository's it was.
 */
export function sweepReleaseTrees(shell: Shell, root: string): void {
  // Upkeep: a repository git can't name sweeps nothing (no tree is matched to it), and the release goes on.
  const common = shellGit(shell, ["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  if (common.ok && common.out.trim()) {
    const commonDir = canonical(common.out.trim());
    const scratch = scratchRoot();
    for (const name of readdirSync(scratch)) {
      const pid = Number(SHAPE.exec(name)?.[1] ?? 0);
      const parent = path.join(scratch, name);
      if (!(pid > 0) || alive(pid) || !realFolder(parent)) continue;
      if (treeOf(parent, commonDir) || leftEmpty(parent)) removeReleaseTree(parent);
    }
  }
  shellGit(shell, ["worktree", "prune"], root);
}

/** Run `use` in a release tree at `from`, `write` having put the release in; the tree is removed afterwards whatever happens. */
export function inReleaseTree<T>(o: { shell: Shell; root: string; from: string; write: (dir: string) => string[] }, use: (dir: string, changed: string[]) => T): T {
  sweepReleaseTrees(o.shell, o.root);
  const parent = scratchDir(`${PREFIX}${process.pid}-`);
  const dir = path.join(parent, "wt");
  try {
    const added = shellGit(o.shell, ["worktree", "add", "-q", "--detach", dir, o.from], o.root);
    if (!added.ok) throw new Error(`Could not make the release tree: ${added.why}`);
    pinScratchWorktree(o.root, dir);
    return use(dir, o.write(dir));
  } finally {
    unpinScratchWorktree(dir);
    removeReleaseTree(parent);
    shellGit(o.shell, ["worktree", "prune"], o.root);
  }
}

/**
 * Run release.checks in a release tree. Its packages: the checkout's node_modules, linked in
 * (fast, and enough for tsc and vitest), or, where the checkout has none, the project's
 * worktreeSetup commands run in the tree. Returns why the release stops, or undefined.
 */
export function runChecks(o: { shell: Shell; root: string; dir: string; checks: string[]; setup: string[]; version: string; step: (s: string) => void }): string | undefined {
  if (!o.checks.length) return undefined;
  // Project code: never in the daemon for an agent (src/jobs/exec.ts).
  const refused = localRunRefused();
  if (refused) throw new Error(`${refused} Release checks run in the owner's own release, or preview with orchid release next.`);
  const tail = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout).trim().split(LINE_BREAK).slice(-15).join("\n");
  const packages = path.join(o.root, "node_modules");
  if (existsSync(packages)) {
    if (!existsSync(path.join(o.dir, "node_modules"))) symlinkSync(packages, path.join(o.dir, "node_modules"), "junction");
  } else {
    for (const command of o.setup) {
      const r = o.shell.run(posixShell(), shellArgs(command), o.dir);
      if (r.code !== 0) return `Setup \`${command}\` failed in the release tree, so no release:\n${tail(r)}`;
    }
  }
  for (const command of o.checks) {
    const r = o.shell.run(posixShell(), shellArgs(command), o.dir);
    if (r.code !== 0) return `\`${command}\` failed on the tree with ${o.version} written in, so no release:\n${tail(r)}`;
    o.step(`\`${command}\` passed.`);
  }
  return undefined;
}
