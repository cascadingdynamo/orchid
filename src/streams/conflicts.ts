import { mergeConflicts } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { GENERATED_OUTPUT } from "../maintenance/health-config.js";
import { ownsPath } from "./next.js";
import { markConflict, recordedHeads } from "./pressure.js";

/**
 * Real conflicts between Orchid's own open PRs (#429, part of #319). Files both PRs change are only
 * a hint: two PRs can change one file without colliding. So the land pass, once at its end, asks
 * git (`merge-tree --write-tree`, through gate-read and its budget) whether each pair that shares a
 * file really conflicts, and marks the later PR with a `conflict` wait. That wait holds new work in
 * its files (pressure.ts); a pair that merges cleanly holds nothing.
 *
 * Cost: git runs only here, in the land pass (every LAND_PASS_MS), never in `orchid next`, canOpen
 * or status, which read the records. A pair that shares no file never runs git. A pair runs it once
 * per pair of heads: the answer is kept in the ledger (`land.pairs`), so a restart does not ask
 * again, and is dropped once either head moves on. A merge git could not make (a lock, a timeout,
 * git older than 2.38) is unknown: never kept, never read as clean or as a conflict, and asked
 * again next pass, while the PR keeps today's hold by files alone.
 */

/** Rebuilt by tooling (dist/, the doc map): a conflict there is regenerated away, never real. */
const GENERATED = [...GENERATED_OUTPUT, "docs/doc-map.json"];
const authored = (file: string) => !ownsPath(GENERATED, file);

/** The ledger setting holding each pair's answer, by the pair's heads sorted. */
const PAIRS = "land.pairs";
type Answer = "clean" | "conflict";

function readPairs(ledger: Ledger): Record<string, Answer> {
  try {
    const v = JSON.parse(ledger.getSetting(PAIRS) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Answer>) : {};
  } catch {
    return {};
  }
}

/**
 * Mark which of Orchid's open PRs really conflict with another, from the records the land pass
 * just wrote. `merge` is the git read (tests count or fail it).
 */
export function checkConflicts(ledger: Ledger, root: string, merge: typeof mergeConflicts = mergeConflicts): void {
  const heads = recordedHeads(ledger);
  const known = readPairs(ledger);
  const kept: Record<string, Answer> = {};
  const conflicting = new Set<string>();
  for (const [i, a] of heads.entries()) {
    for (const b of heads.slice(i + 1)) {
      if (a.head === b.head || !a.files.some((f) => authored(f) && b.files.includes(f))) continue;
      const key = [a.head, b.head].sort().join(" ");
      let answer = known[key];
      if (!answer) {
        const r = merge(root, a.head, b.head);
        if (!r.ok) continue;
        answer = r.out.some(authored) ? "conflict" : "clean";
      }
      kept[key] = answer;
      // The later PR is the one that rebases once the earlier lands: it carries the wait.
      if (answer === "conflict") conflicting.add((a.pr > b.pr ? a : b).stream);
    }
  }
  // Only the pairs of heads open now: a moved head's answers go.
  if (JSON.stringify(kept) !== JSON.stringify(known)) ledger.setSetting(PAIRS, Object.keys(kept).length ? JSON.stringify(kept) : undefined);
  for (const h of heads) markConflict(ledger, h.stream, conflicting.has(h.stream));
}
