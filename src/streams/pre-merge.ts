import { dependencyHold } from "../ledger/review.js";
import { blobAt, changedFiles, commitAt, mergeBase, REFETCH } from "../git/gate-read.js";
import type { OrchidConfig } from "../config.js";
import type { DocArea } from "../docs/docs-config.js";
import type { Ledger } from "../ledger/ledger.js";
import { ownsPath } from "./next.js";
import { baseOf, remoteOf } from "./merge.js";
import { findingEvidence, isCorrection, isPreMergeFix, preMergeReview, requestPreMergeReview, reusePreMergeReview, type BlindReview } from "./blind-review.js";
import { reviewReuse } from "./rereview.js";
import { inboxRecommendation } from "../direction/inbox-card.js";
import { CLASS_SECTION, planClass } from "../ledger/spec.js";
import { readText } from "../text/lines.js";
import { codeSpan } from "../cli/hint.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Wait } from "./pressure.js";

/**
 * Review before merge for critical areas (#110). An area of docs/doc-map.json with
 * `"review": "before-merge"` (permissions and authority, hooks, ledger migrations, release
 * machinery, the supervisor and daemon) holds a PR that touches it until a fresh blind reviewer
 * passes the PR's diff. It reuses the blind review (blind-review.ts) and sits in the landing check
 * (land.ts); ordinary PRs are unchanged, and every stream still gets the post-merge review.
 */

/**
 * The base ref (the remote's first), where the branch at `headSha` left it, and the files it
 * changes since. With `baseSha` (the forge's head of the base, verifiedBase in
 * src/authority/real-base.ts) that commit is the base: the local refs are agent-writable
 * (`git update-ref`), so a check that must hold, like the pre-merge review, passes it.
 * `unlisted` says why git found where the branch left the base but could not list its changes,
 * and what to do. The names are read by the one gate reader (changedFiles, src/git/gate-read.ts).
 */
export function changedAgainstBase(root: string, config: OrchidConfig, headSha: string, baseSha?: string): { base?: string; from?: string; names: string[]; unlisted?: { why: string; fix: string } } {
  let base = baseSha;
  if (!base) {
    for (const ref of [`refs/remotes/${remoteOf(config)}/${baseOf(config)}`, `refs/heads/${baseOf(config)}`]) {
      const at = commitAt(root, ref);
      // A base ref git can't read is not "no base": the hold says why (#322).
      if (!at.ok) return { base: ref, names: [], unlisted: { why: at.why, fix: at.fix } };
      if (at.out) {
        base = ref;
        break;
      }
    }
  }
  if (!base) return { base, names: [] };
  const left = mergeBase(root, [base], headSha);
  if (!left.ok) return { base, names: [], unlisted: { why: left.why, fix: left.fix } };
  const from = left.out;
  if (!from) return { base, from, names: [] };
  const changed = changedFiles(root, from, headSha);
  return changed.ok ? { base, from, names: changed.out } : { base, from, names: [], unlisted: { why: changed.why, fix: changed.fix } };
}

export { REFETCH };

/**
 * Why the files a branch changes are not known, and what to do about it, or undefined when they
 * are: no base, no branch point, or a diff git could not list (#293). A hold that reads the
 * changed files fails closed on it.
 */
export function unknownChanges(config: OrchidConfig, headSha: string, c: ReturnType<typeof changedAgainstBase>): { why: string; fix: string } | undefined {
  const base = baseOf(config);
  // A read git couldn't make first: it says why, where "no base" or "no branch point" would guess.
  if (c.unlisted) return c.unlisted;
  if (!c.base) return { why: `there is no ${base} to compare it with`, fix: `Fetch ${base} from ${remoteOf(config)}; Orchid tries again on its own.` };
  if (!c.from) return { why: `where ${headSha.slice(0, 7)} left ${base} can't be found`, fix: `Fetch ${base} and the branch again, or merge ${base} into the branch; Orchid tries again on its own.` };
  return undefined;
}

const MAP = "docs/doc-map.json";

/**
 * The doc map's areas at `rev`: none only when git confirms `rev` has no map; a problem when the
 * map can't be read (any other git failure) or won't parse. It fails closed.
 */
