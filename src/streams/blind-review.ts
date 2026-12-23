import { changedFiles, commitAt, type Checked } from "../git/gate-read.js";
import type { Checking } from "../actors/idle.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { runsIn, type Actor } from "../authority/actor.js";
import { requireOwner } from "../authority/owner-only.js";
import { streamStart } from "./landed.js";
import { savedPr, workState } from "./work-state.js";
import { isCheckerFor, taskChecklist } from "./verify.js";
import { isSpikeStream } from "./spike.js";
import { fileTask } from "../direction/admit.js";
import { roundNotice } from "./pre-merge.js";
import { assignStream, ownerRequest } from "../direction/record.js";
import { LINE_BREAK } from "../text/lines.js";
import { wrappedRun } from "../jobs/kinds.js";
import type { OrchidConfig } from "../config.js";

/**
 * A blind adversarial review of every stream that lands. A fresh agent (the orchid:blind-reviewer
 * subagent) gets only the goal (the tasks and their issues' points) and the diff, never the
 * author's notes, plans or handoffs, so it cannot inherit their blind spots. It tries to break the
 * change by running it in a worktree of its own (src/git/check-worktree.ts), and reports only findings it reproduced, each with a
 * failure scenario and the command that shows it. Each finding becomes an inbox task carrying that
 * evidence, which the record files as an issue.
 *
 * A stream whose PR touches a `"review": "before-merge"` area of docs/doc-map.json is also
 * reviewed the same way before it merges (src/streams/pre-merge.ts, #110). That review's findings
 * go back to the stream as fix tasks, not issues, and the PR waits until a review of its head
 * passes. Every review records what the reviewer flagged and approved anyway (#107).
 */

export interface BlindReview {
  stream: string;
  /** Set on the review of the PR before it merges; unset on the review of the landed stream. */
  when?: "before-merge";
  /** Where the stream began and its head when it landed (or the PR's head): the diff under review. */
  start?: string;
  head?: string;
  status: "pending" | "done";
  findings: string[];
  verdict?: "clean" | "issues";
  /** What the reviewer noticed but did not block on (`orchid review done --flagged`). */
  flagged?: string[];
  /** It flagged something and approved anyway (no findings): the reviewer-quality signal for #107. */
  flaggedApproved?: boolean;
  /** The owner recorded it themselves (their recorded override), not a registered reviewer. */
  byOwner?: boolean;
  /** For a pre-merge review: which round on this stream it is (1 for the first head reviewed). */
  round?: number;
  /**
   * Set when no reviewer read this head: the review of `from` (its first parent) still covers it,
   * because the head only merges the base's `merge` and nothing the PR's code uses changed
   * (rereview.ts, #339 P6). It keeps that review's round.
   */
  reused?: { from: string; merge: string; files: string[] };
}

/** Who records a finding or ends a review: the head the reviewer was registered to review, or the owner. */
export interface ReviewBy {
  head?: string;
  byOwner?: boolean;
}

const key = (stream: string) => `review.blind:${stream}`;
const preKey = (stream: string) => `review.premerge:${stream}`;
export const evidenceKey = (task: string) => `task.evidence:${task}`;

