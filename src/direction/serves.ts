import { bugHits, getBug, isFlaky } from "../bugs/bugs.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Run, Task } from "../ledger/ledger.js";
import type { TaskStatus } from "../ledger/schema.js";
import { issueAuthor } from "../streams/verify.js";
import { NEXT_RELEASE, getGoal } from "./goals.js";
import { getPurpose, shortPurpose } from "./purpose.js";
import { noteFinding, recordServes, servesOf, type ServesKind, type ServesRecord } from "./record.js";

/**
 * Every task names what it serves (owner, 2026-12-05, after the first self-run "worked on the
 * wrong things": hardening for its own sake, findings from file-size sweeps, follow-ups it gave
 * itself). One of:
 *
 * - `goal:<name>`: a release goal the owner set (goals.ts);
 * - `request:<link>`: an owner request, linked to their Discord message or issue;
 * - `bug:<proof>`: an evidenced bug. When Orchid found it, the proof is a reproduced failure: a
 *   failed `orchid run` (`bug:run:<id>`), a bug class with real hits (`bug:bug#<n>`), or the
 *   command plus the wrong result it showed (--repro and --observed). Without one, the finding is
 *   recorded as a note for the weekly report, not as a task.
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

/** Whether `input` names something the task may serve, from an agent (`owner` false) or the owner. */
export function judgeServes(ledger: Ledger, input: ServesInput, owner: boolean): ServesVerdict {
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
  const proof = bugProof(ledger, ref);
  if (proof.ok) return { ok: true, record: { kind, ref, ...evidence, ...(proof.repro && !input.repro ? { repro: proof.repro } : {}), ...(proof.observed && !input.observed ? { observed: proof.observed } : {}) } };
  // A command and an output the agent typed are a claim, not proof: the task waits until the
  // failure is recorded (`orchid run`) or a fresh verifier reproduces it.
  if (input.repro?.trim() && input.observed?.trim()) return { ok: true, record: { kind, ref, ...evidence }, unproven: true };
  return { note: true, why: proof.why };
}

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
  const msg = /\/channels\/[^/]+\/(\d+)\/(\d+)/.exec(ref);
  const relayed = msg ? ledger.getSetting(`relay:${msg[2]}`) : undefined;
  if (relayed && JSON.parse(relayed).channelId === msg![1]) return undefined;
  return "That Discord message is not one the owner sent Orchid, so it is not an owner request.";
}

/** What a bug's proof reference shows, checked against the ledger. */
function bugProof(ledger: Ledger, ref: string): { ok: true; repro?: string; observed?: string } | { ok: false; why: string } {
  const NEED = "no reproduced failure attached: give bug:run:<id> (a failed orchid run), bug:bug#<n> (a bug class with hits), or --repro <command> and --observed <the wrong result>";
  const run = /^run:(\d+)$/.exec(ref);
  if (run) {
    const r = ledger.getRun(Number(run[1]));
    if (!r) return { ok: false, why: `run ${run[1]} does not exist; ${NEED}` };
    if (r.exit_code === null || r.exit_code === 0) return { ok: false, why: `run ${run[1]} did not fail (exit ${r.exit_code ?? "unfinished"}); ${NEED}` };
    return { ok: true, repro: r.command, observed: `exit ${r.exit_code}${r.log_path ? `, log ${r.log_path}` : ""}` };
  }
  const bug = /^bug#(\d+)$/.exec(ref);
  if (bug) {
    const b = getBug(ledger, Number(bug[1]));
    // An agent's own report (`orchid bug`) is its word; hits from runs and CI are evidence.
    const hits = b ? bugHits(ledger, b.id).filter((h) => !h.flaky && (h.run_id !== null || h.source !== "agent")) : [];
    if (!b || !hits.length) return { ok: false, why: `bug #${bug[1]} has no real hits; ${NEED}` };
    return { ok: true, observed: `${hits.length} hit(s): ${(b.sample ?? b.title).slice(0, 200)}` };
  }
  return { ok: false, why: NEED };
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
  goal: string;
  parent: string;
  /** The recorded failure in the parent's work, for people: "`npm test` failed on 1a2b3c4 (run #42)". */
  evidence: string;
}

/** The project's own checks: what the owner configured, which a run must be to prove a failure. */
export type ProjectChecks = Pick<OrchidConfig, "release" | "jobKinds">;

/**
 * Whether a failed run is evidence the agent could not have made up (#286 D2). An agent picks
 * any command for `orchid run`, so `orchid run test -- false` proves nothing. A run counts when:
 *
 * - Orchid made it itself (a `ci` run read from the forge, or an `orchid check`: neither has a
 *   log, which every `orchid run` has), or it ran one of the project's configured checks
 *   (`release.checks`, or a command of the test kind exactly as configured, such as `npm test`);
 * - the tree had no uncommitted changes, on a known commit;
 * - it is not flaky (the same command on that commit has not also passed).
 */
export function provesFailure(ledger: Ledger, checks: ProjectChecks, r: Run): boolean {
  if (r.exit_code === null || r.exit_code === 0 || r.clean !== 1 || !r.commit_sha) return false;
  const command = r.command.trim();
  const system = (r.kind === "ci" || r.kind === "check") && r.log_path === null;
  const configured = checks.release.checks.some((c) => c.trim() === command) || (r.kind === "test" && (checks.jobKinds.test?.patterns ?? []).includes(command));
  return (system || configured) && !isFlaky(ledger, r);
}

