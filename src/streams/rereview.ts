import { builtinModules } from "node:module";
import { blobAt, changedFiles, isAncestor, linesWith, mergeBase, parentsOf, treeFiles } from "../git/gate-read.js";
import type { OrchidConfig } from "../config.js";
import type { DocArea } from "../docs/docs-config.js";
import type { Ledger } from "../ledger/ledger.js";
import { effectiveMode, taskModes } from "../ledger/modes.js";
import { importSpecifiers, reExportSpecifiers, resolveImport } from "../maintenance/imports.js";
import type { BlindReview } from "./blind-review.js";
import { baseOf, streamTasks } from "./merge.js";
import { ownsPath } from "./next.js";

/**
 * Scoped re-reviews (#339 P6). Class: review effort spent again on unchanged work, against the
 * danger of reused review evidence going stale. A new head of a PR held for its pre-merge review
 * (pre-merge.ts) gets a fresh full review, except in the one case where the earlier review is
 * simply and certainly still valid: the new head is one merge of the base on top of the head a
 * full review passed, and the merge changes nothing the PR's code is or relies on. Then that
 * review covers the new head, recorded as reused with why, and it is not a new round.
 *
 * The owner's rule (2026-12-09): earlier review evidence counts only where the implementation, the
 * assumptions it relied on and the behaviour are all unchanged, judged by semantic impact; high-risk
 * changes keep complete independent review; anywhere validity is complicated or uncertain, a full
 * review runs. So every condition below must hold, and anything Orchid can't establish (a failed
 * git read, a file it can't read imports from, an import it can't place) means a full review:
 *
 * (e) the last review passed on the new head's first parent, and was a full review (a reuse is
 *     never reused: no chain to follow);
 * (d) no task in the stream is high-risk or strict, and the base's changes touch no before-merge area;
 * (a) the head is a merge whose second parent is on the forge's base, and its tree is exactly the
 *     clean merge: with (b), no file changed on both sides, so nothing could conflict, and every
 *     file is the branch's or the base's version (no resolution, no edit hidden in the merge);
 * (b) the files the base changed are not the PR's files;
 * (c) none of the base's changed files uses a PR file, and no PR file uses one of them: imports
 *     read from both heads' trees, followed through re-exports, with Orchid's one import reader
 *     (src/maintenance/imports.ts). Only JS and TS modules are read: any other file on either
 *     side, an import by a computed name, or a package import that is not a Node built-in or a
 *     dependency in package.json, can't be judged, so a full review runs.
 *
 * Required checks on the final commit, and the post-merge review of every stream, are unchanged.
 */

/** Whether the earlier review covers the new head, and why: logged either way, for the audit. */
export type ReuseDecision = { reuse: true; merge: string; files: string[]; why: string } | { reuse: false; why: string };

/** The files whose imports Orchid reads: JS and TS modules. */
const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MODULE_GLOBS = ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mts", "*.cts", "*.mjs", "*.cjs"];
/** The words every import, re-export and require holds: only those lines are read. */
const IMPORT_WORDS = ["import", "export", "require", "from"];
/** An import or require whose argument is not one quoted name: what it loads is computed. */
const COMPUTED = /\b(?:import|require)\s*\(\s*(?!["'][^"'\n]*["']\s*\))/;

const short = (sha: string) => sha.slice(0, 7);
const list = (files: string[]) => files.slice(0, 5).join(", ") + (files.length > 5 ? `, and ${files.length - 5} more` : "");

/** Is any task of the stream high-risk or strict: complete, independent review of every head. */
function strictWork(ledger: Ledger, config: OrchidConfig, stream: string): string[] {
  return streamTasks(ledger, stream)
    .filter((t) => t.risk === "high" || effectiveMode(ledger, config, undefined, t) === "strict" || Object.values(taskModes(ledger, t.id).gates).includes("strict"))
    .map((t) => t.id);
}

/** One commit's tree, for reading imports: its files, and the import lines of its modules. */
interface Tree {
  files: Set<string>;
  lines: Map<string, string[]>;
}

