import type { Ledger } from "../ledger/ledger.js";
import { snapshotBeforeRemaking } from "./admin.js";
import { execGit, makePlace } from "./daemon-git.js";
import path from "node:path";

/**
 * A worktree of its own for an agent that only checks work (the blind reviewer, the verifier),
 * detached at the commit it checks. Agents run only inside their own worktree (the shell policy
 * refuses `cd` elsewhere, clones outside it, and the orchestrator's checkouts in the main
 * checkout), so Orchid makes this one when the agent is registered, beside the project:
 * `<project>-checks/<name>`. Made again at the new commit when it exists, as its own clone.
 */
const placeName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.]+/, "-").slice(0, 100);

export function checkWorktreePath(root: string, name: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-checks`, placeName(name));
}

export function checkWorktree(ledger: Ledger, root: string, name: string, rev: string): string {
  const sha = execGit(["--git-dir", path.join(root, ".git"), "rev-parse", "--verify", `${rev}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  // Made afresh each time, as a clone of its own (src/git/daemon-git.ts): Orchid runs no git in a
  // place an agent already had.
  return makePlace(root, "checks", placeName(name), { from: sha, snapshot: snapshotBeforeRemaking(ledger, root) });
}
