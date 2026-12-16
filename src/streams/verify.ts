import { redactSecrets } from "../ledger/redact.js";
import type { CiFailure } from "../github/ci.js";
import { ownerAnswered } from "../authority/index.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import type { Ledger, Question, Task } from "../ledger/ledger.js";
import { askOwnerOverride } from "../ledger/override.js";
import { servesOf } from "../direction/record.js";
import { isGeneratedId } from "../ledger/task-ids.js";
import { isSpikeTask } from "./spike.js";
import { objectiveOf, uncovered } from "./checklist.js";
import { forgetVerification, verification, verifiedKey, workState, type Verification } from "./work-state.js";
import { LINE_BREAK } from "../text/lines.js";

export { issueChecklist, taskChecklist } from "./checklist.js";

/**
 * Issue verification by a fresh agent (the orchid:verifier subagent, never the task's implementer):
 * - intake: before an issue's task is made ready, the verifier reproduces the issue and records
 *   the proof (a failing test, or a command and its wrong output). One it cannot reproduce is
 *   labelled `orchid:cant-reproduce` and not worked, except when the owner filed it: then the owner
 *   is asked, since the owner's issues are never dropped.
 * - close: before the issue closes, its body is split into a checklist; the verifier re-runs the
 *   proof on the default branch and checks each point. Anything unchecked keeps the issue open,
 *   with one comment listing what is left.
 * - after: the reproducing test stays in the suite; when CI on the default branch fails in it,
 *   the issue reopens and the task is planned again.
 */

export const CANT_REPRODUCE_LABEL = "orchid:cant-reproduce";

export interface Reproduction {
  /** The command that shows the problem, or the test that fails because of it. */
  command: string;
  /** What it printed that is wrong. */
  output: string;
  /** The reproducing test (file or name), kept in the suite; CI failing in it reopens the issue. */
  test?: string;
  actor: string;
  at: string;
}

const reproKey = (task: string) => `task.repro:${task}`;
const cantKey = (task: string) => `task.cantrepro:${task}`;
export const reproTag = (task: string) => `repro:${task}`;

function parse<T>(raw: string | undefined | null): T | undefined {
  try {
    return (JSON.parse(raw ?? "null") as T | null) ?? undefined;
  } catch {
    return undefined;
  }
}

export function reproduction(ledger: Ledger, taskId: string): Reproduction | undefined {
  return parse<Reproduction>(ledger.getSetting(reproKey(taskId)));
}

/**
 * Whether a task is a bug fix: its issue is labelled `bug`, it is in the fix lane, or it serves an
 * evidenced bug. Only a bug has a failure to reproduce; a feature has nothing to show failing.
 */
export function isBugTask(ledger: Ledger, task: Task): boolean {
  if (task.lane === "fix") return true;
  const labels = parse<string[]>(task.issue ? ledger.getSetting(`github.labels:${task.issue}`) : undefined) ?? [];
  if (labels.some((l) => l.toLowerCase() === "bug" || l.toLowerCase() === "kind:bug" || l.toLowerCase() === "lane:fix")) return true;
  return servesOf(ledger, task.id)?.kind === "bug";
}

/** Whether the task is a bug from an issue and still needs the verifier to reproduce it. */
export function needsReproduction(ledger: Ledger, task: Task): boolean {
  return !!task.issue && isBugTask(ledger, task) && !reproduction(ledger, task.id) && !ledger.getSetting(cantKey(task.id));
}

type Who = { id: string; agent?: string; session?: string; kind?: string };

const checkKey = (agent: string) => `check.agent:${agent}`;

/**
 * A checking agent's binding (#415, #433): written only by `orchid agent register --reproduce
 * <task>` or `--verify <task>`, in the command that makes its worktree (repro-<task> or
 * verify-<task>, src/git/check-worktree.ts). No command sets it otherwise, and `--kind reviewer`
 * alone never makes one. It holds while the agent's row still has that task and that worktree.
 */
interface CheckBinding {
  task: string;
  as: "reproduce" | "verify";
  worktree: string;
}

/** Bind `agent`, just registered with --reproduce or --verify, to `task` and the worktree Orchid made for it. */
export function bindChecker(ledger: Ledger, agent: string, task: string, as: CheckBinding["as"]): void {
  const row = ledger.getAgent(agent);
  if (!row?.worktree_path || row.task_id !== task) throw new Error(`${agent} is not registered for ${task} in a worktree Orchid made.`);
  ledger.setSetting(checkKey(agent), JSON.stringify({ task, as, worktree: row.worktree_path } satisfies CheckBinding));
}

