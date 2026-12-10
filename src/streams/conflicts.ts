import type { OrchidConfig } from "../config.js";
import { emptyTree, mergeConflicts, mergeDrivers, mergeInputs, type GateRead, type MergeConfig, type MergeInputs } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { authored, generatedPaths, markConflict, passesDone, recordedHeads } from "./pressure.js";

/**
 * Real conflicts between Orchid's own open PRs (#429, part of #319). Files both PRs change are only
 * a hint: two PRs can change one file without colliding. So the land pass, once at its end, asks
 * git (`merge-tree --write-tree`, through gate-read and its budget) whether each pair that shares an
 * authored file (pressure.ts's `authored`: not dist/, node_modules/, minified or in the owner's
 * `generated` paths, #475) really conflicts,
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
 * A merge runs the merge driver an attribute picks for a path it merges (`merge.<driver>.driver`).
 * A pair is not merged while one would run (#473): the attributes and config the merge itself reads
 * pick it for a path the merge could merge by content, under any name merge-ort may use (renames,
 * folder renames; gate-read's mergeInputs), or that can't be told. Such a pair is unknown, and the
 * event log says why once. A driver defined in config, the owner's global one too, that no
 * attribute picks for those paths stops nothing.
 *
 * Bug class (#473, #475, #486 review): detection inputs that differ from what the real merge uses.
 * The check reads the merge's own sources: the same attributes (`--attr-source` the empty tree,
 * through check-attr) on every path merge-ort may merge, each head's own attributes where they keep
 * a file both PRs change from a text merge (binary, `-merge`: a conflict, never clean), and the same
 * generated paths (generatedPaths, matched as `orchid stream regenerate` matches them). A git answer
 * is kept raw, and generated paths are left out where it is read, so a change to `generated`
 * applies to answers already kept.
 */

/** The ledger setting with each pair's answer, by the pair's heads sorted, and why merges are off. */
const PAIRS = "land.pairs";
/** Clean, conflicting in these paths (as git named them, generated ones too), or unknown: failed `fails` times in a row, next asked at pass `retry`. */
type Answer = { clean: true } | { conflict: string[] } | { fails: number; retry: number };
interface Pairs {
  pairs: Record<string, Answer>;
  /** Why some pairs are not merged (a merge driver would run, or that can't be told), as last logged. */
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
 * just wrote. `config` gives the owner's generated paths. `git` is the reads (tests count or fail them).
 */
export function checkConflicts(
  ledger: Ledger,
  root: string,
  config: Pick<OrchidConfig, "generated">,
  git: { merge: typeof mergeConflicts; drivers: typeof mergeDrivers; inputs: typeof mergeInputs; tree: typeof emptyTree } = { merge: mergeConflicts, drivers: mergeDrivers, inputs: mergeInputs, tree: emptyTree },
): void {
  const generated = generatedPaths(config);
  const heads = recordedHeads(ledger);
  const old = readPairs(ledger);
  const pass = passesDone(ledger);
  const kept: Record<string, Answer> = {};
  const conflicts = new Map<string, Set<string>>();
  // The drivers config defines: read once a pass, and only when a pair needs git.
  let drivers: GateRead<MergeConfig> | undefined;
  // Why pairs were not merged this pass; undefined while no pair asked.
  let unchecked: Set<string> | undefined;
  // The empty tree in this repository's object format, read once a pass when a pair needs git.
  let tree: GateRead<string> | undefined;
  /**
   * What merging `a` and `b` reads besides the trees, or why it must not run: a merge driver would,
   * or that can't be told. A read that fails with no driver configured is a failed merge (unknown).
   */
  const inputsOf = (a: string, b: string, empty: string): { off: string } | GateRead<MergeInputs> => {
    drivers ??= git.drivers(root);
    if (!drivers.ok) return { off: `git can't list the merge drivers its config names (${drivers.why})` };
    const r = git.inputs(root, a, b, empty, drivers.out);
    if (!r.ok) return drivers.out.drivers.length ? { off: `git can't tell which merge drivers a merge of two of its PRs would run (${r.why})` } : r;
    return r.out.picked.length ? { off: `an attribute picks merge drivers git config names (${r.out.picked.map((d) => `merge.${d}.driver`).join(", ")}) for files two of its PRs change, and a merge would run them` } : r;
  };
  for (const [i, a] of heads.entries()) {
    for (const b of heads.slice(i + 1)) {
      if (a.head === b.head || !a.files.some((f) => authored(f, generated) && b.files.includes(f))) continue;
      const key = [a.head, b.head].sort().join(" ");
      const was = old.pairs[key];
      let answer: Answer | undefined = was && "fails" in was && pass >= was.retry ? undefined : was;
      if (!answer) {
        tree ??= git.tree(root);
        // A pair asked: a reason kept from an earlier pass is replaced by this pass's.
        unchecked ??= new Set();
        const inputs = tree.ok ? inputsOf(a.head, b.head, tree.out) : tree;
        if ("off" in inputs) {
          unchecked.add(inputs.off);
          // Not merged: an earlier failure stays as it was, and nothing new is kept.
          if (was) kept[key] = was;
          continue;
        }
        const merged = inputs.ok && tree.ok ? git.merge(root, a.head, b.head, tree.out) : undefined;
        const fails = (was && "fails" in was ? was.fails : 0) + 1;
        answer = { fails, retry: pass + retryAfter(fails) };
        if (merged?.ok && inputs.ok) {
          // Kept as git named them: generated paths are left out where the answer is read. A path a
          // head's own attributes keep from a text merge conflicts however merge-tree answered.
          const paths = [...new Set([...merged.out, ...inputs.out.unmergeable])].sort();
          answer = paths.length ? { conflict: paths } : { clean: true };
        }
      }
      kept[key] = answer;
      // The later PR is the one that rebases once the earlier lands: it carries the wait.
      const real = "conflict" in answer ? answer.conflict.filter((p) => authored(p, generated)) : [];
      if (real.length) {
        const later = (a.pr > b.pr ? a : b).stream;
        for (const p of real) conflicts.set(later, (conflicts.get(later) ?? new Set()).add(p));
      }
    }
  }
  // Pairs not merged: logged once, when that starts or the reason changes.
  const off = unchecked?.size ? [...unchecked].sort().join("; ") : undefined;
  if (off && off !== old.drivers) ledger.logEvent("stream.conflicts_unchecked", { why: `${off}, so Orchid doesn't merge those PRs to find real conflicts; the files they share decide instead` }, "supervisor");
  // Only the pairs of heads open now: a moved head's answers go. The reason stays while no pair asked.
  const reason = off ?? (unchecked ? undefined : old.drivers);
  const next: Pairs = { pairs: kept, ...(reason ? { drivers: reason } : {}) };
  const text = Object.keys(next.pairs).length || next.drivers ? JSON.stringify(next) : undefined;
  if (text !== ledger.getSetting(PAIRS)) ledger.setSetting(PAIRS, text);
  for (const h of heads) markConflict(ledger, h.stream, conflicts.has(h.stream) ? [...conflicts.get(h.stream)!].sort() : undefined);
}
