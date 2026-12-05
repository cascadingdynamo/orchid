import { existsSync } from "node:fs";
import { bringBack } from "../git/daemon-git.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * Agents commit in their own clones (src/git/admin.ts); the main repository learns of their work
 * only here: each open stream's branch is fetched from its clone's daemon-owned mirror into
 * `refs/heads/<branch>` of the main repository. Only the branch the ledger gives that stream, from
 * that stream's own place, so an agent cannot move another stream's branch or the base.
 */
export function bringBackStreams(ledger: Ledger, root: string, base: string): string[] {
  const out: string[] = [];
  for (const s of ledger.listStreams()) {
    if (!s.worktree || !s.branch || s.status === "merged" || !existsSync(s.worktree)) continue;
    try {
      if (bringBack(root, s.worktree, s.branch, base)) out.push(s.id);
    } catch {
      // A clone Orchid will not read (src/git/daemon-git.ts says why when git runs there).
    }
  }
  return out;
}