/**
 * Whether `agent` is a checking agent Orchid registered for `task` (--reproduce or --verify), its
 * row unchanged since: the one fact every Maintenance start site and every check record asks.
 */
export function isCheckerFor(ledger: Ledger, agent: string | null | undefined, task: string | null | undefined): boolean {
  return !!checkerAs(ledger, agent, task);
}

/** What `agent` was registered to do for `task` (reproduce or verify), when it is a checking agent Orchid registered for it. */
function checkerAs(ledger: Ledger, agent: string | null | undefined, task: string | null | undefined): CheckBinding["as"] | undefined {
  if (!agent || !task) return undefined;
  let b: Partial<CheckBinding> | null;
  try {
    b = JSON.parse(ledger.getSetting(checkKey(agent)) ?? "null") as Partial<CheckBinding> | null;
  } catch {
    return undefined;
  }
  const row = ledger.getAgent(agent);
  const holds = !!b && !!row && b.task === task && row.task_id === task && !!b.worktree && row.worktree_path === b.worktree && row.kind === "reviewer";
  return holds && (b!.as === "reproduce" || b!.as === "verify") ? b!.as : undefined;
}

/**
 * Why `who` may not record a check result for `task`, or undefined when it may (#433): the one rule
 * for every check result, a reproduction, that it does not reproduce, and a verification. Only the
 * owner, or a checking agent Orchid registered for this task to do this check (`--reproduce` for
 * the first two, `--verify` for the last), and never one that worked on the task. The orchestrator
 * and every other agent are refused, so no result is made up by the one who wants the work to move.
 */
export function checkRecorderProblem(ledger: Ledger, task: Task, who: Who, check: CheckBinding["as"]): string | undefined {
  if (who.kind !== "owner" && checkerAs(ledger, who.agent, task.id) !== check) {
    const what = check === "reproduce" ? "whether it reproduces" : "its verification";
    return `Only you or a checking agent Orchid registered for ${task.id} (\`orchid agent register --role worker --${check} ${task.id}\`) records ${what}; ${who.agent ?? who.id} is not one.`;
  }
  return independenceProblem(ledger, task, who);
}

/** The one place a check result is written: after checkRecorderProblem lets `who` record it (a test keeps it so). */
function writeCheckRecord(ledger: Ledger, task: Task, who: Who, check: CheckBinding["as"], key: string, value: string): void {
  const problem = checkRecorderProblem(ledger, task, who, check);
  if (problem) throw new Error(problem);
  ledger.setSetting(key, value);
}

/**
 * Why `who` may not check `task` (reproduce it or verify it), or undefined when it may: the agent
 * or session of anyone who worked on it is never its verifier. Who worked on it: the task's
 * owner, the agents registered for it (less its own checking agents, which only check it), and
 * the implementers of its stream.
 */
export function independenceProblem(ledger: Ledger, task: Task, who: Who): string | undefined {
  // A worker is judged by the agent the ledger names for its session, never by where it runs: one it cannot name could be anyone.
  if (who.kind === "worker" && !who.agent) return `Orchid cannot tell which agent you are (no ledger agent has session ${who.session ?? "?"}), so it cannot check you did not work on ${task.id}. Verify as a registered agent the orchestrator started (orchid agent start).`;
  const workers = ledger
    .listAgents()
    .filter((a) => a.id === task.owner_agent || (a.task_id === task.id && !isCheckerFor(ledger, a.id, task.id)) || (!!task.stream_id && a.stream_id === task.stream_id && a.kind === "implementer"));
  const ids = new Set([task.owner_agent, ...workers.map((a) => a.id)].filter((x): x is string => !!x));
  const sessions = new Set(workers.map((a) => a.session_id).filter((x): x is string => !!x));
  const me = [who.id, who.agent].filter((x): x is string => !!x);
  if (me.some((x) => ids.has(x)) || (who.session && (sessions.has(who.session) || ids.has(who.session)))) {
    return `${who.agent ?? who.id} worked on ${task.id}; a fresh verifier (another agent and session) checks it.`;
  }
  return undefined;
}

export function recordReproduction(ledger: Ledger, task: Task, r: Omit<Reproduction, "at">, who: Who): Reproduction {
  const full = { ...r, command: redactSecrets(r.command), output: redactSecrets(r.output), at: new Date().toISOString() };
  writeCheckRecord(ledger, task, who, "reproduce", reproKey(task.id), JSON.stringify(full));
  ledger.logEvent("task.reproduced", { task: task.id, issue: task.issue, command: redactSecrets(r.command), test: r.test ?? null }, r.actor);
  return full;
}