function treeAt(root: string, sha: string): Tree | { unsure: string } {
  const files = treeFiles(root, sha, ".");
  if (!files.ok) return { unsure: files.why };
  const lines = linesWith(root, sha, MODULE_GLOBS, IMPORT_WORDS);
  if (!lines.ok) return { unsure: lines.why };
  return { files: new Set(files.out), lines: lines.out };
}

/** The packages a bare import may name: a Node built-in, or a dependency in package.json. Undefined when that can't be told. */
function packagesAt(root: string, sha: string): Set<string> | { unsure: string } {
  const entry = blobAt(root, sha, "package.json");
  if (!entry.ok) return { unsure: entry.why };
  const known = new Set(builtinModules);
  if (entry.out.kind === "absent") return known;
  if (entry.out.kind === "other") return { unsure: `package.json is ${entry.out.what}` };
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(entry.out.text) as Record<string, unknown>;
  } catch {
    return { unsure: "package.json does not parse" };
  }
  // A workspace's packages are local code under a package's name.
  if (pkg.workspaces !== undefined) return { unsure: "package.json has workspaces, whose packages are local code" };
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg[field];
    if (deps && typeof deps === "object") for (const name of Object.keys(deps)) known.add(name);
  }
  return known;
}

/** The package a bare specifier names: `@scope/name` or `name`. */
const packageOf = (spec: string) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!);

/**
 * What `file` uses in `t`: the files its imports name, followed through the re-exports of each,
 * or why that can't be told (an import by a computed name, or a bare one that is no known package).
 */
function uses(t: Tree, file: string, packages: Set<string>): Set<string> | { unsure: string } {
  const out = new Set<string>();
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length) {
    const f = queue.shift()!;
    const text = (t.lines.get(f) ?? []).join("\n");
    if (COMPUTED.test(text)) return { unsure: `${f} imports a module by a computed name` };
    // The file's own imports; past it, only what a module hands on as its own (a re-export).
    const specs = f === file ? importSpecifiers(text) : reExportSpecifiers(text);
    for (const spec of specs) {
      if (!spec.startsWith(".")) {
        if (spec.startsWith("node:") || packages.has(spec) || packages.has(packageOf(spec))) continue;
        return { unsure: `${f} imports ${spec}, which is no Node built-in or dependency in package.json` };
      }
      const target = resolveImport(f, spec, (x) => t.files.has(x));
      if (!target) continue;
      out.add(target);
      if (!seen.has(target)) (seen.add(target), queue.push(target));
    }
  }
  return out;
}

/**
 * Condition (c): why the base's changed files `main` and the PR's files `pr` touch each other's
 * code in either head's tree, or undefined when they don't.
 */
export function sharedCode(root: string, heads: string[], pr: string[], main: string[]): string | undefined {
  const other = [...pr, ...main].find((f) => !MODULE.test(f));
  if (other) return `${other} is not a JS or TS module, so Orchid can't tell what relies on it`;
  const prSet = new Set(pr);
  const mainSet = new Set(main);
  for (const sha of heads) {
    const t = treeAt(root, sha);
    if ("unsure" in t) return `Orchid can't read the imports at ${short(sha)}: ${t.unsure}`;
    const packages = packagesAt(root, sha);
    if ("unsure" in packages) return `Orchid can't tell which imports are packages at ${short(sha)}: ${packages.unsure}`;
    for (const [from, to, side] of [[pr, mainSet, "the PR's"], [main, prSet, "the base's"]] as const) {
      for (const f of from) {
        const used = uses(t, f, packages);
        if (!(used instanceof Set)) return `${used.unsure} (at ${short(sha)})`;
        const hit = [...used].find((u) => to.has(u));
        if (hit) return `${side} ${f} uses ${hit}, which ${side === "the PR's" ? "the base" : "the PR"} changed (at ${short(sha)})`;
      }
    }
  }
  return undefined;
}

/**
 * Whether the passed pre-merge review `prior` still covers the PR's new head `pr.headSha`, by the
 * conditions above, or undefined when there is no passed review of an earlier head to reuse.
 * `map` is the doc map at the forge's base (pre-merge.ts mapAt).
 */
