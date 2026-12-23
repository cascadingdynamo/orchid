import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { samePlace, tryReal } from "../authority/real-path.js";
import { declaredPackages } from "../checks/dependencies.js";
import { topLevel } from "../git/gate-read.js";
import { oneLine } from "../ledger/answer-how.js";
import { packageKey } from "../ledger/dependency-question.js";
import { runTreeNote, type Ledger, type Run } from "../ledger/ledger.js";
import { commandPreview } from "../ledger/redact.js";
import { readText } from "../text/lines.js";

/**
 * One command that both failed and passed on one commit (#712). The two results alone don't say
 * why: a clean checkout does not show that its packages were installed, so Orchid reports both runs
 * and names a cause only when the failed run's own log does. Whatever the cause, these failures
 * stay out of a task's retries and a bug's count, as before.
 */

/** How Node and Python say an import found nothing, with the name they looked for. */
const NOT_FOUND = /Cannot find (?:package|module) (['"])(.{1,4096}?)\1|No module named (['"]?)([\w.-]+)\3/g;

/** A name an npm package can have. A manifest can declare any text, and the name goes into Orchid's own sentence. */
const PACKAGE_NAME = /^(?:@[\w.~-]+\/)?[\w.~-]+$/;

/** Every name a log says was not found, once each: Python's as `pypi:<name>`, as in a package key. */
const notFound = (log: string): string[] => [...new Set([...stripVTControlCharacters(log).matchAll(NOT_FOUND)].map(([, , node, , python]) => node ?? `pypi:${python}`))];

/** Whether manifests that declare `names` declare it. packageKey reads "a.b" as the package "a-b"; to Python it is a module inside a package. */
const declares = (names: Set<string>, name: string): boolean => (name.startsWith("pypi:") ? !name.includes(".") && names.has(packageKey(name)) : PACKAGE_NAME.test(name) && names.has(name));

/**
 * The declared packages a failed run's log says could not be found. None unless every such name in
 * it is a declared package: a path, a subpath or an undeclared name can be a file the tested code
 * should have provided, which is a real defect.
 * shortcut: Node's and Python's own messages only, and a Python package whose import name is its
 * package name; anything else reads as a cause not known. Add a form when a real project prints it.
 */
export function missingPackages(log: string, declared: () => Set<string>): string[] {
  const missing = notFound(log);
  if (!missing.length) return [];
  const names = declared();
  return missing.every((name) => declares(names, name)) ? missing : [];
}

const missingKey = (runId: number) => `run.missing:${runId}`;

const sameCheckout = (a: string, b: string): boolean => {
  const [x, y] = [topLevel(a), topLevel(b)];
  return x.ok && y.ok && samePlace(x.out, y.out);
};

/** Keep what a failed run's log says could not be found, read while its checkout is still there. */
export function noteMissingDependency(ledger: Ledger, run: Run, log: string): void {
  if (run.clean !== 1 || !run.commit_sha) return;
  let missing = missingPackages(log, () => declaredPackages(run.cwd));
  if (!missing.length) return;
  // One before it in the same checkout that passed had the packages its folder declares, so those were not missing setup; one not finished may have had them too.
  const before = ledger.runsOnCommit(run.commit_sha).filter((r) => r.id < run.id && r.kind === run.kind && r.command === run.command && !r.exit_code);
  for (const cwd of new Set(before.map((r) => r.cwd))) {
    if (!sameCheckout(cwd, run.cwd)) continue;
    const had = declaredPackages(cwd);
    missing = missing.filter((name) => !declares(had, name));
  }
  if (missing.length) ledger.setSetting(missingKey(run.id), JSON.stringify(missing));
}

export interface MixedResults {
  /** Oldest first, all from a clean tree. */
  failed: Run[];
  passed: Run[];
  /** By failed run: the declared package its log says could not be found. */
  missing: Map<number, string>;
}

/** The runs of the same command on the same commit, when some passed and some failed. */
export function mixedResults(ledger: Ledger, run: Pick<Run, "kind" | "command" | "commit_sha">): MixedResults | undefined {
  if (!run.commit_sha) return undefined;
  const runs = ledger.runsOnCommit(run.commit_sha).filter((r) => r.kind === run.kind && r.command === run.command && r.clean === 1 && r.exit_code !== null);
  const passed = runs.filter((r) => r.exit_code === 0);
  const failed = runs.filter((r) => r.exit_code !== 0);
  if (!passed.length || !failed.length) return undefined;
  const missing = new Map<number, string>();
  for (const f of failed) {
    // One a passing run did not find either does not tell the two apart.
    const names = JSON.parse(ledger.getSetting(missingKey(f.id)) ?? "[]") as string[];
    const name = names.find((n) => !passed.some((p) => lacked(p, n)));
    if (name) missing.set(f.id, name.replace(/^pypi:/, ""));
  }
  return { failed, passed, missing };
}

/** Whether a run's log says `name` was not found; yes when the log can't be read, so it proves nothing. */
function lacked(run: Run, name: string): boolean {
  try {
    return notFound(readText(run.log_path!)).includes(name);
  } catch {
    return true;
  }
}

/** The folder in its checkout a run started in, "" at the top; undefined when that checkout is gone. */
function folderOf(run: Run): string | undefined {
  const top = topLevel(run.cwd);
  const [root, at] = [top.ok ? tryReal(top.out) : undefined, tryReal(run.cwd)];
  return root && at ? path.relative(root, at).split(path.sep).join("/") : undefined;
}

/**
 * A failure (one not explained, if any) beside the pass that followed it (or the last one before
 * it), with their folders when those differ, and what the failure's log says was not found.
 * `logs`: with both logs' paths and git's own words, which can name the home folder: not in a post.
 */
export function besidePass(mixed: MixedResults, failed = mixed.failed.find((f) => !mixed.missing.has(f.id)) ?? mixed.failed[0]!, logs = true): string {
  const passed = mixed.passed.find((p) => p.id > failed.id) ?? mixed.passed.at(-1)!;
  const [from, to] = failed.cwd === passed.cwd ? [] : [folderOf(failed), folderOf(passed)];
  const apart = from !== undefined && to !== undefined && from !== to;
  const named = (r: Run, folder = "") =>
    `run #${r.id}${apart ? ` in ${oneLine(folder) || "the top folder"}` : ""}${runTreeNote(logs ? r : { ...r, tree_problem: null })}${logs && r.log_path ? ` (log ${r.log_path})` : ""}`;
  const name = mixed.missing.get(failed.id);
  const found = name ? `; the failed run's log says the declared package ${commandPreview(name, 200)} could not be found` : "";
  return `${named(failed, from)} failed and ${named(passed, to)} passed on the same commit${found}`;
}

/** Why the results differ, as far as the logs say: "setup" only when that accounts for every failure. */
export function mixedCause(mixed: MixedResults): "setup" | "unknown" {
  return mixed.failed.every((f) => mixed.missing.has(f.id)) ? "setup" : "unknown";
}

/** What `orchid run` says about mixed results. */
export function describeMixed(mixed: MixedResults): string {
  if (mixedCause(mixed) === "setup")
    return `${besidePass(mixed)}. That points to missing setup: install or build the project's packages before running this in a fresh checkout, and check with --repeat 5 that nothing else fails.`;
  return `${besidePass(mixed)}. That alone does not say why: the test may be intermittent, or its setup or surroundings may have changed between the runs. Compare the two logs, then run it again with --repeat 5 and nothing else changed.`;
}

/** How `orchid run --repeat` sums up: `codes` are its exit codes, `ids` its runs. */
export function describeRepeat(ledger: Ledger, codes: number[], ids: number[]): string {
  const failed = codes.filter((c) => c !== 0).length;
  const tally = `${codes.length - failed} of ${codes.length} passed`;
  const runs = ids.map((id) => ledger.getRun(id)!);
  const all = runs.length && runs.every((r) => r.clean === 1) ? mixedResults(ledger, runs[0]!) : undefined;
  const near = all && { ...all, failed: besideRepeat(all.failed, runs), passed: besideRepeat(all.passed, runs) };
  const mixed = near?.failed.length && near.passed.length ? near : undefined;
  if (mixed && mixedCause(mixed) === "setup") return `${tally}: ${describeMixed(mixed)}`;
  if (failed && failed < codes.length) return `${tally}: flaky, or something outside the code changed between the runs.`;
  if (mixed) return `${tally}, but ${besidePass(mixed)}. Compare the two logs.`;
  return `${tally}${failed ? ": fails every time, a real failure" : ""}.`;
}

/**
 * The repeat's own `runs` among `from`; where none of them went that way, the ones from outside it.
 * Not one from another folder, which can be another package's test. One whose checkout is gone stays: Orchid can't tell.
 */
function besideRepeat(from: Run[], runs: Run[]): Run[] {
  const own = from.filter((r) => runs.some((o) => o.id === r.id));
  if (own.length) return own;
  const here = folderOf(runs[0]!);
  return from.filter((r) => r.cwd === runs[0]!.cwd || [undefined, here].includes(folderOf(r)));
}
