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

const MAP = "docs/doc-map.json";

/** The doc map's areas at `rev`: none when it has no map, a problem when the map won't parse. */
function mapAt(root: string, rev: string): { areas: DocArea[]; problem?: string } {
  const text = gitOut(root, ["show", `${rev}:${MAP}`]);
  if (text === undefined) return { areas: [] };
  try {
    const areas = (JSON.parse(text) as { areas?: unknown }).areas ?? [];
    if (!Array.isArray(areas)) return { areas: [], problem: `${MAP} at ${rev.slice(0, 10)} has no list of areas` };
    return { areas: areas as DocArea[] };
  } catch (err) {
    return { areas: [], problem: `${MAP} at ${rev.slice(0, 10)} does not parse (${(err as Error).message})` };
  }
}

/** The review fields (and the code of before-merge areas) of a map: a change to them is critical. */
const reviewShape = (areas: DocArea[]) => JSON.stringify(areas.filter((a) => a.review !== undefined).map((a) => [a.name, a.review, a.review === "before-merge" ? a.code : null]));

/**
 * The before-merge areas the PR at `headSha` touches, by name, with where it left the base. The
 * areas are read from the doc map as the base branch has it now (so a branch cannot drop the field
 * for its own PR); the doc map is the only place the field is read (#110). A branch that changes a
 * `review` field (or a before-merge area's code globs) touches a critical area itself. It fails
 * closed: when the base, the branch point or the base's map can't be read, `problem` says why.
 */
export function criticalAreasTouched(root: string, config: OrchidConfig, headSha: string): { from?: string; areas: string[]; problem?: string } {
  const { base, from, names } = changedAgainstBase(root, config, headSha);
  if (!base) return { areas: [], problem: `there is no ${remoteOf(config)}/${baseOf(config)} or ${baseOf(config)} here to compare it with` };
  if (!from) return { areas: [], problem: `where ${headSha.slice(0, 7)} left ${baseOf(config)} can't be found` };
  const map = mapAt(root, base);
  if (map.problem) return { from, areas: [], problem: map.problem };
  const areas = map.areas.filter((a) => a.review === "before-merge" && names.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name);
  if (names.includes(MAP)) {
    const before = mapAt(root, from);
    const after = mapAt(root, headSha);
    if (after.problem || before.problem || reviewShape(before.areas) !== reviewShape(after.areas)) areas.push(`the review fields of ${MAP}`);
  }
  return { from, areas: [...new Set(areas)] };
}

/** After this many pre-merge reviews of one stream, the owner is told once (the reviews go on). */
export const ROUNDS_TO_TELL = 3;

/**
 * Why the PR waits for its pre-merge review, or undefined when it touches no before-merge area or
 * a review of its head passed. A head with no review gets one asked for.
 */
export function preMergeHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number: number; headSha: string }): string | undefined {
  const touched = criticalAreasTouched(root, config, pr.headSha);
  if (touched.problem) return `PR #${pr.number} waits: Orchid can't tell whether it changes a critical area, because ${touched.problem}.`;
  if (!touched.areas.length) return undefined;
  const list = touched.areas.join(", ");
  const known = preMergeReview(ledger, stream);
  const r = known?.head === pr.headSha ? known : requestPreMergeReview(ledger, stream, { start: touched.from, head: pr.headSha, areas: touched.areas });
  const rounds = r.round ?? 1;
  // Told once, on the first round past the limit: the land pass reports a line only when it changes.
  const toldKey = `review.premerge.told:${stream}`;
  if (rounds > ROUNDS_TO_TELL && !ledger.getSetting(toldKey)) {
    ledger.setSetting(toldKey, String(rounds));
    ledger.logEvent("stream.premerge_rounds", { stream, rounds, pr: pr.number }, "supervisor");
  }
  const tell = ledger.getSetting(toldKey) === String(rounds) ? ` Owner: this is pre-merge review round ${rounds} for ${stream}; the reviews go on, but you may want to look.` : "";
  if (r.status === "pending") return `It changes critical areas (${list}), so PR #${pr.number} waits for a blind review of ${pr.headSha.slice(0, 7)} before it merges.${tell}`;
  if (r.verdict === "issues") return `The blind review of PR #${pr.number} before merge found ${r.findings.length} problem(s) for the stream to fix: ${r.findings.join(", ")}.${tell}`;
  return undefined;
}
