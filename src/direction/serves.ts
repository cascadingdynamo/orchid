import type { Ledger, Task } from "../ledger/ledger.js";
import type { TaskStatus } from "../ledger/schema.js";
import { issueAuthor } from "../streams/verify.js";
import { evidenceIdentity, failureEvidence, type EvidenceContext } from "./evidence.js";
import { NEXT_RELEASE, getGoal } from "./goals.js";
import { getPurpose, shortPurpose } from "./purpose.js";
import { claimEvidence, noteFinding, PROMOTED_BY_OWNER, recordServes, relayedText, servesOf, type ServesKind, type ServesRecord } from "./record.js";

/**
 * Every task names what it serves (owner, 2026-12-05, after the first self-run "worked on the
 * wrong things": hardening for its own sake, findings from file-size sweeps, follow-ups it gave
 * itself). One of:
 *
 * - `goal:<name>`: a release goal the owner set (goals.ts);
 * - `request:<link>`: an owner request, linked to their Discord message or issue;
 * - `bug:<proof>`: an evidenced bug. When Orchid found it, it names a recorded failure: a failed
 *   run (`bug:run:<id>`), a bug class with real hits (`bug:bug#<n>`), or the command plus the
 *   wrong result it showed (--repro and --observed). Without one, the finding is recorded as a
 *   note for the weekly report, not as a task. Only real red CI on the stream's own work
 *   (evidence.ts) counts as proof; any other waits in the inbox for the owner.
 *
 * An agent's task without a valid `serves`, and every follow-up, waits in the inbox under Next
 * release until the owner promotes it. The owner adding a task is itself an owner request.
 */

export function parseServes(raw: string): { kind: ServesKind; ref: string } {
  const m = /^\s*(goal|request|bug)\s*:\s*(.+?)\s*$/i.exec(raw);
  if (!m) throw new Error(`--serves is goal:<release goal>, request:<link to the owner's message or issue>, or bug:<proof>. Got "${raw}".`);
  return { kind: m[1]!.toLowerCase() as ServesKind, ref: m[2]! };
}

