import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localRunRefused } from "../jobs/exec.js";
import { posixShell, shellArgs } from "../shell/posix.js";
import type { Shell } from "../update/update.js";

/**
 * The release tree: a detached worktree in a temp folder at the commit being released, with the
 * release's version files and changelog written in. release.checks run there and the release PR's
 * commit is made there, so the owner's checkout (which a running Orchid reads its own version
 * from) never holds an unreleased version, whatever happens to the run. A killed run leaves only
 * its temp folder, which the next run removes.
 */

const PREFIX = "orchid-release-";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function remove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Left for the next run's sweep.
  }
}

/** Remove the release trees of runs whose process is gone, then drop their worktree records. */
function sweep(shell: Shell, root: string): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = path.join(tmpdir(), name);
    let pid = 0;
    try {
      pid = Number(readFileSync(path.join(dir, "pid"), "utf8"));
    } catch {
      // No pid: a folder from before pids were written, or a run killed right after making it.
    }
    if (!pid || !alive(pid)) remove(dir);
  }
  shell.run("git", ["worktree", "prune"], root);
}

/** Run `use` in a release tree at `from`, `write` having put the release in; the tree is removed afterwards whatever happens. */
export function inReleaseTree<T>(o: { shell: Shell; root: string; from: string; write: (dir: string) => string[] }, use: (dir: string, changed: string[]) => T): T {
  sweep(o.shell, o.root);
  const parent = mkdtempSync(path.join(tmpdir(), PREFIX));
  writeFileSync(path.join(parent, "pid"), String(process.pid));
  const dir = path.join(parent, "wt");
  try {
    const added = o.shell.run("git", ["worktree", "add", "-q", "--detach", dir, o.from], o.root);
    if (added.code !== 0) throw new Error(`Could not make the release tree: ${(added.stderr || added.stdout).trim().split("\n")[0]}`);
    return use(dir, o.write(dir));
  } finally {
    remove(parent);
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
  const tail = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout).trim().split("\n").slice(-15).join("\n");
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