/**
 * The verifier could not reproduce the issue. Someone else's issue: the task is dropped and the
 * sync labels it `orchid:cant-reproduce` with one comment saying why. The owner's: the task is
 * blocked and the owner is asked what to do; it is never dropped.
 */
export function recordCantReproduce(ledger: Ledger, task: Task, why: string, actor: string, ownerFiled: boolean, who: Who): { dropped: boolean; question?: number } {
  // An issue whose author Orchid cannot tell is not the owner's, but it is said so, not dropped quietly.
  const author = task.issue ? issueAuthor(ledger, task.issue) : "unknown";
  writeCheckRecord(ledger, task, who, "reproduce", cantKey(task.id), JSON.stringify({ why, actor, at: new Date().toISOString(), ownerFiled, author }));
  ledger.logEvent("task.cant_reproduce", { task: task.id, issue: task.issue, why, ownerFiled, author }, actor);
  if (ownerFiled) {
    const q = ledger.askQuestion({
      agent_id: reproTag(task.id),
      kind: "choose",
      text: `The verifier could not reproduce issue #${task.issue} (${task.title}): ${why}`,
      // An outcome Orchid carries out is recommended; adding detail stays the owner's option (#285 F4).
      options: ["Re-plan from the finding", "Work on it anyway", "Drop it", "I'll add detail to the issue"],
      recommend: "Re-plan from the finding",
      why: "The verifier's finding says what it saw; a plan built on it either finds the problem or shows it is already fixed, without waiting on you.",
    });
    ledger.updateTask(task.id, { status: "blocked" });
    return { dropped: false, question: q.id };
  }
  ledger.updateTask(task.id, { status: "dropped" });
  return { dropped: true };
}

export function cantReproduce(ledger: Ledger, taskId: string): { why: string; ownerFiled: boolean; author?: string } | undefined {
  return parse(ledger.getSetting(cantKey(taskId)));
}

/**
 * Who filed an issue: the owner (the forge login Orchid works as, `orchid github doctor`, on an
 * issue Orchid did not file itself), someone else, or unknown (no author or login synced yet).
 * Unknown is never taken as the owner: that let an agent's issue pass as an owner request.
 */
export function issueAuthor(ledger: Ledger, issue: number): "owner" | "other" | "unknown" {
  const author = ledger.getSetting(`github.author:${issue}`);
  const login = parse<{ login?: string | null }>(ledger.getSetting("github.access"))?.login;
  if (!author || !login) return "unknown";
  // Orchid files issues as the same login (review findings, inbox tasks): those are its own.
  const created = ledger.getSetting(`github.created:${issue}`);
  if (created) return created === "owner" ? "owner" : "other";
  if (/\[bot\]$/.test(author)) return "other";
  return author === login ? "owner" : "other";
}

/** Whether the owner filed the issue; unknown authors and Orchid's own issues are not the owner's. */
export function ownerFiled(ledger: Ledger, issue: number): boolean {
  return issueAuthor(ledger, issue) === "owner";
}

/** The checklist points the task's verification has not checked off. */
export function uncheckedPoints(ledger: Ledger, task: Task, checklist: string[]): string[] {
  return uncovered(checklist, verification(ledger, task.id)?.points ?? []);
}

const wantedKey = (task: string) => `verify.wanted:${task}`;

/** The stream's work landed: its tasks without an issue are verified too, against their plan (#609). Set as it lands, so work from before the rule is not asked for again. */
export function wantVerification(ledger: Ledger, stream: string): void {
  for (const t of ledger.streamTasks(stream)) {
    if (t.status !== "done" || t.issue || isGeneratedId(ledger, t.id) || isSpikeTask(ledger, t.id)) continue;
    ledger.setSetting(wantedKey(t.id), "1");
    // Objective work landing after its whole-request check passed: that check runs again on main (#620).
    const root = t.parent ? undefined : objectiveOf(ledger, t)?.root;
    if (root && root.id !== t.id && verification(ledger, root.id)) {
      forgetVerification(ledger, root.id);
      ledger.setSetting(wantedKey(root.id), "1");
    }
  }
}

/** Landed tasks whose verification is missing or incomplete: work for the verifier. Not one the owner is asked about, or said to close. */
export function awaitingVerification(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => (t.issue || ledger.getSetting(wantedKey(t.id))) && workState(ledger, t) === "landed" && !ledger.getSetting(`github.closed:${t.id}`) && !closeQuestion(ledger, t) && !objectiveOpen(ledger, t));
}