export function mapAt(root: string, rev: string): { areas: DocArea[]; problem?: string; broken?: true; fix?: string } {
  const at = rev.slice(0, 10);
  const entry = blobAt(root, rev, MAP);
  if (!entry.ok) return { areas: [], problem: `${MAP} at ${at} can't be read (${entry.why})`, fix: entry.fix };
  if (entry.out.kind === "absent") return { areas: [] };
  if (entry.out.kind === "other") return { areas: [], problem: `${MAP} at ${at} is ${entry.out.what}, not a file`, broken: true };
  const text = entry.out.text;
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
export function criticalAreasTouched(root: string, config: OrchidConfig, headSha: string, baseSha: string): { from?: string; names?: string[]; areas: string[]; problem?: string; fix?: string } {
  if (!baseSha) return { areas: [], problem: `the forge's head of ${baseOf(config)} is not known`, fix: "Check that Orchid can reach the forge; it tries again on its own." };
  const changed = changedAgainstBase(root, config, headSha, baseSha);
  const { base, from, names } = changed;
  const unknown = unknownChanges(config, headSha, changed);
  if (unknown || !base || !from) return { from, areas: [], problem: unknown?.why, fix: unknown?.fix };
  const map = mapAt(root, base);
  if (map.problem) return { from, areas: [], problem: map.problem, fix: map.broken ? `Fix ${MAP} on ${baseOf(config)}; Orchid tries again on its own.` : map.fix ?? REFETCH };
  const areas = map.areas.filter((a) => a.review === "before-merge" && names.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name);
  if (names.includes(MAP)) {
    const before = mapAt(root, from);
    const after = mapAt(root, headSha);
    if (after.problem || before.problem || reviewShape(before.areas) !== reviewShape(after.areas)) areas.push(`the review fields of ${MAP}`);
  }
  return { from, names, areas: [...new Set(areas)] };
}

/**
 * From this pre-merge review round of one stream, the orchestrator reassesses (#623): a finding's
 * fix is a class round (#339 P3), and the owner is told while an unmet requirement, a security
 * defect or a critical one stays open. The one place the round rule lives.
 */
export const ROUNDS_TO_TELL = 3;

/** Whether a finding of pre-merge review round `round` is fixed as a class round. */
export const isClassRound = (round: number | undefined) => (round ?? 1) >= ROUNDS_TO_TELL;

/**
 * The class round in a finding's fix task (shown by `orchid task show`): from round 3 the fixer
 * writes or corrects the class analysis and names the structural option. It asks for an analysis,
 * not a rewrite: a point fix can still be right.
 */
export function classRoundBrief(ledger: Ledger, taskId: string, cmd = "orchid"): string[] {
  const e = findingEvidence(ledger, taskId);
  if (e?.when !== "before-merge" || !isClassRound(e.round)) return [];
  const parent = ledger.getTask(taskId)?.parent;
  return [
    "",
    `Class round: pre-merge review round ${e.round} of ${e.stream} found this, so a point fix may not be enough. Before fixing:`,
    `- Write the class analysis (the "${CLASS_SECTION}" section of \`${cmd} spec template\`) in ${parent ? `${parent}'s plan` : "the stream's plan"} if it has none, or correct it if this finding proves it wrong.`,
    "- Name the structural option: stop patching and change the structure, so the rule is made in one place.",
    "- A point fix can still be right: say why in the stream's notes.",
  ];
}

/**
 * What the owner is told from pre-merge review round 3 (#623), or undefined: while a correction
 * found before merge (an unmet request, a broken plan, a security defect) is still open in the stream.
 * Logged once per round as `stream.premerge_rounds`, which Discord posts to the owner; the reviews
 * and the stream's fixes go on either way.
 */
export function roundNotice(ledger: Ledger, root: string, stream: string, rounds: number, pr?: number): string | undefined {
  if (rounds < ROUNDS_TO_TELL) return undefined;
  const serious = ledger
    .listTasks()
    .filter((t) => t.status !== "done" && t.status !== "dropped" && findingEvidence(ledger, t.id)?.stream === stream && isPreMergeFix(ledger, t.id) && isCorrection(ledger, t.id))
    .map((t) => t.id);
  if (!serious.length) return undefined;
  const cls = streamClass(ledger, root, stream);
  // The plan's words, an agent's: quoted as code, with control and format characters gone.
  const named = cls ? `Its plan says the class is ${codeSpan(cls.replace(/[\p{Cc}\p{Cf}]/gu, ""))} (the plan's words).` : `Its plan names no class yet, so its fixes from round ${ROUNDS_TO_TELL} on ask for the class analysis.`;
  const text = `Owner: pre-merge review round ${rounds} for ${stream} still has ${serious.map((id) => `${id} (${seriousLabel(ledger, id)})`).join(", ")} open; the stream keeps fixing it. ${named}`;
  const toldKey = `review.premerge.told:${stream}`;
  const key = `${rounds}:${serious.join(",")}`;
  if (ledger.getSetting(toldKey) !== key) {
    ledger.setSetting(toldKey, key);
    ledger.logEvent("stream.premerge_rounds", { stream, rounds, pr: pr ?? null, open: serious, text }, "supervisor");
  }
  return text;
}

/**
 * The pre-merge findings of `stream`'s latest review that wait for the orchestrator's look (#623):
 * in the inbox, not a correction, with no recommendation yet. `orchid next` gives it as a step and
 * the PR waits for it.
 */
export function findingsToLook(ledger: Ledger, stream: string): string[] {
  const r = preMergeReview(ledger, stream);
  const s = ledger.getStream(stream);
  if (r?.status !== "done" || !s || s.status === "merged" || s.status === "dropped") return [];
  return r.findings.filter((id) => ledger.getTask(id)?.status === "inbox" && !isCorrection(ledger, id) && !inboxRecommendation(ledger, id));
}

/** What an open correction is, in the owner's words. */
function seriousLabel(ledger: Ledger, id: string): string {
  const rel = findingEvidence(ledger, id)?.relevance;
  return rel === "security" ? "a security defect" : rel === "request" ? "your request is not met" : rel === "plan" || rel === undefined ? "the accepted plan is broken" : "marked a correction by the orchestrator";
}

/** The class a plan of the stream names, for the owner's notice. */
function streamClass(ledger: Ledger, root: string, stream: string): string | undefined {
  for (const t of ledger.streamTasks(stream)) {
    const file = t.plan_path ?? path.join(root, ".orchid", "plans", `${t.id}.md`);
    const named = existsSync(file) ? planClass(readText(file)) : undefined;
    if (named) return named;
  }
  return undefined;
}

/**
 * The review of a head with none yet: the passed review of the head before it, when it still
 * certainly covers this one (rereview.ts, #339 P6), else a fresh full review, logged with why the
 * earlier one could not be reused.
 */
function reviewOfNewHead(ledger: Ledger, root: string, config: OrchidConfig, stream: string, known: BlindReview | undefined, pr: { headSha: string; baseSha: string; start?: string; areas: string[] }): BlindReview {
  const d = reviewReuse(ledger, root, config, stream, known, pr, mapAt(root, pr.baseSha));
  if (d?.reuse && known) return reusePreMergeReview(ledger, stream, known, { start: pr.start, head: pr.headSha, merge: d.merge, files: d.files, why: d.why });
  return requestPreMergeReview(ledger, stream, { start: pr.start, head: pr.headSha, areas: pr.areas, fullBecause: d && !d.reuse ? d.why : undefined });
}

/**
 * Why the PR waits for its pre-merge review, or undefined when it touches no before-merge area or
 * a review of its head passed. A head with no review gets one asked for, unless the passed
 * review of the head before still certainly covers it (rereview.ts, #339 P6).
 */
export function preMergeHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number?: number; headSha: string; baseSha: string }): Wait | undefined {
  const label = pr.number ? `PR #${pr.number}` : `stream ${stream}`;
  const touched = criticalAreasTouched(root, config, pr.headSha, pr.baseSha);
  if (touched.problem) {
    // A project whose map at the base names no before-merge area has no critical areas to speak of.
    const map = mapAt(root, pr.baseSha);
    const what = !map.problem && !map.areas.some((a) => a.review === "before-merge") ? "what it changes" : "whether it changes a critical area";
    return { kind: "setup", text: `${label} waits: Orchid can't tell ${what}, because ${touched.problem}. ${touched.fix ?? REFETCH}` };
  }
  const dependency = dependencyHold(ledger, config, stream, root, touched.from!, pr.headSha, touched.names!);
  if (dependency) return { kind: "findings", text: dependency };
  if (!touched.areas.length) return undefined;
  const list = touched.areas.join(", ");
  const known = preMergeReview(ledger, stream);
  const r = known?.head === pr.headSha ? known : reviewOfNewHead(ledger, root, config, stream, known, { ...pr, start: touched.from, areas: touched.areas });
  const rounds = r.round ?? 1;
  // Only corrections hold the PR (#623); improvements wait in the inbox. Of those still open, the
  // owner hears about an unmet requirement, a security defect or a critical one, from round 3 on.
  const fixes = r.findings.filter((id) => isCorrection(ledger, id));
  const tell = roundNotice(ledger, root, stream, rounds, pr.number);
  const told = tell ? ` ${tell}` : "";
  if (r.status === "pending") return { kind: "review-pending", text: `It changes critical areas (${list}), so ${label} waits for a blind review of ${pr.headSha.slice(0, 7)} before it merges.${told}` };
  // A second party (#623): the orchestrator, with the request in view, gives each finding the reviewer
  // did not call a correction a recommendation (or marks it one) before the PR merges past it.
  const unread = findingsToLook(ledger, stream);
  // Its own kind: no finish task may build an inbox improvement into the PR (finish.ts FINISHABLE).
  if (!fixes.length && unread.length) return { kind: "orchestrator", text: `${label} waits for the orchestrator's look at ${unread.join(", ")}, which the blind review did not call a correction: \`${config.hookCommand} task update <id> --recommend promote|note|drop --why "..."\`, or \`--correction\` when it is one.${told}` };
  if (fixes.length) {
    // Say where each correction is: a fix in the stream, or waiting in the inbox (the owner is reviewing its parent's follow-ups).
    const inbox = fixes.filter((id) => ledger.getTask(id)?.status === "inbox");
    const stream_ = fixes.filter((id) => !inbox.includes(id));
    const openHere = stream_.filter((id) => !["done", "dropped"].includes(ledger.getTask(id)?.status ?? ""));
    // Only the owner's decision moves an inbox correction: no finish task while they decide.
    if (inbox.length && !openHere.length) return { kind: "owner", text: `${label} waits for your decision on ${inbox.join(", ")}: a correction the blind review found before merge, waiting in the inbox.${told}` };
    const where = [`${stream_.join(", ")} for the stream to fix`, inbox.length ? `${inbox.join(", ")} waiting in the inbox for you` : ""].filter(Boolean).join("; ");
    return { kind: "findings", text: `The blind review of ${label} before merge found ${fixes.length} problem(s): ${where}.${told}` };
  }
  return undefined;
}
