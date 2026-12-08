import { spawnGit } from "../git/daemon-git.js";
import { spawnSync } from "node:child_process";
import type { Ledger } from "../ledger/ledger.js";

/**
 * Rework ratio: how much of a stream's history fixes its own earlier commits. It is context for
 * the owner, never a score (#103 rule 6): no "high" flag, not shown to agents, and shown next to
 * the outcomes it stands for, findings after landing and a revert. The heuristic is deliberately
 * simple, and documented in docs/guide/honesty.md: a non-merge commit on the stream counts as
 * rework when
 * - its subject starts with `fixup!`, `squash!` or `amend!`; or
 * - it changes or deletes lines that an earlier commit of the same stream added (git blame on its
 *   parent, over the lines its diff touches).
 * A commit that says it fixes or addresses a review never counts: review is legitimate iteration.
 */

export interface Rework {
  rework: number;
  total: number;
  ratio: number;
  /** The rework commits: short sha, subject, and why each counts. */
  commits: { sha: string; subject: string; why: "message" | "touches earlier lines" }[];
}

const SUBJECT = /^(fixup!|squash!|amend!)/i;
const REVIEW_FIX = /\b(fix(es|ed)?|address(es|ed)?)\b[^\n]*\breview\b|\breview[- ]fix(es)?\b/i;

function git(cwd: string, args: string[]): string | undefined {
  const r = spawnGit(["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : undefined;
}

/** Line ranges of `parent`'s version of each file that `sha` changed or deleted. */
function touchedRanges(cwd: string, sha: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  const diff = git(cwd, ["diff", "-U0", "--no-color", "--no-renames", `${sha}^`, sha]) ?? "";
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    const f = /^--- (?:a\/(.+)|\/dev\/null)$/.exec(line);
    if (f) {
      file = f[1];
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
    if (h && file) {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      if (count > 0) out.set(file, [...(out.get(file) ?? []), [start, start + count - 1]]);
    }
  }
  return out;
}

/** Whether `sha` changes lines that one of `earlier` (full shas) added. */
function touchesEarlier(cwd: string, sha: string, earlier: Set<string>): boolean {
  for (const [file, ranges] of touchedRanges(cwd, sha)) {
    const args = ["blame", "--porcelain", ...ranges.flatMap(([a, b]) => ["-L", `${a},${b}`]), `${sha}^`, "--", file];
    const blame = git(cwd, args) ?? "";
    for (const line of blame.split("\n")) {
      const m = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
      if (m && earlier.has(m[1]!)) return true;
    }
  }
  return false;
}

/** Measure the commits `from..to` in the checkout `cwd`. */
export function measureRework(cwd: string, from: string, to: string): Rework | undefined {
  const log = git(cwd, ["log", "--reverse", "--no-merges", "--format=%H%x09%s", `${from}..${to}`]);
  if (log === undefined) return undefined;
  const rows = log
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, ...rest] = l.split("\t");
      return { sha: sha!, subject: rest.join("\t") };
    });
  const seen = new Set<string>();
  const commits: Rework["commits"] = [];
  for (const r of rows) {
    const why = REVIEW_FIX.test(r.subject) ? undefined : SUBJECT.test(r.subject) ? "message" : seen.size && touchesEarlier(cwd, r.sha, seen) ? "touches earlier lines" : undefined;
    if (why) commits.push({ sha: r.sha.slice(0, 10), subject: r.subject, why });
    seen.add(r.sha);
  }
  const total = rows.length;
  return { rework: commits.length, total, ratio: total ? commits.length / total : 0, commits };
}

const key = (stream: string) => `stream.rework:${stream}`;

/** Measure a stream's branch from where it began, and keep the result for the board and status. */
export function refreshRework(ledger: Ledger, stream: string, cwd: string, start: string | undefined): Rework | undefined {
  const branch = ledger.getStream(stream)?.branch;
  if (!branch || !start) return undefined;
  const r = measureRework(cwd, start, `refs/heads/${branch}`);
  if (!r) return undefined;
  ledger.setSetting(key(stream), JSON.stringify(r));
  return r;
}

/** The stream's last measured rework, if any. */
export function reworkRatio(ledger: Ledger, stream: string): Rework | undefined {
  try {
    return (JSON.parse(ledger.getSetting(key(stream)) ?? "null") as Rework | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** What the stream's rework stands for: findings the blind review reproduced after landing, and whether it was reverted. */
export interface LandedOutcomes {
  foundAfterLanding: number;
  reverted: boolean;
}

export function landedOutcomes(ledger: Ledger, stream: string): LandedOutcomes {
  // Post-merge findings are REV-<stream>-<n> (blind-review.ts); a revert is the stream <stream>-revert (revert.ts).
  const foundAfterLanding = ledger.listTasks().filter((t) => t.id.startsWith(`REV-${stream}-`)).length;
  return { foundAfterLanding, reverted: !!ledger.getStream(`${stream.slice(0, 25)}-revert`) };
}

/** One short line for the owner's status page: "rework 2 of 5 · 1 found after landing · not reverted". */
export function reworkLine(r: Rework | undefined, outcomes?: LandedOutcomes): string {
  if (!r?.total) return "";
  const after = outcomes ? ` · ${outcomes.foundAfterLanding} found after landing · ${outcomes.reverted ? "reverted" : "not reverted"}` : "";
  return `rework ${r.rework} of ${r.total}${after}`;
}
