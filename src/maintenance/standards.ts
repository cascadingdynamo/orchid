import { baseOf } from "../streams/landed.js";
import { baseRefs } from "../git/refs.js";
import { commits, mergeBase, trackedFiles } from "../git/gate-read.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { ownsPath } from "../streams/next.js";
import { checkVersioning } from "../release/release.js";
import { realShell } from "../update/update.js";
import { blockingDocFindings, checkReferences } from "../docs/docs.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Common standard checks, as presets any project can turn on (`standards` in the config):
 * Conventional Commits, a docs check (links and named files resolve), and contract test kits
 * (every entry in a registry has its kit's tests), and versioning (version files, tag and
 * changelog agree; see src/release/). "risk-review" is review depth by risk tier,
 * which the reviewer subagent and the strict gate carry out. `orchid standards` runs the rest;
 * wrap it to count as evidence: `orchid run commit -- orchid standards`.
 */

export const STANDARDS = ["risk-review", "conventional-commits", "docs-check", "contract-kits", "versioning"] as const;

export interface StandardFinding {
  standard: string;
  file?: string;
  message: string;
}

const TYPES = "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert|spike";
const CONVENTIONAL = new RegExp(`^(${TYPES})(\\([\\w ./,-]+\\))?!?: \\S`);

/** Why a commit message is not a Conventional Commit, or undefined when it is (merges and reverts pass). */
export function commitMessageProblem(message: string): string | undefined {
  const subject = message.split(LINE_BREAK).find((l) => l.trim() && !l.startsWith("#"))?.trim() ?? "";
  if (!subject) return "The commit message is empty.";
  if (/^(Merge|Revert) /.test(subject) || /^(fixup|squash)! /.test(subject)) return undefined;
  if (CONVENTIONAL.test(subject)) return undefined;
  return `"${subject.slice(0, 72)}" is not a Conventional Commit. Start it with a type: ${TYPES.split("|").join(", ")}, as in "fix(parser): keep styling in .srt".`;
}

/** References in the docs that point at nothing (the full set is `orchid docs check`). Orphans are advice there, so not a failing standard (#140). */
export function docsCheck(root: string, config: Pick<OrchidConfig, "docs">): StandardFinding[] {
  return blockingDocFindings(checkReferences(root, config.docs)).map((f) => ({ standard: "docs-check", file: f.file, message: `${f.line ? `line ${f.line}: ` : ""}${f.message}` }));
}

/** Every registry entry needs its kit's tests: `tests` with {name} replaced by the file's base name. */
export function contractKits(root: string, contracts: OrchidConfig["contracts"]): StandardFinding[] {
  const out: StandardFinding[] = [];
  if (!contracts.length) return out;
  const tracked = trackedFiles(root);
  // Not "no registry files": the standard can't be judged, and fails saying why (#307).
  if (!tracked.ok) return [{ standard: "contract-kits", message: `Orchid can't check the contract kits: ${tracked.why}. ${tracked.fix}` }];
  const files = tracked.out;
  for (const c of contracts) {
    for (const f of files.filter((x) => ownsPath([c.registry], x) && !/\.(test|spec)\./.test(x))) {
      const name = path.basename(f).replace(/\.[^.]+$/, "");
      const tests = c.tests.replace(/\{name\}/g, name);
      if (!existsSync(path.join(root, tests))) out.push({ standard: "contract-kits", file: f, message: `has no contract tests at ${tests}` });
    }
  }
  return out;
}

/** Commits on the branch that aren't Conventional Commits. A log git can't read fails the standard with why, never passes it (#307). */
function conventionalCommits(cwd: string, base: string): StandardFinding[] {
  const cantRead = (r: { why: string; fix: string }) => [{ standard: "conventional-commits", message: `Orchid can't check this branch's commit messages: ${r.why}. ${r.fix}` }];
  const b = mergeBase(cwd, baseRefs(base));
  if (!b.ok) return cantRead(b);
  if (!b.out) return [];
  const log = commits(cwd, b.out, "HEAD");
  if (!log.ok) return cantRead(log);
  const out: StandardFinding[] = [];
  for (const { sha, body } of log.out) {
    const problem = commitMessageProblem(body);
    if (problem) out.push({ standard: "conventional-commits", message: `${sha.slice(0, 10)}: ${problem}` });
  }
  return out;
}

export function runStandards(cwd: string, config: OrchidConfig, base?: string): StandardFinding[] {
  const on = new Set(config.standards);
  const out: StandardFinding[] = [];
  if (on.has("conventional-commits")) out.push(...conventionalCommits(cwd, base ?? baseOf(config)));
  if (on.has("docs-check")) out.push(...docsCheck(cwd, config));
  if (on.has("contract-kits")) out.push(...contractKits(cwd, config.contracts));
  if (on.has("versioning") && config.release.enabled) out.push(...checkVersioning({ root: cwd, config: config.release, shell: realShell }).map((message) => ({ standard: "versioning", message })));
  return out;
}
