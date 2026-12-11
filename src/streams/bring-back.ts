import { existsSync } from "node:fs";
import { bringBack } from "../git/daemon-git.js";
import type { Ledger } from "../ledger/ledger.js";
import { LINE_BREAK } from "../text/lines.js";

/** The ledger setting holding the cause a stream last failed to come back for, so it is said once. */
const failingKey = (stream: string) => `bringback.failing:${stream}`;

/** What bringBackStreams did: the streams it brought back, and a line for each new failure. */
export interface BringBackResult {
  brought: string[];
  /** One plain line per stream that could not come back, once per stream and cause. */
  problems: string[];
}

/**
 * Agents commit in their own clones (src/git/admin.ts); the main repository learns of their work
 * only here: each open stream's branch is fetched from its clone's daemon-owned mirror into
 * `refs/heads/<branch>` of the main repository. Only the branch the ledger gives that stream, from
 * that stream's own place, so an agent cannot move another stream's branch or the base.
 *
 * A stream that can't come back is never passed over in silence (#537): the cause is recorded
 * (event `stream.bring_back_failed`) and handed to `tell`, once per stream and cause, as the
 * snapshot alerts are (src/supervisor/sandboxing.ts snapshotFailed). The cause is marked said only
 * when there is a `tell`, so a caller that can't pass it on (a worker's command) leaves it for one
 * that can. A stream that comes back again clears it, so a later failure is said again.
 */
export function bringBackStreams(ledger: Ledger, root: string, base: string, tell?: (line: string) => void): BringBackResult {
  const out: BringBackResult = { brought: [], problems: [] };
  for (const s of ledger.listStreams()) {
    if (!s.worktree || !s.branch || s.status === "merged" || !existsSync(s.worktree)) continue;
    try {
      if (bringBack(root, s.worktree, s.branch, base)) out.brought.push(s.id);
      if (ledger.getSetting(failingKey(s.id))) ledger.setSetting(failingKey(s.id), undefined);
    } catch (err) {
      const cause = (err as Error).message.split(LINE_BREAK)[0]!.trim().replace(/\.$/, "");
      if (!tell || ledger.getSetting(failingKey(s.id)) === cause) continue;
      ledger.setSetting(failingKey(s.id), cause);
      ledger.logEvent("stream.bring_back_failed", { stream: s.id, branch: s.branch, place: s.worktree, cause }, "orchid");
      const line = `Stream ${s.id}'s commits can't reach the main repository: ${cause}. Its branch ${s.branch} there stays where it was until this is fixed.`;
      out.problems.push(line);
      tell(line);
    }
  }
  return out;
}