/**
 * The root of an owner's objective checks the whole request against main (#620), so it waits until
 * every other task of the objective has landed: before then the request can't honestly hold.
 */
function objectiveOpen(ledger: Ledger, task: Task): boolean {
  const o = task.issue || task.parent ? undefined : objectiveOf(ledger, task);
  if (!o || o.root.id !== task.id) return false;
  // An unpromoted inbox task is not a commitment (owner, 2026-12-11): the check runs on what landed.
  return o.tasks.some((t) => t.id !== task.id && t.status !== "inbox" && (t.status !== "done" || !["landed", "verified"].includes(workState(ledger, t) ?? "")));
}

/** Whether a CI failure is in the task's reproducing test. */
export function failsReproduction(r: Reproduction | undefined, failures: CiFailure[]): CiFailure | undefined {
  const test = r?.test?.trim();
  if (!test) return undefined;
  return failures.find((f) => [f.path, f.title, f.message].some((x) => !!x && (x.includes(test) || (x.length > 3 && test.includes(x)))));
}

const regressedKey = (task: string) => `task.regressed:${task}`;

/** CI on the default branch failed in the task's reproducing test: plan it again, citing the run. */
export function reopenForRegression(ledger: Ledger, task: Task, sha: string, failure: CiFailure): void {
  ledger.setSetting(regressedKey(task.id), JSON.stringify({ sha, test: reproduction(ledger, task.id)?.test, url: failure.url ?? null }));
  ledger.updateTask(task.id, { status: "planned", stream_id: null });
  ledger.logEvent("task.regressed", { task: task.id, issue: task.issue, sha, test: reproduction(ledger, task.id)?.test, url: failure.url ?? null }, "github");
}

export function regressedBy(ledger: Ledger, taskId: string): { sha: string; test?: string; url: string | null } | undefined {
  return parse(ledger.getSetting(regressedKey(taskId)));
}

/** The verifier's report: the proof it re-ran and each checklist point, checked or not. */
export function parseVerification(text: string): { proof: string; points: { text: string; ok: boolean; evidence: string; unticked?: true }[] } {
  let section = "";
  let proof = "";
  const points: { text: string; ok: boolean; evidence: string; unticked?: true }[] = [];
  for (const line of text.split(LINE_BREAK)) {
    const h = /^#{1,4}\s+(.+?)\s*$/.exec(line);
    if (h) {
      section = h[1]!.toLowerCase();
      continue;
    }
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.+?)\s*$/.exec(line);
    if (!b) continue;
    const at = b[2]!.lastIndexOf("=>");
    const [claim, evidence] = at >= 0 ? [b[2]!.slice(0, at).trim(), b[2]!.slice(at + 2).trim()] : [b[2]!.trim(), ""];
    if (section === "proof" && !proof) proof = evidence ? `${claim} => ${evidence}` : claim;
    // A line with no claim names no point, so it checks nothing.
    else if (section === "checklist" && claim) points.push({ text: claim, ok: b[1]?.toLowerCase() === "x" && !!evidence, evidence, ...(b[1] === " " ? { unticked: true as const } : {}) });
  }
  return { proof, points };
}

/** Failed checks of one task after which the owner decides, instead of the task being planned again. */
const CHECKS_BEFORE_ASKING = 3;

export const closecheckTag = (task: string) => `closecheck:${task}`;

/** The task's failed checks, oldest first. One more event follows when the owner says to try again (`retry`). */
const failedChecks = (ledger: Ledger, task: string) => ledger.listEvents({ kind: "task.verify_failed", limit: 100_000 }).filter((e) => e.payload.task === task);

/**
 * The question whether to close the task anyway, while its last failed check is the one that asked:
 * unset once it is tried again, when the question was withdrawn (the next failed check asks anew), or
 * once the work landed anew: that clears the report it was asked about, and a yes is to that landing only.
 */
export function closeQuestion(ledger: Ledger, task: Task): Question | undefined {
  if (task.status !== "done") return undefined;
  const last = failedChecks(ledger, task.id).at(-1)?.payload;
  if (!last || verification(ledger, task.id)?.commit !== last.commit) return undefined;
  const id = last.question;
  const q = id === undefined ? undefined : ledger.getQuestion(Number(id));
  return q?.agent_id === closecheckTag(task.id) && (q.status === "open" || ownerAnswered(q)) ? q : undefined;
}