const REQUEST_LINK = /^(https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/\S+|https?:\/\/\S+\/issues\/\d+|#\d+)$/;

export interface ServesInput {
  serves?: string;
  repro?: string;
  observed?: string;
}

export type ServesVerdict =
  /** `unproven`: a bug whose evidence is only the agent's word; the task waits in the inbox. */
  | { ok: true; record: ServesRecord; unproven?: boolean }
  /** Not valid: the task waits in Next release. `hint` says how to fix it. */
  | { ok: false; hint: string }
  /** A problem Orchid found with no reproduced failure: a note, not a task. */
  | { note: true; why: string };

/**
 * Whether `input` names something the task may serve, from an agent (`owner` false) or the owner.
 * An agent's bug proof is judged by the one evidence rule (evidence.ts failureEvidence) against
 * `ctx`; without `ctx` nothing an agent cites proves a failure.
 */
export function judgeServes(ledger: Ledger, input: ServesInput, owner: boolean, ctx?: EvidenceContext): ServesVerdict {
  if (!input.serves) return { ok: false, hint: "It names nothing it serves (--serves goal:<release goal>, request:<link>, or bug:<proof>)." };
  const { kind, ref } = parseServes(input.serves);
  if (kind === "goal") {
    const goal = getGoal(ledger, ref);
    if (!goal) return { ok: false, hint: `"${ref}" is not a release goal. Only the owner sets goals; propose one with orchid goal set "${ref}" (it becomes a question).` };
    return { ok: true, record: { kind, ref: goal.name } };
  }
  if (kind === "request") {
    if (owner) return { ok: true, record: { kind, ref } };
    if (!REQUEST_LINK.test(ref)) return { ok: false, hint: `An owner request links to their Discord message or issue (https://discord.com/channels/..., an issue URL, or #<n>). Got "${ref}".` };
    const problem = notTheOwners(ledger, ref);
    if (problem) return { ok: false, hint: problem };
    return { ok: true, record: { kind, ref } };
  }
  const evidence = { ...(input.repro ? { repro: input.repro } : {}), ...(input.observed ? { observed: input.observed } : {}) };
  if (owner) return { ok: true, record: { kind, ref, ...evidence } };
  const proof = failureEvidence(ledger, ctx, ref);
  if (proof.proven) {
    const r = proof.runs.at(-1)!;
    return { ok: true, record: { kind, ref, ...evidence, ...(input.repro ? {} : { repro: r.command }), ...(input.observed ? {} : { observed: proof.evidence }) } };
  }
  // A recorded failure the agent could have made (a local run), or a command and output it typed,
  // is a claim, not proof: the task waits in the inbox until the owner decides.
  if (proof.failed) return { ok: true, record: { kind, ref, ...evidence, ...(proof.repro && !input.repro ? { repro: proof.repro } : {}), ...(proof.observed && !input.observed ? { observed: proof.observed } : {}) }, unproven: true };
  if (input.repro?.trim() && input.observed?.trim()) return { ok: true, record: { kind, ref, ...evidence }, unproven: true };
  return { note: true, why: proof.why ? `${proof.why}; ${NEED_PROOF}` : NEED_PROOF };
}

const NEED_PROOF = "no reproduced failure attached: give bug:run:<id> (a failed run), bug:bug#<n> (a bug class with hits), or --repro <command> and --observed <the wrong result>";

/**
 * Why a request link does not show the owner asked, or undefined when it does. An issue counts
 * when the sync saw the owner file it; a Discord message when it is one the owner sent Orchid
 * (relayed messages are kept as `relay:<id>`, and the bot relays only the owner's). A lookup that
 * cannot tell sends the task to the inbox, never to ready.
 */
function notTheOwners(ledger: Ledger, ref: string): string | undefined {
  const issue = /(?:^#|\/issues\/)(\d+)$/.exec(ref);
  if (issue) {
    const who = issueAuthor(ledger, Number(issue[1]));
    return who === "owner" ? undefined : `Issue #${issue[1]} is ${who === "unknown" ? "not one Orchid has seen the owner file" : "not the owner's"}, so it is not an owner request.`;
  }
  if (relayedText(ledger, ref) !== undefined) return undefined;
  return "That Discord message is not one the owner sent Orchid, so it is not an owner request.";
}

export interface Admission {
  status: TaskStatus;
  milestone?: string;
  /** Set when the task serves something valid. */
  record?: ServesRecord;
  /** Why it waits in Next release, for the agent. */
  hint?: string;
  /** Set when the finding becomes a note instead of a task. */
  note?: string;
  /** Set when a follow-up went straight to planned work for the goal its parent serves (#286 D2). */
  admitted?: Admitted;
}

/** A follow-up admitted to planned work: the goal, the parent, and the failure that proves it. */
export interface Admitted {
  /** What the parent serves, for people: the release goal's name, or the owner's request. */
  goal: string;
  /** The milestone the admitted task takes: the goal's, or the parent's for a request. */
  milestone?: string;
  parent: string;
  /** The recorded failure in the parent's work, for people: "`npm test` failed on 1a2b3c4 (run #42)". */
  evidence: string;
  /** The runs that prove it, for people and the event. */
  runs: number[];
  /** What they are evidence of (evidence.ts evidenceIdentity): each admits this task and no other (record.ts claimEvidence). */
  claims: string[];
  /** The parent's stream: an admitted follow-up is worked there, where the failure is. */
  stream: string;
}

/**
 * What admission reads about the task being admitted (#286 D2): its kind, what it serves, the
 * parent it follows up, and the stream it is filed in. `task add` works each out in full before it
 * asks (the kind included, a roadmap "Foundation:" section making it a foundation), and they are
 * frozen after admission.
 */
export interface AdmissionFacts {
  kind: string;
  serves: ServesRecord;
  parent: string;
  /** The stream it was filed in (--stream, or the one owning its --area), if any. */
  stream?: string | null;
  /**
   * Set only by the blind review's finding (blind-review.ts recordFinding), which only the reviewer
   * Orchid registered for `stream`, or the owner, can record: its reproduction is the proof, and
   * the head and named root cause are what it claims (#623).
   */
  reviewed?: { stream: string; head: string | null; cause: string };
}

/**
 * The fields of an admitted task that only the owner changes after admission (#286 D2, #317): the
 * facts admissionFor reads (kind, serves, parent, stream; a guard test holds this), and those
 * admission set or the kind is worked out from (milestone, roadmap_ref). Each path that changes one
 * asks record.ts admittedLock inside the same write transaction as its write: `task kind` and the
 * spike switch through spike.ts kindLockReason, `task update` for milestone and roadmap_ref,
 * recordServes for serves, record.ts assignStream (record.ts streamLock) for stream; no command
 * changes parent.
 *
 * Orchid's own bookkeeping may still move these, as before admission: a landed revert or a
 * regression puts the task back to planned with no stream (landed.ts, verify.ts), and the stream is
 * frozen only while it has one, so it may start again in a new stream. The GitHub
 * issue sync (github/issues.ts) takes a linked issue's title and milestone from GitHub; it is
 * trusted as the owner, since only the owner (and collaborators they chose) can edit the repo's
 * issues, and an agent's sandbox has no GitHub login to do it with.
 */
export const FROZEN_AFTER_ADMISSION = ["kind", "serves", "parent", "stream", "milestone", "roadmap_ref"] as const;

/** The question that pauses a parent with too many follow-ups (admit.ts followUpCap). */
export const followUpsTag = (parentId: string) => `followups:${parentId}`;

/**
 * Whether a follow-up fixes a proven failure in its parent's own approved work (#286 D2), and so
 * goes straight to planned work. All of these must hold; the agent's word (its lane, its title, a
 * cited goal, a command it chose to run, a local run of any kind) counts for none of them:
 *
 * - it serves a recorded failure (`bug:run:<id>`, or `bug:bug#<n>` through a hit from such a run)
 *   that proves a failure in the parent's stream by the one evidence rule (evidence.ts
 *   failureEvidence: real red CI on the stream's own work, read from the forge, not flaky);
 * - the parent serves a release goal the owner accepted, and has a stream;
 * - the parent is not done, or is done in a stream that has not landed (merged or dropped), so the
 *   fix finishes the work already approved rather than starting new work;
 * - the owner is not reviewing the parent's follow-ups (the cap question is not open);
 * - it is ordinary work (kind normal), not a spike or a foundation;
 * - it is filed in the parent's stream, or in none (it then goes there).
 *
 * And one piece of evidence, a stream's red commit, admits one follow-up (admitAgentTask claims it). Unrelated
 * maintenance, features and scope expansion fail these tests and wait for Promote. `why` says
 * which, where the agent can act on it.
 */
export function admissionFor(ledger: Ledger, ctx: EvidenceContext, facts: AdmissionFacts): { admitted?: Admitted; why?: string } {
  if (facts.kind !== "normal" || facts.serves.kind !== "bug") return {};
  const parent = ledger.getTask(facts.parent);
  if (!parent || parent.status === "dropped" || !parent.stream_id) return {};
  const from = facts.reviewed ? authorityOf(ledger, parent) : servesOf(ledger, parent.id);
  const goal = from?.kind === "goal" ? getGoal(ledger, from.ref) : undefined;
  // A blind review's correction also finishes work the owner asked for directly (#623).
  const request = !goal && facts.reviewed && from?.kind === "request" ? from : undefined;
  if (!goal && !request) return {};
  const stream = ledger.getStream(parent.stream_id);
  if (parent.status === "done" && (!stream || stream.status === "merged" || stream.status === "dropped")) return {};
  // A review's correction is fixed without asking only before merge, inside the stream under review (#623).
  if (facts.reviewed && (facts.reviewed.stream !== parent.stream_id || !stream || stream.status === "merged" || stream.status === "dropped")) return {};
  const review = ledger.listQuestions("open").find((q) => q.agent_id === followUpsTag(parent.id));
  if (review) return { why: `the owner is reviewing ${parent.id}'s follow-ups (question #${review.id})` };
  if (facts.stream && facts.stream !== parent.stream_id) return { why: `it is filed in stream ${facts.stream}, not ${parent.id}'s stream ${parent.stream_id}` };
  const milestone = goal?.name ?? parent.milestone ?? undefined;
  if (facts.reviewed) {
    const r = facts.reviewed;
    return { admitted: { goal: goal?.name ?? describeServes(request!), ...(milestone ? { milestone } : {}), parent: parent.id, evidence: `reproduced by the blind review of ${r.stream}`, runs: [], claims: [`finding:${r.stream}:${r.head ?? ""}:${r.cause}`], stream: parent.stream_id } };
  }
  const proof = failureEvidence(ledger, ctx, facts.serves.ref, parent.stream_id);
  if (!proof.proven) return proof.why ? { why: proof.why } : {};
  return { admitted: { goal: goal!.name, milestone: goal!.name, parent: parent.id, evidence: proof.evidence, runs: proof.runs.map((r) => r.id), claims: [...new Set(proof.runs.map(evidenceIdentity))], stream: parent.stream_id } };
}

/** What authorizes a correction's parent: the nearest task up its parents that serves a goal or a request, not a bug (#623). */
function authorityOf(ledger: Ledger, task: Task): ServesRecord | undefined {
  const seen = new Set<string>();
  for (let t: Task | undefined = task; t && !seen.has(t.id); t = t.parent ? ledger.getTask(t.parent) : undefined) {
    seen.add(t.id);
    const rec = taskServes(ledger, t);
    if (rec && rec.kind !== "bug") return rec;
  }
  return undefined;
}

/**
 * Where an agent's new task goes. `wanted` is the status it would have had (planned for roadmap
 * work, else inbox, or what it asked for). Follow-ups and tasks that serve nothing valid wait in
 * the inbox under Next release; a bug without a reproduced failure is a note.
 *
 * One kind of follow-up is admitted straight to planned work, in its parent's goal (#286 D2): one
 * that fixes a proven failure in its parent's approved work (admissionFor), on evidence that admitted
 * no other task. The owner approved that goal and the parent's work, so finishing it lies within
 * that approval. Citing a parent, or calling itself a fix, is not enough: anything else still
 * waits for Promote. `kind` is the task's final kind, worked out before this is asked; with
 * `hold` (Idle) nothing is admitted and no run is claimed; with `dry` nothing is claimed.
 */
export function admitAgentTask(ledger: Ledger, ctx: EvidenceContext, input: ServesInput & { task: string; wanted: TaskStatus; milestone?: string; parent?: string; kind: string; stream?: string | null; hold?: boolean; reviewed?: AdmissionFacts["reviewed"]; /** Judge only: claim nothing (fileTask's look before its transaction). */ dry?: boolean }): Admission {
  const verdict = judgeServes(ledger, input, false, ctx);
  if ("note" in verdict) return { status: "inbox", note: verdict.why };
  if (!verdict.ok) return { status: "inbox", milestone: NEXT_RELEASE, hint: verdict.hint };
  // A blind review's reproduction of a correction is judged below as its proof, against its parent's work.
  if (verdict.unproven && !(input.reviewed && input.parent)) return { status: "inbox", milestone: NEXT_RELEASE, record: verdict.record, hint: `A command and output, or a run in an agent's shell, are not proof of a failure: the owner decides, or real red CI on the stream's own work (orchid ci sync, then --serves bug:run:<id>) shows it.` };
  if (input.parent) {
    const wait = (why?: string): Admission => ({ status: "inbox", milestone: NEXT_RELEASE, record: verdict.record, hint: `Follow-ups wait in Next release until the owner promotes them.${why ? ` Not admitted: ${why}.` : ""}` });
    if (input.hold) return wait();
    const { admitted, why } = admissionFor(ledger, ctx, { kind: input.kind, serves: verdict.record, parent: input.parent, stream: input.stream, reviewed: input.reviewed });
    if (!admitted) return wait(why);
    const taken = input.dry ? undefined : claimEvidence(ledger, admitted.claims, input.task);
    if (taken) return wait(taken);
    // A pre-merge correction is worked at once in its live stream (`wanted` ready); any other admitted work is planned.
    return { status: input.reviewed ? input.wanted : "planned", milestone: admitted.milestone, record: verdict.record, admitted };
  }
  return { status: input.wanted, milestone: input.milestone ?? (verdict.record.kind === "goal" ? verdict.record.ref : undefined), record: verdict.record };
}

/** File an agent's finding as a note (the evidence rule). */
export function noteAgentFinding(ledger: Ledger, title: string, actor: string, why: string): string {
  noteFinding(ledger, { by: actor, text: title, why, source: "agent" });
  return `Recorded as a note, not a task: ${why}. Notes go in the weekly report.`;
}

/** The owner promoted a task: if it named nothing it serves, it now serves the owner's request. */
export function markPromoted(ledger: Ledger, taskId: string, via: string): void {
  if (servesOf(ledger, taskId)) return;
  recordServes(ledger, taskId, { kind: "request", ref: `${PROMOTED_BY_OWNER} (${via})` }, "owner");
}

// ---- why this, why now ------------------------------------------------------------------------

/** One task's reason, for people: "release goal M2", "owner request #12", "added by the owner", "bug failed run #42 (exit 1)". */
export function describeServes(rec: ServesRecord): string {
  if (rec.kind === "goal") return `release goal ${rec.ref}`;
  if (rec.kind === "request") return REQUEST_LINK.test(rec.ref) ? `owner request ${rec.ref}` : rec.ref;
  const shown = /^run:(\d+)$/.exec(rec.ref) ? `failed run #${rec.ref.slice(4)}` : rec.ref;
  return `bug ${shown}${rec.observed ? ` (${rec.observed.slice(0, 80)})` : ""}`;
}

/** What a task serves: its record, else what its origin says (an issue it came from is the owner's request). */
export function taskServes(ledger: Ledger, task: Task): ServesRecord | undefined {
  return servesOf(ledger, task.id) ?? (task.issue ? { kind: "request", ref: `#${task.issue}` } : undefined);
}

/**
 * The line every stream's forum post and its first #orchestrator mention open with (#86), so
 * work on the wrong thing is caught in seconds: the chain from a task to what it serves, and on
 * to the project's purpose (short) when it serves a release goal. One chain per distinct reason.
 */
export function whyLine(ledger: Ledger, streamId: string): string {
  const stream = ledger.getStream(streamId);
  const purpose = getPurpose(ledger);
  const toPurpose = purpose ? ` → purpose: ${shortPurpose(purpose)}` : "";
  const chains = new Map<string, string>();
  for (const t of ledger.streamTasks(streamId).filter((x) => x.status !== "dropped")) {
    const rec = taskServes(ledger, t);
    if (!rec) continue;
    const reason = describeServes(rec);
    if (!chains.has(reason)) chains.set(reason, `${t.title} → ${reason}${rec.kind === "goal" ? toPurpose : ""}`);
  }
  if (!chains.size && stream?.milestone && getGoal(ledger, stream.milestone)) chains.set("goal", `release goal ${getGoal(ledger, stream.milestone)!.name}${toPurpose}`);
  const list = [...chains.values()];
  const named = list.slice(0, 2).join("; ") + (list.length > 2 ? `; and ${list.length - 2} more` : "");
  return `Why this, why now: ${named || "nothing recorded."}`;
}