function read(ledger: Ledger, k: string): BlindReview | undefined {
  try {
    return (JSON.parse(ledger.getSetting(k) ?? "null") as BlindReview | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The review of the landed stream. */
export function blindReview(ledger: Ledger, stream: string): BlindReview | undefined {
  return read(ledger, key(stream));
}

/** The latest review of the stream's PR before it merges, if it touched a before-merge area. */
export function preMergeReview(ledger: Ledger, stream: string): BlindReview | undefined {
  return read(ledger, preKey(stream));
}

/** A pre-merge review counts only while its stream has not landed (or been dropped). */
const preMergeLive = (ledger: Ledger, r: BlindReview | undefined) => {
  const s = r ? ledger.getStream(r.stream) : undefined;
  return !!r && !!s && s.status !== "merged" && s.status !== "dropped";
};

/** The review a reviewer of `stream` works on now: its pending pre-merge review, else the post-merge one. */
export function activeReview(ledger: Ledger, stream: string): BlindReview | undefined {
  const pre = preMergeReview(ledger, stream);
  return pre?.status === "pending" && preMergeLive(ledger, pre) ? pre : blindReview(ledger, stream);
}

const bindKey = (agent: string) => `review.agent:${agent}`;

/**
 * A reviewer as it was when it was bound: a frozen copy of who it is, kept apart from its agent row.
 * `orchid agent update` edits the row, never this, so no later edit can turn another agent into
 * the reviewer. `session` is null until Claude Code's SubagentStart names it (claimReviewerSession).
 */
interface Binding {
  stream: string;
  head: string | null;
  session: string | null;
  worktree: string | null;
}

function binding(ledger: Ledger, agent: string): Binding | undefined {
  try {
    const b = JSON.parse(ledger.getSetting(bindKey(agent)) ?? "null") as Partial<Binding> | null;
    // A binding from before the frozen copy has no worktree: it binds nobody.
    return b && typeof b.stream === "string" && "worktree" in b ? (b as Binding) : undefined;
  } catch {
    return undefined;
  }
}

/** A reviewer registered with `--review <stream>`: bound to that stream, the head under review now, and its session and worktree as they are. */
export function bindReviewer(ledger: Ledger, agent: string, stream: string): void {
  const r = activeReview(ledger, stream);
  const row = ledger.getAgent(agent);
  const b: Binding = { stream, head: r?.head ?? null, session: row?.session_id ?? null, worktree: row?.worktree_path ?? null };
  ledger.setSetting(bindKey(agent), JSON.stringify(b));
}

/** Whether `agent` is a bound reviewer (its identity is frozen). */
export const isBoundReviewer = (ledger: Ledger, agent: string) => !!binding(ledger, agent);

/** What Orchid registered `agent` to check, for the rule on starting a worker in Idle (src/actors/idle.ts). */
export function checking(ledger: Ledger, agent: string | null | undefined, taskId: string | null | undefined): Checking {
  const review = agent ? binding(ledger, agent) : undefined;
  if (review && ledger.getAgent(agent!)?.kind === "reviewer" && blindReview(ledger, review.stream)?.status === "pending") return "landed";
  if (!isCheckerFor(ledger, agent, taskId)) return false;
  const task = ledger.getTask(taskId!);
  return task && workState(ledger, task) === "landed" ? "landed" : true;
}

/**
 * The reviewer's session, taken once from Claude Code's SubagentStart for the spawn of it
 * (src/hooks/handlers.ts), when it was registered without one. Never replaced after. Hook
 * processes run at the same time, so the read and the write are one write-locked transaction:
 * of two claims, the second sees the first's session and takes nothing. True when this one took it.
 */
export function claimReviewerSession(ledger: Ledger, agent: string, session: string): boolean {
  return ledger.db
    .transaction(() => {
      const b = binding(ledger, agent);
      if (!b || b.session) return false;
      ledger.setSetting(bindKey(agent), JSON.stringify({ ...b, session }));
      return true;
    })
    .immediate();
}

/**
 * Undo claimReviewerSession for a session that never started (its worker's start failed): the
 * reviewer is unclaimed again, so the next start can bind its own session. Only `session`'s claim
 * is freed, never one a later start or hook made.
 */
export function releaseReviewerSession(ledger: Ledger, agent: string, session: string): void {
  ledger.db
    .transaction(() => {
      const b = binding(ledger, agent);
      if (b?.session === session) ledger.setSetting(bindKey(agent), JSON.stringify({ ...b, session: null }));
    })
    .immediate();
}

/**
 * Who may record a finding or end the review of `stream`: an agent registered as its reviewer
 * (`orchid agent register --role worker --kind reviewer --review <stream>`), bound to the head it
 * was registered for, or the owner (recorded as theirs). The stream's worker and the orchestrator
 * cannot pass their own PR.
 *
 * Knowing a reviewer's session or id is not enough: the caller must run under the session and in
 * the worktree the reviewer had when it was bound (the frozen copy above), never what its agent
 * row says now. A shell with no agent's variables while Orchid runs agents asks the owner in Discord.
 */
export function reviewCaller(ledger: Ledger, stream: string, who: Actor, cwd?: string): ReviewBy {
  if (who.kind === "owner" || who.kind === "unconfirmed") {
    requireOwner(who, "review.record");
    return { byOwner: true };
  }
  const session = who.kind === "worker" ? who.session : undefined;
  const bound = session
    ? ledger
        .listAgents()
        .map((a) => binding(ledger, a.id))
        .find((b) => b?.stream === stream && b.session === session && runsIn(cwd, b.worktree))
    : undefined;
  if (!bound)
    throw new Error(`Only a reviewer registered for ${stream} (orchid agent register --role worker --kind reviewer --review ${stream}) or the owner records its blind review; ${who.id} is not one.`);
  return { head: bound.head ?? undefined };
}

/** Refuse a reviewer of one head acting on the review of another (a push replaced it). */
function checkHead(r: BlindReview, by: ReviewBy | undefined): void {
  if (!by || by.byOwner) return;
  const stale = r.when === "before-merge" ? by.head !== r.head : !!by.head && !!r.head && by.head !== r.head;
  if (stale)
    throw new Error(`This reviewer was registered for ${by.head?.slice(0, 10) ?? "no head"}, but the review of ${r.stream} is now of ${r.head?.slice(0, 10) ?? "another commit"} (a new push). A fresh reviewer registered for it records this review.`);
}

function save(ledger: Ledger, r: BlindReview): void {
  ledger.setSetting(r.when === "before-merge" ? preKey(r.stream) : key(r.stream), JSON.stringify(r));
}

/**
 * Ask for a fresh pre-merge review of the PR at `head` (a new head needs a new review). Returns
 * the review of that head, asking for it only when there is none yet.
 */
export function requestPreMergeReview(ledger: Ledger, stream: string, diff: { start?: string; head: string; areas: string[]; fullBecause?: string }): BlindReview {
  const existing = preMergeReview(ledger, stream);
  if (existing?.head === diff.head) return existing;
  const r: BlindReview = { stream, when: "before-merge", start: diff.start, head: diff.head, status: "pending", findings: [], round: (existing?.round ?? 0) + 1 };
  save(ledger, r);
  // Why the passed review of the head before could not be reused for this one (rereview.ts), for the audit.
  ledger.logEvent("stream.blind_review_requested", { stream, before_merge: true, round: r.round, areas: diff.areas, start: r.start ?? null, head: r.head, ...(diff.fullBecause ? { full_because: diff.fullBecause } : {}) });
  return r;
}

/**
 * Record that the passed pre-merge review of `prior` covers `head` too (rereview.ts decides when,
 * #339 P6): a done, clean review of `head` with what was reused and why, at `prior`'s round, so it
 * never counts as a new round. Logged as `stream.premerge_review_reused`.
 */
export function reusePreMergeReview(ledger: Ledger, stream: string, prior: BlindReview, at: { start?: string; head: string; merge: string; files: string[]; why: string }): BlindReview {
  const r: BlindReview = { stream, when: "before-merge", start: at.start, head: at.head, status: "done", findings: [], verdict: "clean", flagged: [], round: prior.round ?? 1, reused: { from: prior.head!, merge: at.merge, files: at.files } };
  save(ledger, r);
  ledger.logEvent("stream.premerge_review_reused", { stream, head: at.head, reviewed_head: prior.head ?? null, merge: at.merge, main_files: at.files, round: r.round, why: at.why }, "supervisor");
  return r;
}

/** A stream landed: ask for its blind review, pinning the diff before the branch can be deleted. */
export function requestBlindReview(ledger: Ledger, stream: string, root?: string): BlindReview {
  const existing = blindReview(ledger, stream);
  if (existing) return existing;
  const branch = ledger.getStream(stream)?.branch;
  // Unpinned when git can't read the branch: the review then reads the branch by name.
  const read = root && branch ? commitAt(root, `refs/heads/${branch}`) : undefined;
  const head = read?.ok ? read.out : undefined;
  const r: BlindReview = { stream, start: streamStart(ledger, stream), head, status: "pending", findings: [] };
  save(ledger, r);
  ledger.logEvent("stream.blind_review_requested", { stream, start: r.start ?? null, head: r.head ?? null });
  return r;
}

/** Reviews waiting for a reviewer: pre-merge ones (which hold a PR) first, then landed streams'. */
export function pendingBlindReviews(ledger: Ledger): BlindReview[] {
  const streams = ledger.listStreams();
  const pre = streams.map((s) => preMergeReview(ledger, s.id)).filter((r): r is BlindReview => r?.status === "pending" && preMergeLive(ledger, r));
  const post = streams.map((s) => blindReview(ledger, s.id)).filter((r): r is BlindReview => r?.status === "pending");
  return [...pre, ...post];
}

/** The pending review `agent` was registered for, if it is still of the commit it was registered for. */
export function reviewOf(ledger: Ledger, agent: string): BlindReview | undefined {
  const b = binding(ledger, agent);
  return b && pendingBlindReviews(ledger).find((r) => r.stream === b.stream && (r.head ?? null) === b.head);
}

/** The files the diff under review changes, gitlinks included: from where the stream began to its pinned head (or its branch). */
export function reviewedFiles(ledger: Ledger, stream: string, root: string): Checked<string[]> {
  const r = activeReview(ledger, stream);
  const to = r?.head ?? ledger.getStream(stream)?.branch ?? undefined;
  if (!r?.start || !to) return { ok: true, out: [] };
  // Every changed tree entry, a submodule link included (#341): diff-tree, not Orchid's porcelain diff.
  // A list git can't give is passed on as it is, never "no files" (#364).
  return changedFiles(root, r.start, to);
}

/**
 * What the blind reviewer is given: the goal and the diff, nothing the author wrote about it.
 * Plans, stream notes, handoffs and agent summaries are left out on purpose. `around`: what the
 * diff's areas reach and don't, from the project's doc map (src/docs/hits.ts, #100).
 */
export function blindBrief(ledger: Ledger, stream: string, cmd = "orchid", dir?: string, around: string[] = []): string {
  const r = activeReview(ledger, stream);
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  const pre = r?.when === "before-merge";
  const tasks = ledger.streamTasks(stream).filter((t) => t.status !== "dropped");
  const pr = savedPr(ledger, stream);
  const goal = (t: Task) => [`- ${t.title}${t.issue ? ` (issue #${t.issue})` : ""}`, ...taskChecklist(ledger, t).filter((p) => p !== t.title).map((p) => `  - ${p}`)];
  const range = r?.start && r.head ? `${r.start}..${r.head}` : s.branch ? `<base>...${s.branch}` : "the PR's diff";
  const request = streamRequest(ledger, tasks);
  return [
    pre ? `# Blind review of stream ${stream}, before it merges` : `# Blind review of stream ${stream}`,
    "",
    ...(request ? ["## The owner's request (the authority: it wins over the goal below)", ...request.text.trim().split(LINE_BREAK).map((l) => `> ${l}`), ""] : []),
    "## Goal",
    ...tasks.flatMap(goal),
    "",
    "## The change",
    `- Diff: \`git diff ${range}\`${pr ? ` (PR #${pr.number}${pr.url ? `, ${pr.url}` : ""})` : ""}.`,
    dir
      ? `- Work in your own worktree, ${dir}, detached at ${r?.head?.slice(0, 10) ?? "the landed commit"}: install and run there, and nowhere else (not the project's checkout, no clone elsewhere).`
      : `- Orchid makes your worktree, detached at the ${pre ? "PR's head" : "landed commit"}, when you are registered: \`${cmd} agent register --role worker --kind reviewer --review ${stream}\`. Install and run there, and nowhere else.`,
    ...(pre ? ["- It changes a critical area, so its PR merges only after you pass it. Your findings go back to the stream as fixes, and its new head gets a fresh review."] : []),
    "",
    ...around,
    "## Your job",
    "Break it. Run the code with inputs it does not expect, follow the undo and error paths, and check every goal point against what the diff really does.",
    "Is the rule this diff changes made in one place? Search for every other place that makes the same judgment: two that disagree, shown by a command, are a finding; two that agree for now are a --flagged note.",
    // No --task: a reviewer's failing run is a finding, not the task's failed run (#636).
    `Run tests, builds and checks through the queue, \`${wrappedRun(cmd, "test", null)}\` (another kind in place of test as needed), started in the background: a bare test command leaves no record and is flagged.`,
    "Record each finding once you have reproduced it, and the verdict as soon as your checks finish: the review is what you recorded, and nothing optional comes before it. Leave the files you made where they are: Orchid saves and remakes this worktree itself, so a delete that needs the owner's yes only leaves them a question.",
    "Report only what you reproduced, each with the failure scenario and the exact command and output that shows it. Run these from your worktree: Orchid takes them as yours only there.",
    `  ${cmd} review finding ${stream} --title "<short>" --scenario "<what a user does and what goes wrong>" --evidence "<command and its output>" --relevance <kind> --impact "<one line>" --cause "<one line>"`,
    `--relevance: request (${request ? "the owner's request above" : "what was asked"} is not met), plan (the goal above is broken), security (a security defect): these are fixed. improvement (not asked for) or outside (functionality the request excludes or never asked for): the owner decides; they never hold the work. --cause names the root cause: findings naming the same one become one task.`,
    `Finish with \`${cmd} review done ${stream}\`; add \`--flagged "<note>"\` for each thing you noticed but did not report as a finding. Do not read the stream's notes, plans or handoffs: this review is blind on purpose.`,
  ].join("\n");
}

/**
 * How a finding relates to the authorized work (#623): it breaks the owner's request, the accepted
 * plan, or security (a correction, never optional), or it is an improvement or outside the request.
 */
export const FINDING_RELEVANCE = ["request", "plan", "security", "improvement", "outside"] as const;
export type FindingRelevance = (typeof FINDING_RELEVANCE)[number];

/** A correction to authorized work. A finding recorded before relevance existed counts as one. */
export const isCorrectionRelevance = (r: string | undefined) => r === undefined || r === "request" || r === "plan" || r === "security";

const MARKED = (task: string) => `task.correction:${task}`;

/** Whether a finding's task is a correction (the work is not done without it): by its relevance, or marked so by the orchestrator. */
export const isCorrection = (ledger: Ledger, taskId: string) => isCorrectionRelevance(findingEvidence(ledger, taskId)?.relevance) || markedCorrection(ledger, taskId);

/** The orchestrator marked this pre-merge finding a correction, whatever the reviewer's label (#623). */
export const markedCorrection = (ledger: Ledger, taskId: string) => !!ledger.getSetting(MARKED(taskId));

/** Most serious first: a finding that joins another gives the task the more serious relevance. */
const RELEVANCE_RANK: readonly string[] = ["security", "request", "plan", "improvement", "outside"];
const graver = (a: FindingRelevance | undefined, b: FindingRelevance): FindingRelevance => (a && RELEVANCE_RANK.indexOf(a) <= RELEVANCE_RANK.indexOf(b) ? a : b);

/** A live, non-spike stream's pre-merge review: the only place a correction is fixed without asking the owner. */
const fixesInStream = (ledger: Ledger, stream: string) => {
  const s = ledger.getStream(stream);
  return !!s && s.status !== "merged" && s.status !== "dropped" && !isSpikeStream(ledger, stream) && preMergeReview(ledger, stream) !== undefined;
};

/** A pre-merge correction waiting in the inbox goes to its stream as a ready fix, so the PR waits for it. */
function intoStream(ledger: Ledger, taskId: string, stream: string): void {
  const t = ledger.getTask(taskId);
  if (t?.status !== "inbox") return;
  assignStream(ledger, taskId, stream, (why) => {
    throw new Error(`Refused: ${why}.`);
  });
  ledger.updateTask(taskId, { status: "ready" });
}

/**
 * The orchestrator's second look at a pre-merge finding the reviewer called an improvement or
 * outside (#623): with the owner's request in view, it marks it a correction. It is fixed in its
 * stream like any correction, and the PR waits for it. Only before merge, in the stream reviewed.
 */
export function markCorrection(ledger: Ledger, taskId: string, by: string, root: string): Task {
  const e = findingEvidence(ledger, taskId);
  if (e?.when !== "before-merge") throw new Error(`${taskId} is not a pre-merge review finding; only those are marked corrections. After landing, recommend Promote instead.`);
  // Outside the request is extra scope: only the owner adds it (Promote), never a mark (#623).
  if (e.relevance === "outside") throw new Error(`${taskId} is outside the owner's request, so it is not a correction: making it stream work adds scope only the owner can add. Recommend Promote if it should be done.`);
  if (!fixesInStream(ledger, e.stream)) throw new Error(`Stream ${e.stream} is not before merge any more; recommend Promote on ${taskId} instead.`);
  ledger.transaction(() => {
    ledger.setSetting(MARKED(taskId), by);
    intoStream(ledger, taskId, e.stream);
    const r = preMergeReview(ledger, e.stream);
    if (r?.status === "done" && r.findings.includes(taskId)) save(ledger, { ...r, verdict: "issues" });
    ledger.logEvent("task.marked_correction", { task: taskId, stream: e.stream }, by);
  });
  roundNotice(ledger, root, e.stream, preMergeReview(ledger, e.stream)?.round ?? 1, savedPr(ledger, e.stream)?.number);
  return ledger.getTask(taskId)!;
}

const causeKey = (s: string) => s.toLowerCase().replace(/[`*_"'.,:;!?()]/g, "").replace(/\s+/g, " ").trim();

export interface FindingInput {
  title: string;
  scenario: string;
  evidence: string;
  relevance: string;
  /** Its practical impact, one line. */
  impact: string;
  /** Its root cause, one line: findings that name the same one are one task. */
  cause: string;
}

/** The owner's request the stream's work serves (#620), found up each task's parents, if it is a message they sent. */
function streamRequest(ledger: Ledger, tasks: Task[]): { ref: string; text: string } | undefined {
  for (const task of tasks) {
    const seen = new Set<string>();
    for (let t: Task | undefined = task; t && !seen.has(t.id); t = t.parent ? ledger.getTask(t.parent) : undefined) {
      seen.add(t.id);
      const req = ownerRequest(ledger, t.id);
      if (req) return req;
    }
  }
  return undefined;
}

/**
 * A finding the reviewer reproduced, through the one admission path (direction/admit.ts fileTask,
 * #623): the evidence rule, the parent's follow-up cap and what it serves. A correction is
 * admitted as finishing its parent's authorized work: before merge, a ready fix in the stream (the
 * PR waits for it); after landing, planned work. Anything else waits in the inbox for the owner and
 * never holds the PR. A finding whose root cause an open one already names joins that task.
 */
export function recordFinding(ledger: Ledger, stream: string, f: FindingInput, actor: string, by: ReviewBy | undefined, at: { root: string; config: OrchidConfig }): Task {
  // Only a review that waits takes findings: a done one (a pre-merge pass, say) is not reopened,
  // and no post-merge review is opened for a stream that has not landed.
  const r = activeReview(ledger, stream);
  if (r?.status !== "pending") throw new Error(`Stream ${stream} has no blind review waiting for findings${r ? ` (its ${r.when === "before-merge" ? "pre-merge " : ""}review is done)` : ""}.`);
  checkHead(r, by);
  if (!f.scenario.trim() || !f.evidence.trim()) throw new Error("A finding needs the failure scenario and the command and output that show it.");
  if (!(FINDING_RELEVANCE as readonly string[]).includes(f.relevance)) throw new Error(`A finding says how it relates to the owner's request: --relevance ${FINDING_RELEVANCE.join("|")}.`);
  if (!f.impact.trim() || !f.cause.trim()) throw new Error("A finding needs its practical impact (--impact) and its root cause (--cause), one line each.");
  const pre = r.when === "before-merge";
  const correction = isCorrectionRelevance(f.relevance);
  const cause = causeKey(f.cause);
  const found = { scenario: f.scenario, evidence: f.evidence, stream, head: r.head ?? null, relevance: f.relevance as FindingRelevance, impact: f.impact.trim(), cause: f.cause.trim(), ...(pre ? { when: "before-merge" as const, round: r.round ?? 1 } : {}) };
  const same = ledger.listTasks().find((t) => {
    const e = t.status !== "done" && t.status !== "dropped" ? findingEvidence(ledger, t.id) : undefined;
    return !!e && e.stream === stream && !!e.cause && causeKey(e.cause) === cause;
  });
  if (same) {
    const e = findingEvidence(ledger, same.id)!;
    // The same finding sent again (a reviewer that re-ran the command) is not a second finding: no copy, no event (#635).
    const repeat = (x: { scenario: string; evidence: string }) => x.scenario === f.scenario && x.evidence === f.evidence;
    const again = repeat(e) || (e.also ?? []).some(repeat);
    // The joined task takes the more serious relevance; a correction found before merge is fixed in the stream.
    const relevance = graver(e.relevance, f.relevance as FindingRelevance);
    ledger.transaction(() => {
      ledger.setSetting(evidenceKey(same.id), JSON.stringify({ ...e, relevance, also: again ? e.also : [...(e.also ?? []), { title: f.title, scenario: f.scenario, evidence: f.evidence }] }));
      if (pre && e.when === "before-merge" && isCorrectionRelevance(relevance) && fixesInStream(ledger, stream)) intoStream(ledger, same.id, stream);
    });
    save(ledger, { ...r, findings: [...new Set([...r.findings, same.id])] });
    // A repeat that made it a correction counts in the owner's round notice now (it tells once per change).
    if (again && pre && relevance !== e.relevance) roundNotice(ledger, at.root, stream, r.round ?? 1, savedPr(ledger, stream)?.number);
    if (again) return ledger.getTask(same.id)!;
    ledger.logEvent("stream.blind_finding", { stream, task: same.id, title: f.title, same_cause: true, ...(pre ? { before_merge: true } : {}), ...(by?.byOwner ? { by_owner: true } : {}) }, actor);
    if (pre) roundNotice(ledger, at.root, stream, r.round ?? 1, savedPr(ledger, stream)?.number);
    return ledger.getTask(same.id)!;
  }
  const prefix = pre ? `PRE-${stream}-` : `REV-${stream}-`;
  const id = `${prefix}${ledger.countTasksWithPrefix(prefix) + 1}`;
  const parent = ledger.streamTasks(stream)[0];
  // A spike stream takes no normal work (#136): a finding there goes to the inbox like an improvement.
  const live = pre && !isSpikeStream(ledger, stream);
  // One transaction with its evidence; a review's ref ("review:<stream>") asks git nothing, so no git runs under the lock.
  const filed = ledger.transaction(() => {
    const out = fileTask(ledger, {
      task: { id, title: f.title, status: live ? "ready" : "planned", lane: "fix", ...(live && correction ? { stream_id: stream } : {}), ...(parent ? { parent: parent.id } : {}) },
      by: { agent: true, id: actor },
      generated: true,
      serves: `bug:review:${stream}`,
      repro: f.evidence,
      observed: f.scenario,
      // Only before merge, in the stream under review, is a correction fixed without asking (#623).
      ...(correction && live ? { reviewed: { stream, head: r.head ?? null, cause } } : {}),
      followUpCap: at.config.followUpCap,
      ctx: { root: at.root, config: at.config },
    });
    if ("note" in out) throw new Error(out.note);
    ledger.setSetting(evidenceKey(id), JSON.stringify(found));
    return out;
  });
  save(ledger, { ...r, findings: [...r.findings, id] });
  ledger.logEvent("stream.blind_finding", { stream, task: id, title: f.title, relevance: f.relevance, status: filed.task.status, ...(pre ? { before_merge: true } : {}), ...(by?.byOwner ? { by_owner: true } : {}) }, actor);
  // From round 3 the owner hears of an unmet requirement or a security or critical defect when it is found (#623).
  if (pre) roundNotice(ledger, at.root, stream, r.round ?? 1, savedPr(ledger, stream)?.number);
  return filed.task;
}

/** What a finding's task carries: the reviewer's evidence, the head it was found on and, before merge, the review round. */
export interface FindingEvidence {
  scenario: string;
  evidence: string;
  /** How it relates to the authorized work, its practical impact and its root cause (#623); unset on older findings. */
  relevance?: FindingRelevance;
  impact?: string;
  cause?: string;
  /** Later findings that named the same root cause, joined to this task. */
  also?: { title: string; scenario: string; evidence: string }[];
  stream: string;
  head: string | null;
  when?: "before-merge";
  round?: number;
}

/** The evidence a finding's task carries, if it is one. */
export function findingEvidence(ledger: Ledger, taskId: string): FindingEvidence | undefined {
  try {
    return (JSON.parse(ledger.getSetting(evidenceKey(taskId)) ?? "null") as FindingEvidence | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** A fix the pre-merge review sent back to its stream: worked there, never filed as an issue. */
export const isPreMergeFix = (ledger: Ledger, taskId: string): boolean => findingEvidence(ledger, taskId)?.when === "before-merge";

/**
 * End the review the reviewer works on. `flagged` is what it noticed but did not report as a
 * finding; flagged with no findings is recorded as approved anyway (#107).
 */
export function finishBlindReview(ledger: Ledger, stream: string, actor: string, flagged: string[] = [], by?: ReviewBy): BlindReview {
  const past = preMergeReview(ledger, stream);
  const r = activeReview(ledger, stream) ?? (past?.status === "done" ? past : undefined);
  if (!r) throw new Error(`Stream ${stream} has no blind review to finish.`);
  checkHead(r, by);
  // One record per review: ending it again would count it twice and lose its notes (#709).
  if (r.status === "done") throw new Error(`The blind review of ${stream}${r.head ? ` at ${r.head.slice(0, 10)}` : ""} is already recorded (${r.verdict ?? "done"}, ${r.findings.length} finding(s)); nothing changed, and there is nothing left to do for it.`);
  const notes = flagged.map((x) => x.trim()).filter(Boolean);
  // Only a correction makes the verdict issues: an improvement waits in the inbox and holds nothing (#623).
  const verdict = r.findings.some((id) => isCorrection(ledger, id)) ? "issues" : "clean";
  const done: BlindReview = { ...r, status: "done", verdict, flagged: notes, flaggedApproved: verdict === "clean" && notes.length > 0, ...(by?.byOwner ? { byOwner: true } : {}) };
  save(ledger, done);
  ledger.logEvent(
    "stream.reviewed",
    { stream, blind: true, adversarial: true, verdict, findings: done.findings, commit: r.head ?? null, before_merge: r.when === "before-merge", flagged: notes, flagged_approved: done.flaggedApproved, by_owner: !!by?.byOwner },
    actor,
  );
  return done;
}

/** The evidence a finding carries, as lines for its issue body. */
export function evidenceLines(ledger: Ledger, taskId: string): string[] {
  const e = findingEvidence(ledger, taskId);
  if (!e) return [];
  const one = (x: { scenario: string; evidence: string }) => [`**Scenario:** ${x.scenario}`, "", "**Evidence:**", "```", x.evidence, "```"];
  return [
    "",
    `Found by the ${e.when === "before-merge" ? "pre-merge " : ""}blind review of stream ${e.stream}${e.head ? ` at ${e.head.slice(0, 10)}` : ""}.`,
    ...(e.cause ? ["", `**Root cause:** ${e.cause}`] : []),
    "",
    ...one(e),
    // Later findings that named the same root cause, each with its own evidence.
    ...(e.also ?? []).flatMap((x) => ["", `**Same cause:** ${x.title}`, "", ...one(x)]),
  ];
}
