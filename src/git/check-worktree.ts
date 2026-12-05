import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * A worktree of its own for an agent that only checks work (the blind reviewer, the verifier),
 * detached at the commit it checks. Agents run only inside their own worktree (the shell policy
 * refuses `cd` elsewhere, clones outside it, and the orchestrator's checkouts in the main
 * checkout), so Orchid makes this one when the agent is registered, beside the project:
 * `<project>-checks/<name>`. Made again at the new commit when it exists.
 */
export function checkWorktreePath(root: string, name: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-checks`, name.replace(/[^A-Za-z0-9._-]/g, "-"));
}

export function checkWorktree(root: string, name: string, rev: string): string {
  const dir = checkWorktreePath(root, name);
  const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const sha = git(root, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
  if (existsSync(path.join(dir, ".git"))) {
    git(dir, ["checkout", "-q", "--detach", sha]);
  } else {
    mkdirSync(path.dirname(dir), { recursive: true });
    git(root, ["worktree", "prune"]);
    git(root, ["worktree", "add", "-q", "--detach", dir, sha]);
  }
  return dir;
}