export function reviewReuse(ledger: Ledger, root: string, config: OrchidConfig, stream: string, prior: BlindReview | undefined, pr: { headSha: string; baseSha: string }, map: { areas: DocArea[]; problem?: string }): ReuseDecision | undefined {
  if (prior?.when !== "before-merge" || prior.status !== "done" || prior.verdict !== "clean" || !prior.head || prior.head === pr.headSha) return undefined;
  const reviewed = prior.head;
  const head = pr.headSha;
  const base = baseOf(config);
  const no = (why: string): ReuseDecision => ({ reuse: false, why });
  const unsure = (why: string) => no(`Orchid can't tell whether the review of ${short(reviewed)} still holds: ${why}`);
  // (e) A reused review is never the evidence for another.
  if (prior.reused) return no(`the review of ${short(reviewed)} was itself reused from ${short(prior.reused.from)}, and a reuse is never reused`);
  // (d) High-risk work keeps complete, independent review of every head.
  const strict = strictWork(ledger, config, stream);
  if (strict.length) return no(`it has high-risk or strict work (${strict.join(", ")}), which keeps a full review of every head`);
  // (e) The new head is one merge on top of the reviewed head.
  const parents = parentsOf(root, head);
  if (!parents.ok) return unsure(parents.why);
  if (parents.out.length !== 2 || parents.out[0] !== reviewed) return no(`${short(head)} is not one merge on top of the reviewed ${short(reviewed)}`);
  const merged = parents.out[1]!;
  const onBase = isAncestor(root, merged, pr.baseSha);
  if (!onBase.ok) return unsure(onBase.why);
  if (!onBase.out) return no(`the commit ${short(head)} merges, ${short(merged)}, is not on ${base}`);
  const from = mergeBase(root, [merged], reviewed);
  if (!from.ok) return unsure(from.why);
  if (!from.out) return no(`${short(merged)} shares no history with ${short(reviewed)}`);
  const prRead = changedFiles(root, from.out, reviewed);
  if (!prRead.ok) return unsure(prRead.why);
  const mainRead = changedFiles(root, from.out, merged);
  if (!mainRead.ok) return unsure(mainRead.why);
  const reviewedRead = changedFiles(root, reviewed, head);
  if (!reviewedRead.ok) return unsure(reviewedRead.why);
  const mergedRead = changedFiles(root, merged, head);
  if (!mergedRead.ok) return unsure(mergedRead.why);
  const [prFiles, mainFiles, fromReviewed, fromMerged] = [prRead.out, mainRead.out, reviewedRead.out, mergedRead.out];
  // (b) The base changed none of the PR's files.
  const prSet = new Set(prFiles);
  const both = mainFiles.filter((f) => prSet.has(f));
  if (both.length) return no(`${base} changed files the PR changes too (${list(both)})`);
  // (a) With (b), nothing could conflict; the merge is the clean merge only when each file is one side's.
  const mainSet = new Set(mainFiles);
  const extra = [...fromReviewed.filter((f) => !mainSet.has(f)), ...fromMerged.filter((f) => !prSet.has(f))];
  if (extra.length) return no(`the merge is not a clean merge: it changes ${list([...new Set(extra)])} beyond what either side has`);
  // (d) The base's changes touch no before-merge area.
  if (map.problem) return unsure(map.problem);
  const critical = map.areas.filter((a) => a.review === "before-merge" && mainFiles.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name);
  if (critical.length) return no(`${base}'s changes touch before-merge areas (${critical.join(", ")})`);
  // (c) Neither side's changed code uses the other's.
  const shared = sharedCode(root, [reviewed, head], prFiles, mainFiles);
  if (shared) return no(shared);
  return {
    reuse: true,
    merge: merged,
    files: mainFiles,
    why: `${short(head)} only merges ${short(merged)} from ${base} into the reviewed ${short(reviewed)}: no file changed on both sides, nothing else changed in the merge, no before-merge area, and none of the ${mainFiles.length} file(s) it brings uses or is used by the PR's files`,
  };
}
