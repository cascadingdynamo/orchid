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

/**
 * The base ref (the remote's first), where the branch at `headSha` left it, and the files it
 * changes since. With `baseSha` (the forge's head of the base, verifiedBase in
 * src/authority/real-base.ts) that commit is the base: the local refs are agent-writable
 * (`git update-ref`), so a check that must hold, like the pre-merge review, passes it.
 * `diffFailed` says git found where the branch left the base but could not list its changes.
 */
export function changedAgainstBase(root: string, config: OrchidConfig, headSha: string, baseSha?: string): { base?: string; from?: string; names: string[]; diffFailed?: true } {
  const base = baseSha ?? [`refs/remotes/${remoteOf(config)}/${baseOf(config)}`, `refs/heads/${baseOf(config)}`].find((r) => gitOut(root, ["rev-parse", "--verify", "-q", r]) !== undefined);
  const from = base ? gitOut(root, ["merge-base", base, headSha])?.trim() || undefined : undefined;
  const diff = from ? gitOut(root, ["diff", "--name-only", "--no-renames", from, headSha]) : "";
  return { base, from, names: (diff ?? "").split("\n").filter(Boolean), ...(diff === undefined ? { diffFailed: true as const } : {}) };
}

/** What to do about a hold whose git objects can't be read (#308). */
export const REFETCH = "Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.";

/**
 * Why the files a branch changes are not known, and what to do about it, or undefined when they
 * are: no base, no branch point, or a diff git could not list (#293). A hold that reads the
 * changed files fails closed on it.
 */
export function unknownChanges(config: OrchidConfig, headSha: string, c: ReturnType<typeof changedAgainstBase>): { why: string; fix: string } | undefined {
  const base = baseOf(config);
  if (!c.base) return { why: `there is no ${base} to compare it with`, fix: `Fetch ${base} from ${remoteOf(config)}; Orchid tries again on its own.` };
  if (!c.from) return { why: `where ${headSha.slice(0, 7)} left ${base} can't be found`, fix: `Fetch ${base} and the branch again, or merge ${base} into the branch; Orchid tries again on its own.` };
  if (c.diffFailed) return { why: `git could not list the files ${headSha.slice(0, 7)} changes since ${c.from.slice(0, 7)}`, fix: REFETCH };
  return undefined;
}

const MAP = "docs/doc-map.json";

/**
 * The doc map's areas at `rev`: none only when git confirms `rev` has no map; a problem when the
 * map can't be read (any other git failure) or won't parse. It fails closed.
 */
function mapAt(root: string, rev: string): { areas: DocArea[]; problem?: string; broken?: true } {
  const at = rev.slice(0, 10);
  const listed = gitOut(root, ["ls-tree", "--name-only", `${rev}^{commit}`, "--", MAP]);
  if (listed === undefined) return { areas: [], problem: `${MAP} at ${at} can't be read (git could not list ${at})` };
  if (!listed.trim()) return { areas: [] };
  const text = gitOut(root, ["cat-file", "blob", `${rev}:${MAP}`]);
  if (text === undefined) return { areas: [], problem: `${MAP} at ${at} can't be read (git could not show it)` };
  try {
    const areas = (JSON.parse(text) as { areas?: unknown }).areas ?? [];
    if (!Array.isArray(areas)) return { areas: [], problem: `${MAP} at ${at} has no list of areas`, broken: true };
    return { areas: areas as DocArea[] };
  } catch (err) {
    return { areas: [], problem: `${MAP} at ${at} does not parse (${(err as Error).message})`, broken: true };
  }
}

/** The review fields (and the code of before-merge areas) of a map: a change to them is critical. */
const reviewShape = (areas: DocArea[]) => JSON.stringify(areas.filter((a) => a.review !== undefined).map((a) => [a.name, a.review, a.review === "before-merge" ? a.code : null]));

/**
 * The before-merge areas the PR at `headSha` touches, by name, with where it left the base. The
 * areas are read from the doc map at the forge's head of the base (`baseSha`), so neither a branch
 * nor a moved local ref can drop the field for its own PR; the doc map is the only place the field
 * is read (#110). A branch that changes a
 * `review` field (or a before-merge area's code globs) touches a critical area itself. It fails
 * closed: when the base, the branch point, the changed files or the base's map can't be read,
 * `problem` says why and `fix` what to do.
 */
export function criticalAreasTouched(root: string, config: OrchidConfig, headSha: string, baseSha: string): { from?: string; areas: string[]; problem?: string; fix?: string } {
  if (!baseSha) return { areas: [], problem: `the forge's head of ${baseOf(config)} is not known`, fix: "Check that Orchid can reach the forge; it tries again on its own." };
  const changed = changedAgainstBase(root, config, headSha, baseSha);
  const { base, from, names } = changed;
  const unknown = unknownChanges(config, headSha, changed);
  if (unknown || !base || !from) return { from, areas: [], problem: unknown?.why, fix: unknown?.fix };
  const map = mapAt(root, base);
  if (map.problem) return { from, areas: [], problem: map.problem, fix: map.broken ? `Fix ${MAP} on ${baseOf(config)}; Orchid tries again on its own.` : REFETCH };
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
export function preMergeHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number: number; headSha: string; baseSha: string }): string | undefined {
  const touched = criticalAreasTouched(root, config, pr.headSha, pr.baseSha);
  if (touched.problem) {
    // A project whose map at the base names no before-merge area has no critical areas to speak of.
    const map = mapAt(root, pr.baseSha);
    const what = !map.problem && !map.areas.some((a) => a.review === "before-merge") ? "what it changes" : "whether it changes a critical area";
    return `PR #${pr.number} waits: Orchid can't tell ${what}, because ${touched.problem}. ${touched.fix ?? REFETCH}`;
  }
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
