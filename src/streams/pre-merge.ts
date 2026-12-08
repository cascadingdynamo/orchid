import { execGit } from "../git/daemon-git.js";
import type { OrchidConfig } from "../config.js";
import type { DocArea } from "../docs/docs-config.js";
import type { Ledger } from "../ledger/ledger.js";
import { ownsPath } from "./next.js";
import { baseOf, remoteOf } from "./merge.js";
import { preMergeReview, requestPreMergeReview } from "./blind-review.js";

/**
 * Review before merge for critical areas (#110). An area of docs/doc-map.json with
 * `"review": "before-merge"` (permissions and authority, hooks, ledger migrations, release
 * machinery, the supervisor and daemon) holds a PR that touches it until a fresh blind reviewer
 * passes the PR's diff. It reuses the blind review (blind-review.ts) and sits in the landing check
 * (land.ts); ordinary PRs are unchanged, and every stream still gets the post-merge review.
 */

function gitOut(root: string, args: string[]): string | undefined {
  try {
    return execGit(["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/** The base ref (the remote's first), where the branch at `headSha` left it, and the files it changes since. */
export function changedAgainstBase(root: string, config: OrchidConfig, headSha: string): { base?: string; from?: string; names: string[] } {
  const base = [`refs/remotes/${remoteOf(config)}/${baseOf(config)}`, `refs/heads/${baseOf(config)}`].find((r) => gitOut(root, ["rev-parse", "--verify", "-q", r]) !== undefined);
  const from = base ? gitOut(root, ["merge-base", base, headSha])?.trim() || undefined : undefined;
  const names = from ? (gitOut(root, ["diff", "--name-only", "--no-renames", from, headSha]) ?? "").split("\n").filter(Boolean) : [];
  return { base, from, names };
}

/**
 * The before-merge areas, read from the doc map as the base branch has it now (so a branch cannot
 * drop the field for its own PR). The doc map is the only place the field is read (#110).
 */
export function beforeMergeAreas(root: string, base?: string): DocArea[] {
  let mapped: DocArea[] = [];
  const text = base ? gitOut(root, ["show", `${base}:docs/doc-map.json`]) : undefined;
  try {
    mapped = text ? ((JSON.parse(text) as { areas?: DocArea[] }).areas ?? []) : [];
  } catch {
    mapped = [];
  }
  return mapped.filter((a) => a.review === "before-merge");
}

/** The before-merge areas the PR at `headSha` touches, by name, with where it left the base. */
export function criticalAreasTouched(root: string, config: OrchidConfig, headSha: string): { from?: string; areas: string[] } {
  const { base, from, names } = changedAgainstBase(root, config, headSha);
  const areas = beforeMergeAreas(root, base).filter((a) => names.some((f) => ownsPath(a.code, f)));
  return { from, areas: [...new Set(areas.map((a) => a.name))] };
}

/**
 * Why the PR waits for its pre-merge review, or undefined when it touches no before-merge area or
 * a review of its head passed. A head with no review gets one asked for.
 */
export function preMergeHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number: number; headSha: string }): string | undefined {
  const touched = criticalAreasTouched(root, config, pr.headSha);
  if (!touched.areas.length) return undefined;
  const list = touched.areas.join(", ");
  const known = preMergeReview(ledger, stream);
  const r = known?.head === pr.headSha ? known : requestPreMergeReview(ledger, stream, { start: touched.from, head: pr.headSha, areas: touched.areas });
  if (r.status === "pending") return `It changes critical areas (${list}), so PR #${pr.number} waits for a blind review of ${pr.headSha.slice(0, 7)} before it merges.`;
  if (r.verdict === "issues") return `The blind review of PR #${pr.number} before merge found ${r.findings.length} problem(s) for the stream to fix: ${r.findings.join(", ")}.`;
  return undefined;
}
