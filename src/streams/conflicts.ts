import { emptyTree, mergeConflicts, mergeDrivers, type GateRead } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { authored, markConflict, passesDone, recordedHeads } from "./pressure.js";

/**
 * Real conflicts between Orchid's own open PRs (#429, part of #319). Files both PRs change are only
 * a hint: two PRs can change one file without colliding. So the land pass, once at its end, asks
 * git (`merge-tree --write-tree`, through gate-read and its budget) whether each pair that shares an
 * authored file (pressure.ts's `authored`: not dist/, node_modules/ or minified) really conflicts,
 * and gives the later PR a `conflict` wait naming the paths. That wait holds new work in those
 * paths only (blockedBy); a pair that merges cleanly holds nothing.
 *
 * Cost: git runs only here, in the land pass (every LAND_PASS_MS), never in `orchid next`, canOpen
 * or status, which read the records. A pair that shares no authored file never runs git. A pair
 * runs it once per pair of heads: the answer is kept in the ledger (`land.pairs`), so a restart
 * does not ask again, and is dropped once either head moves on. A merge git could not make (a lock,
 * a timeout, a git too old for the options) is unknown: never read as clean or as a conflict, the
 * pair keeps the hold by files alone, and git is asked again after 2, 4, 8, then every 12 passes.
 *
 * A merge runs the merge drivers git config names (`merge.<driver>.driver`). While any is
 * configured, no pair is merged at all: every pair is unknown, and the event log says why once.
 */

/** The ledger setting with each pair's answer, by the pair's heads sorted, and why merges are off. */
const PAIRS = "land.pairs";
/** Clean, conflicting in these paths, or unknown: failed `fails` times in a row, next asked at pass `retry`. */
type Answer = { clean: true } | { conflict: string[] } | { fails: number; retry: number };
interface Pairs {
  pairs: Record<string, Answer>;
  /** Why every merge is off (merge drivers configured, or unreadable), as last logged. */
  drivers?: string;
}

/** Passes to wait before asking again after `fails` failures in a row: 2, 4, 8, then 12. */
export const retryAfter = (fails: number) => Math.min(2 ** fails, 12);

function readPairs(ledger: Ledger): Pairs {
  // A ledger that can't be read is the caller's failure, never "no answers".
  const text = ledger.getSetting(PAIRS);
  try {
    const v = JSON.parse(text ?? "{}") as Partial<Pairs>;
    // An answer not in this shape is asked again, never read.
    const pairs = Object.entries(v.pairs && typeof v.pairs === "object" && !Array.isArray(v.pairs) ? v.pairs : {}).filter(([, x]) => x !== null && typeof x === "object" && ("clean" in x || ("conflict" in x && Array.isArray(x.conflict)) || ("fails" in x && typeof x.retry === "number")));
    return { pairs: Object.fromEntries(pairs), drivers: typeof v.drivers === "string" ? v.drivers : undefined };
  } catch {
    return { pairs: {} };
  }
}

/**
 * Mark which of Orchid's open PRs really conflict with another, from the records the land pass
 * just wrote. `git` is the reads (tests count or fail them).
 */
export function checkConflicts(ledger: Ledger, root: string, git: { merge: typeof mergeConflicts; drivers: typeof mergeDrivers; tree: typeof emptyTree } = { merge: mergeConflicts, drivers: mergeDrivers, tree: emptyTree }): void {
  const heads = recordedHeads(ledger);
  const old = readPairs(ledger);
  const pass = passesDone(ledger);
  const kept: Record<string, Answer> = {};
  const conflicts = new Map<string, Set<string>>();
  // Asked once a pass, and only when a pair needs git.
  let drivers: string | undefined;
  const mergesOff = () => {
    if (drivers === undefined) {
      const d = git.drivers(root);
      drivers = !d.ok ? `git can't list the merge drivers its config names (${d.why})` : d.out.length ? `git config names merge drivers (${d.out.join(", ")}), which a merge would run` : "";
    }
    return drivers !== "";
  };
  // The empty tree in this repository's object format, read once a pass when a pair needs git.
  let tree: GateRead<string> | undefined;
  for (const [i, a] of heads.entries()) {
    for (const b of heads.slice(i + 1)) {
      if (a.head === b.head || !a.files.some((f) => authored(f) && b.files.includes(f))) continue;
      const key = [a.head, b.head].sort().join(" ");
      let answer: Answer | undefined = old.pairs[key];
      if (answer && "fails" in answer && pass >= answer.retry) answer = mergesOff() ? answer : undefined;
      if (!answer) {
        if (mergesOff()) continue;
        tree ??= git.tree(root);
        const r = tree.ok ? git.merge(root, a.head, b.head, tree.out) : tree;
        const was = old.pairs[key];
        const fails = (was && "fails" in was ? was.fails : 0) + 1;
        if (!r.ok) answer = { fails, retry: pass + retryAfter(fails) };
        else {
          const paths = r.out.filter(authored);
          answer = paths.length ? { conflict: paths } : { clean: true };
        }
      }
      kept[key] = answer;
      // The later PR is the one that rebases once the earlier lands: it carries the wait.
      if ("conflict" in answer) {
        const later = (a.pr > b.pr ? a : b).stream;
        for (const p of answer.conflict) conflicts.set(later, (conflicts.get(later) ?? new Set()).add(p));
      }
    }
  }
  // Merges off: logged once, when that starts or the reason changes.
  const off = drivers ? drivers : undefined;
  if (off && off !== old.drivers) ledger.logEvent("stream.conflicts_unchecked", { why: `${off}, so Orchid doesn't merge its PRs to find real conflicts; the files they share decide instead` }, "supervisor");
  // Only the pairs of heads open now: a moved head's answers go.
  const next: Pairs = { pairs: kept, ...(off ? { drivers: off } : drivers === "" ? {} : old.drivers ? { drivers: old.drivers } : {}) };
  const text = Object.keys(next.pairs).length || next.drivers ? JSON.stringify(next) : undefined;
  if (text !== ledger.getSetting(PAIRS)) ledger.setSetting(PAIRS, text);
  for (const h of heads) markConflict(ledger, h.stream, conflicts.has(h.stream) ? [...conflicts.get(h.stream)!].sort() : undefined);
}
