import { stripVTControlCharacters } from "node:util";
import { samePlace } from "../authority/real-path.js";
import { declaredPackages } from "../checks/dependencies.js";
import { topLevel } from "../git/gate-read.js";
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
const NOT_FOUND = /Cannot find (?:package|module) (['"])(.{1,4096}?)\1|No module named (['"]?)([\w.]+)\3/g;

/** A name an npm package can have. A manifest can declare any text, and the name goes into Orchid's own sentence. */
const PACKAGE_NAME = /^(?:@[\w.~-]+\/)?[\w.~-]+$/;

/**
 * The line in a failed run's log that says a declared package was not installed. Only when every
 * such line names a declared package: a path, a subpath or an undeclared name can be a file the
 * tested code should have provided, which is a real defect.
 * shortcut: Node's and Python's own messages only, and a Python package whose import name is its
 * package name; anything else reads as a cause not known. Add a form when a real project prints it.
 */
export function missingDependency(log: string, declared: () => Set<string>): string | undefined {
  const lines = [...stripVTControlCharacters(log).matchAll(NOT_FOUND)];
  if (!lines.length) return undefined;
  const names = declared();
  // packageKey reads "a.b" as the package "a-b"; to Python it is a module inside a package.
  return lines.every(([, , node, , python]) => (node ? PACKAGE_NAME.test(node) && names.has(node) : !python!.includes(".") && names.has(packageKey(`pypi:${python}`)))) ? lines[0]![0] : undefined;
}

const missingKey = (runId: number) => `run.missing:${runId}`;

const sameCheckout = (a: string, b: string): boolean => {
  const [x, y] = [topLevel(a), topLevel(b)];
  return x.ok && y.ok && samePlace(x.out, y.out);
};

/** Keep what a failed run's log says was not installed, read while its checkout is still there. */
export function noteMissingDependency(ledger: Ledger, run: Run, log: string): void {
  if (run.clean !== 1 || !run.commit_sha) return;
  const missing = missingDependency(log, () => declaredPackages(run.cwd));
  if (!missing) return;
  // One before it in the same checkout that passed had the package, so this is not a checkout never set up; one not finished may have too.
  const had = ledger.runsOnCommit(run.commit_sha).some((r) => r.id < run.id && r.kind === run.kind && r.command === run.command && !r.exit_code && sameCheckout(r.cwd, run.cwd));
  if (!had) ledger.setSetting(missingKey(run.id), missing);
}

export interface MixedResults {
  /** Oldest first, all from a clean tree. */
  failed: Run[];
  passed: Run[];
  /** By failed run: the line that says which declared package was not installed. */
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
    const line = ledger.getSetting(missingKey(f.id));
    // A line the passing run prints too does not tell the two apart.
    if (line && !passed.some((p) => printed(p, line))) missing.set(f.id, line);
  }
  return { failed, passed, missing };
}

/** Whether a run's log holds `line`; yes when the log can't be read, so it proves nothing. */
function printed(run: Run, line: string): boolean {
  try {
    return stripVTControlCharacters(readText(run.log_path!)).includes(line);
  } catch {
    return true;
  }
}

const named = (r: Run) => `run #${r.id}${runTreeNote(r)}${r.log_path ? ` (log ${r.log_path})` : ""}`;

/** A failure (one not explained, if any) beside the pass that followed it (or the last one before it), with both logs and what the failure says was missing. */
export function besidePass(mixed: MixedResults, failed = mixed.failed.find((f) => !mixed.missing.has(f.id)) ?? mixed.failed[0]!): string {
  const passed = mixed.passed.find((p) => p.id > failed.id) ?? mixed.passed.at(-1)!;
  const line = mixed.missing.get(failed.id);
  const found = line ? `. Run #${failed.id} could not find a declared dependency: \`${commandPreview(line, 200)}\`` : "";
  return `${named(failed)} failed and ${named(passed)} passed on the same commit${found}`;
}

/** Why the results differ, as far as the logs say: "setup" only when that accounts for every failure. */
export function mixedCause(mixed: MixedResults): "setup" | "unknown" {
  return mixed.failed.every((f) => mixed.missing.has(f.id)) ? "setup" : "unknown";
}

/** What `orchid run` says about mixed results. */
export function describeMixed(mixed: MixedResults): string {
  if (mixedCause(mixed) === "setup")
    return `${besidePass(mixed)}. That points to missing setup; the two results do not show an intermittent test. Install the project's dependencies in a fresh checkout before running this there. If the failed log shows other failures too, check them with --repeat 5.`;
  return `${besidePass(mixed)}. That alone does not say why: the test may be intermittent, or its setup or surroundings may have changed between the runs. Compare the two logs, then run it again with --repeat 5 and nothing else changed.`;
}

/** How `orchid run --repeat` sums up: `codes` are its exit codes, `ids` its runs. */
export function describeRepeat(ledger: Ledger, codes: number[], ids: number[]): string {
  const failed = codes.filter((c) => c !== 0).length;
  const tally = `${codes.length - failed} of ${codes.length} passed`;
  const runs = ids.map((id) => ledger.getRun(id)!);
  const all = runs.length && runs.every((r) => r.clean === 1) ? mixedResults(ledger, runs[0]!) : undefined;
  // Its own runs; one from outside it only where none of its own went that way.
  const itsRuns = (from: Run[]) => (from.some((r) => ids.includes(r.id)) ? from.filter((r) => ids.includes(r.id)) : from);
  const mixed = all && { ...all, failed: itsRuns(all.failed), passed: itsRuns(all.passed) };
  if (mixed && mixedCause(mixed) === "setup") return `${tally}: ${describeMixed(mixed)}`;
  if (failed && failed < codes.length) return `${tally}: flaky, or something outside the code changed between the runs.`;
  if (mixed) return `${tally}, but ${besidePass(mixed)}. Compare the two logs.`;
  return `${tally}${failed ? ": fails every time, a real failure" : ""}.`;
}