/** A failed run for people: "`npm test` failed on 1a2b3c4 (run #42)", or "CI failed on ..." for the forge's checks. */
export function describeFailure(r: Run): string {
  const what = r.kind === "ci" && r.log_path === null ? "CI" : `\`${r.command.trim()}\``;
  return `${what} failed on ${r.commit_sha ? r.commit_sha.slice(0, 7) : "an unknown commit"} (run #${r.id})`;
}

/**
 * Whether a follow-up fixes a proven failure in its parent's own approved work (#286 D2), and so
 * goes straight to planned work. All of these must hold; the agent's word (its lane, its title, a
 * cited goal, a command it chose to run) counts for none of them:
 *
 * - it serves a recorded failure (`bug:run:<id>`, or `bug:bug#<n>` through a hit from such a run)
 *   that proves something (provesFailure: Orchid's own check, or a configured project check, on a
 *   clean tree, not flaky), and that failure belongs to the parent: the run is on the parent task,
 *   or on the parent's stream;
 * - the parent serves a release goal the owner accepted;
 * - the parent is not done, or is done in a stream that has not landed (merged or dropped), so the
 *   fix finishes the work already approved rather than starting new work;
 * - it is ordinary work (kind normal), not a spike or a foundation.
 *
 * Unrelated maintenance, features and scope expansion fail the first test and wait for Promote.
 */
function admissionFor(ledger: Ledger, checks: ProjectChecks, record: ServesRecord, parentId: string, kind: string): Admitted | undefined {
  if (kind !== "normal" || record.kind !== "bug") return undefined;
  const parent = ledger.getTask(parentId);
  if (!parent || parent.status === "dropped") return undefined;
  const from = servesOf(ledger, parent.id);
  const goal = from?.kind === "goal" ? getGoal(ledger, from.ref) : undefined;
  if (!goal) return undefined;
  const stream = parent.stream_id ? ledger.getStream(parent.stream_id) : undefined;
  if (parent.status === "done" && (!stream || stream.status === "merged" || stream.status === "dropped")) return undefined;
  const ours = (at: { task_id: string | null; stream_id: string | null }) => at.task_id === parent.id || (!!parent.stream_id && at.stream_id === parent.stream_id);
  const proof = (id: number | null) => {
    const r = id === null ? undefined : ledger.getRun(id);
    return r && ours(r) && provesFailure(ledger, checks, r) ? r : undefined;
  };
  const run = /^run:(\d+)$/.exec(record.ref);
  if (run) {
    const r = proof(Number(run[1]));
    return r ? { goal: goal.name, parent: parent.id, evidence: describeFailure(r) } : undefined;
  }
  const bug = /^bug#(\d+)$/.exec(record.ref);
  if (bug) {
    // Only hits from a run that proves a failure count: an agent's report, an owner's note with no
    // run, and an ad-hoc command's failure do not.
    const runs = bugHits(ledger, Number(bug[1])).flatMap((h) => (h.flaky ? [] : (proof(h.run_id) ?? [])));
    if (!runs.length) return undefined;
    return { goal: goal.name, parent: parent.id, evidence: `bug #${bug[1]}, ${runs.length} hit${runs.length === 1 ? "" : "s"}: ${describeFailure(runs.at(-1)!)}` };
  }
  return undefined;
}

/**
 * Where an agent's new task goes. `wanted` is the status it would have had (planned for roadmap
 * work, else inbox, or what it asked for). Follow-ups and tasks that serve nothing valid wait in
 * the inbox under Next release; a bug without a reproduced failure is a note.
 *
 * One kind of follow-up is admitted straight to planned work, in its parent's goal (#286 D2): one
 * that fixes a proven failure in its parent's approved work (admissionFor). The owner approved
 * that goal and the parent's work, so finishing it lies within that approval. Citing a parent,
 * or calling itself a fix, is not enough: anything else still waits for Promote.
 */
export function admitAgentTask(ledger: Ledger, checks: ProjectChecks, input: ServesInput & { wanted: TaskStatus; milestone?: string; followUp: boolean; parent?: string; kind?: string }): Admission {
  const verdict = judgeServes(ledger, input, false);
  if ("note" in verdict) return { status: "inbox", note: verdict.why };
  if (!verdict.ok) return { status: "inbox", milestone: NEXT_RELEASE, hint: verdict.hint };
  if (verdict.unproven) return { status: "inbox", milestone: NEXT_RELEASE, record: verdict.record, hint: `A typed command and output are not proof: run it with orchid run (then --serves bug:run:<id>), or the verifier reproduces it.` };
  const admitted = input.followUp && input.parent ? admissionFor(ledger, checks, verdict.record, input.parent, input.kind ?? "normal") : undefined;
  if (admitted) return { status: "planned", milestone: admitted.goal, record: verdict.record, admitted };
  if (input.followUp) return { status: "inbox", milestone: NEXT_RELEASE, record: verdict.record, hint: "Follow-ups wait in Next release until the owner promotes them." };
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
  recordServes(ledger, taskId, { kind: "request", ref: `promoted by the owner (${via})` }, "owner");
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
  for (const t of ledger.listTasks().filter((x) => x.stream_id === streamId && x.status !== "dropped")) {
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