// Both a missing proof and a failure leave a point unchecked. Only the latter calls for a fix.
function failedPoints(v: Verification) {
  return v.points.filter((p) => !p.ok && (p.evidence || p.unticked));
}

/**
 * The verifier found landed work that does not hold (a point it left unticked): the task is planned
 * again, as after a CI regression or a revert, so the orchestrator has it fixed without a question.
 * A point the report only left out needs a verifier, not a fix. From the third failed check on it
 * stays done and the owner is asked, so no task is tried forever.
 */
function failedCheck(ledger: Ledger, task: Task, v: Verification): void {
  const wrong = failedPoints(v).map((p) => `${p.text}: ${p.evidence || "unticked, with no reason given"}`);
  if (!wrong.length || workState(ledger, task) !== "landed") return;
  // A yes to closing it ended the count: what landed since starts its own.
  const all = failedChecks(ledger, task.id);
  const closed = all.map((e) => e.payload.question !== undefined && isYes(ledger.getQuestion(Number(e.payload.question)))).lastIndexOf(true);
  const n = all.slice(closed + 1).filter((e) => !e.payload.retry).length + 1;
  let question: number | undefined;
  if (n >= CHECKS_BEFORE_ASKING) {
    question = askOwnerOverride(
      ledger,
      closecheckTag(task.id),
      `check ${n} on ${v.commit.slice(0, 10)}`,
      `Close ${task.id} (${task.title}) anyway? Its check on main failed ${n} times. What is still wrong: ${wrong.join("; ")}. Approve closes it as it is. Reject has it fixed again: add a note to say how.`,
      "reject",
      "Keep it open until the work does all of it.",
    ).id;
  } else {
    ledger.updateTask(task.id, { status: "planned", stream_id: null });
  }
  // The landing and this report go when it is done again (`orchid task done`).
  ledger.logEvent("task.verify_failed", { task: task.id, commit: v.commit, wrong, ...(question === undefined ? {} : { question }) }, v.actor);
}

/** Plan again each task the owner said not to close, with their words for the orchestrator. Their yes needs no write: awaitingVerification reads it. */
export function retryUnclosed(ledger: Ledger): { task: string; question: number }[] {
  const out: { task: string; question: number }[] = [];
  for (const id of new Set(ledger.listEvents({ kind: "task.verify_failed", limit: 100_000 }).map((e) => String(e.payload.task)))) {
    const task = ledger.getTask(id);
    const q = task && closeQuestion(ledger, task);
    if (q?.status !== "answered" || isYes(consumeAnswer(ledger, q))) continue;
    const last = failedChecks(ledger, id).at(-1)!;
    ledger.updateTask(id, { status: "planned", stream_id: null });
    ledger.logEvent("task.verify_failed", { task: id, commit: last.payload.commit, wrong: last.payload.wrong, retry: q.id, words: [...(/^(reject|rejected|no|n)$/i.test(q.answer?.trim() ?? "") ? [] : [q.answer]), ...q.notes] }, "supervisor");
    out.push({ task: id, question: q.id });
  }
  return out;
}

/** Record the verifier's check of landed work: only through checkRecorderProblem's rule (#433). */
export function recordVerification(ledger: Ledger, task: Task, v: Omit<Verification, "at">, who: Who): Verification {
  const full = { ...v, at: new Date().toISOString() };
  writeCheckRecord(ledger, task, who, "verify", verifiedKey(task.id), JSON.stringify(full));
  const payload = { task: task.id, commit: v.commit, ok: v.points.every((p) => p.ok), unchecked: v.points.filter((p) => !p.ok).map((p) => p.text), failed: failedPoints(full).map((p) => p.text) };
  // The same verdict on the same commit, with no landing and no done since (a verifier that re-ran
  // the command, which exits 1 while a point is left), is one check: recorded and counted once (#635).
  const last = ledger.listEvents({ kind: "task.verified", task: task.id, limit: 1 })[0];
  const redone = (e: { kind: string; payload: Record<string, unknown> }) => (e.kind === "task.landed" && e.payload.task === task.id) || (e.kind === "task.updated" && e.payload.id === task.id && (e.payload.to as Partial<Task> | undefined)?.status === "done");
  if (last && JSON.stringify(last.payload) === JSON.stringify(payload) && !ledger.eventsSince(last.id).some(redone)) return full;
  ledger.logEvent("task.verified", payload, v.actor);
  failedCheck(ledger, ledger.getTask(task.id)!, full);
  return full;
}
