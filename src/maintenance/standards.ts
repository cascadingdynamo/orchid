import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { ownsPath } from "../streams/next.js";

/**
 * kinetic's standard checks, as presets any project can turn on (`standards` in the config):
 * Conventional Commits, a docs check (links and named files resolve), and contract test kits
 * (every entry in a registry has its kit's tests). "risk-review" is review depth by risk tier,
 * which the reviewer subagent and the strict gate carry out. `orchid standards` runs the rest;
 * wrap it to count as evidence: `orchid run commit -- orchid standards`.
 */

export const STANDARDS = ["risk-review", "conventional-commits", "docs-check", "contract-kits"] as const;

export interface StandardFinding {
  standard: string;
  file?: string;
  message: string;
}

const TYPES = "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert";
const CONVENTIONAL = new RegExp(`^(${TYPES})(\\([\\w ./,-]+\\))?!?: \\S`);

/** Why a commit message is not a Conventional Commit, or undefined when it is (merges and reverts pass). */
export function commitMessageProblem(message: string): string | undefined {
  const subject = message.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim() ?? "";
  if (!subject) return "The commit message is empty.";
  if (/^(Merge|Revert) /.test(subject) || /^(fixup|squash)! /.test(subject)) return undefined;
  if (CONVENTIONAL.test(subject)) return undefined;
  return `"${subject.slice(0, 72)}" is not a Conventional Commit. Start it with a type: ${TYPES.split("|").join(", ")}, as in "fix(parser): keep styling in .srt".`;
}

function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return "";
  }
}

function mergeBase(cwd: string, base?: string): string | undefined {
  for (const b of base ? [base] : ["main", "master", "origin/main", "origin/master"]) {
    const sha = git(cwd, "merge-base", "HEAD", b).trim();
    if (sha) return sha;
  }
  return undefined;
}

/** Links and backticked paths in the docs that point at nothing. */
export function docsCheck(root: string, config: Pick<OrchidConfig, "rules" | "roadmap">): StandardFinding[] {
  const out: StandardFinding[] = [];
  const docs = git(root, "ls-files", "*.md").split("\n").filter(Boolean);
  const named = new Set([...config.rules, config.roadmap]);
  for (const doc of docs) {
    const file = path.join(root, doc);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]!.split("#")[0]!;
      if (!target || /^[a-z]+:/i.test(target) || target.startsWith("<")) continue;
      const resolved = target.startsWith("/") ? path.join(root, target) : path.resolve(path.dirname(file), target);
      if (!existsSync(resolved)) out.push({ standard: "docs-check", file: doc, message: `links to ${target}, which does not exist` });
    }
    // In the rules files and the roadmap, every backticked path must exist.
    if (named.has(doc)) {
      for (const m of text.matchAll(/`([\w.@-]+(?:\/[\w.@-]+)+\.\w{1,5})`/g)) {
        if (/[*{}<>]/.test(m[1]!)) continue;
        if (!existsSync(path.join(root, m[1]!))) out.push({ standard: "docs-check", file: doc, message: `names ${m[1]}, which does not exist` });
      }
    }
  }
  return out;
}

/** Every registry entry needs its kit's tests: `tests` with {name} replaced by the file's base name. */
export function contractKits(root: string, contracts: OrchidConfig["contracts"]): StandardFinding[] {
  const out: StandardFinding[] = [];
  const files = git(root, "ls-files").split("\n").filter(Boolean);
  for (const c of contracts) {
    for (const f of files.filter((x) => ownsPath([c.registry], x) && !/\.(test|spec)\./.test(x))) {
      const name = path.basename(f).replace(/\.[^.]+$/, "");
      const tests = c.tests.replace(/\{name\}/g, name);
      if (!existsSync(path.join(root, tests))) out.push({ standard: "contract-kits", file: f, message: `has no contract tests at ${tests}` });
    }
  }
  return out;
}

export function runStandards(cwd: string, config: OrchidConfig, base?: string): StandardFinding[] {
  const on = new Set(config.standards);
  const out: StandardFinding[] = [];
  if (on.has("conventional-commits")) {
    const b = mergeBase(cwd, base);
    if (b) {
      for (const entry of git(cwd, "log", "--format=%H%x00%B%x01", `${b}..HEAD`).split("\x01")) {
        const [sha, body] = entry.trim().split("\x00");
        if (!sha || body === undefined) continue;
        const problem = commitMessageProblem(body);
        if (problem) out.push({ standard: "conventional-commits", message: `${sha.slice(0, 10)}: ${problem}` });
      }
    }
  }
  if (on.has("docs-check")) out.push(...docsCheck(cwd, config));
  if (on.has("contract-kits")) out.push(...contractKits(cwd, config.contracts));
  return out;
}
