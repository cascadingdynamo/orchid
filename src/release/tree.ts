import { existsSync, lstatSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pinScratchWorktree, scratchDir, scratchRoot, unpinScratchWorktree } from "../git/scratch.js";
import { localRunRefused } from "../jobs/exec.js";
import { posixShell, shellArgs } from "../shell/posix.js";
import type { Shell } from "../update/update.js";
import { GIT_OUTPUT, LINE_BREAK } from "../text/lines.js";

/**
 * The release tree: a detached worktree in Orchid's scratch folder (src/git/scratch.ts, #239) at the commit being released, with the
 * release's version files and changelog written in. release.checks run there and the release PR's
 * commit is made there, so the owner's checkout (which a running Orchid reads its own version
 * from) never holds an unreleased version, whatever happens to the run. A killed run leaves only
 * its scratch folder, named for its process (orchid-release-<pid>-XXXXXX), which the next run removes
 * once that process is gone. Git Orchid runs in the tree is pinned to the checkout's repository, so
 * an agent cannot point the tree's `.git` at a git folder whose config runs a program.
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
 * Remove the release trees of runs whose process is gone, then drop their worktree records. Only
 * folders of the release tree's exact shape are looked at, and only a dead pid in the name removes
 * one: a live run's tree, or anything else in the temp folder, is never touched.
 */
export function sweepReleaseTrees(shell: Shell, root: string): void {
  const scratch = scratchRoot();
  for (const name of readdirSync(scratch)) {
    const pid = Number(SHAPE.exec(name)?.[1] ?? 0);
    if (pid > 0 && !alive(pid)) removeReleaseTree(path.join(scratch, name));
  }
  shell.run("git", ["worktree", "prune"], root);
}

/** Run `use` in a release tree at `from`, `write` having put the release in; the tree is removed afterwards whatever happens. */
export function inReleaseTree<T>(o: { shell: Shell; root: string; from: string; write: (dir: string) => string[] }, use: (dir: string, changed: string[]) => T): T {
  sweepReleaseTrees(o.shell, o.root);
  const parent = scratchDir(`${PREFIX}${process.pid}-`);
  const dir = path.join(parent, "wt");
  try {
    const added = o.shell.run("git", ["worktree", "add", "-q", "--detach", dir, o.from], o.root);
    if (added.code !== 0) throw new Error(`Could not make the release tree: ${(added.stderr || added.stdout).trim().split(GIT_OUTPUT)[0]}`);
    pinScratchWorktree(o.root, dir);
    return use(dir, o.write(dir));
  } finally {
    unpinScratchWorktree(dir);
    removeReleaseTree(parent);
    o.shell.run("git", ["worktree", "prune"], o.root);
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
