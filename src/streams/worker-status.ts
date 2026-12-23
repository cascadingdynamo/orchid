import { commandPreview } from "../ledger/redact.js";
import { sameWork, type WorkerWork } from "../authority/approval.js";
import { sessionOpen, sessionRecord } from "../authority/session-record.js";
import type { Agent, Ledger, Question, Task } from "../ledger/ledger.js";
import { quotedCommand, renderQuestionText } from "../ledger/questions.js";
import { commandName } from "../shell/command-name.js";
import { isBoundReviewer, reviewOf, type BlindReview } from "./blind-review.js";

/**
 * What each worker is doing, for every surface that shows it (#600): the Discord board and
 * `orchid status`. And which of the owner's answers a worker or its task waits for (#615).
 */

/** The agent a question came from; an approval's question carries a tag, and its event names the agent. */
export function questionAgent(ledger: Ledger, q: Question): Agent | undefined {
  if (!q.agent_id?.startsWith("approval:")) return q.agent_id ? ledger.getAgent(q.agent_id) : undefined;
  const asked = ledger.eventsSince(0, "approval.asked").find((e) => e.payload.question === q.id);
  return asked ? ledger.getAgent(String(asked.payload.agent)) : undefined;
}

const openFrom = (ledger: Ledger, agent: Agent, open: Question[]) => open.filter((q) => questionAgent(ledger, q)?.id === agent.id);

/** Whether the agent asked the owner something, answered since or not. */
export function askedOwner(ledger: Ledger, agent: Agent): boolean {
  return ledger.listQuestions().some((q) => q.status !== "cancelled" && questionAgent(ledger, q)?.id === agent.id);
}

/** The task a question of the orchestrator or the owner is about (`--about task:T1`). A worker's question never ties a task this way. */
export function askedAbout(ledger: Ledger, q: Question): string | undefined {
  const m = /^task:(.+)$/.exec(q.subject ?? "");
  return m && ledger.getAgent(q.agent_id ?? "")?.role !== "worker" ? m[1] : undefined;
}

/** The open questions a paused task waits for: those of a worker that ended to wait for them, or asked about it by the orchestrator. */
export function taskWaitsFor(ledger: Ledger, task: Task, open = ledger.listQuestions("open")): Question[] {
  if (task.status !== "paused" || !open.length) return [];
  return open.filter((q) => {
    if (askedAbout(ledger, q) === task.id) return true;
    const a = questionAgent(ledger, q);
    return a?.task_id === task.id && (a.status === "done" || a.status === "abandoned");
  });
}

/** The questions that ask only to delete something, whatever kind of approval that needs. A reviewer never waits for one: its files may stay where they are (#709). */
const deletesAsked = (ledger: Ledger) => new Set(ledger.eventsSince(0, "approval.asked").filter((e) => e.payload.optional === true || e.payload.kind === "destructive").map((e) => e.payload.question));

/** The open questions of the reviewers `of` picks. Starting reviewer after reviewer would only ask them again (#708). */
export function reviewersWaitFor(ledger: Ledger, of: (reviewer: Agent) => boolean, open = ledger.listQuestions("open")): Question[] {
  if (!open.length) return [];
  const optional = deletesAsked(ledger);
  return open.filter((q) => {
    if (optional.has(q.id)) return false;
    const a = questionAgent(ledger, q);
    return !!a && of(a);
  });
}

/** Those a pending blind review waits for: its reviewer ended to wait for them. */
export function reviewWaitsFor(ledger: Ledger, r: BlindReview, open?: Question[]): Question[] {
  return reviewersWaitFor(ledger, (a) => {
    if (a.status === "running" || a.status === "queued") return false;
    const of = reviewOf(ledger, a.id);
    return of?.stream === r.stream && of.when === r.when;
  }, open);
}

/** Why no worker can come for an answer to what `w` asked, or undefined while one may. `since`: the event that started it. */
function workOver(ledger: Ledger, w: WorkerWork, since: number): string | undefined {
  if (isBoundReviewer(ledger, w.agent)) return reviewOf(ledger, w.agent) ? undefined : "the review it was asked for is over";
  const t = w.task ? ledger.getTask(w.task) : undefined;
  const s = ledger.getStream((t ? t.stream_id : ledger.getAgent(w.agent)?.stream_id) ?? "");
  if (t?.status === "dropped") return `${t.id} was dropped`;
  if (w.type === "orchid:reviewer" || !t) {
    if (s && (s.status === "dropped" || s.status === "merged")) return `stream ${s.id} was ${s.status}`;
    return w.type === "orchid:reviewer" ? taskReviewOver(ledger, w, since, s ? ledger.streamTasks(s.id) : t ? [t] : []) : undefined;
  }
  const recorded = (kind: string, by?: string) => ledger.eventsSince(since, kind).some((e) => e.payload.task === t.id && (!by || e.actor === by));
  // A verifier's check comes after its task is done, so only its record ends it.
  if (w.type === "orchid:verifier") return ["task.verified", "task.reproduced", "task.cant_reproduce"].some((k) => recorded(k)) ? `the check of ${t.id} is recorded` : undefined;
  if (recorded("task.reviewed", w.agent)) return `the review of ${t.id} is recorded`;
  return t.status === "done" ? `${t.id} is done` : undefined;
}

/**
 * Why the review of finished tasks `w` was started for is over: each has its verdict, or work began again in
 * their stream, so the next review is of another commit. That they are done is where it starts, not its end.
 */
function taskReviewOver(ledger: Ledger, w: WorkerWork, since: number, tasks: Task[]): string | undefined {
  if (tasks.length && tasks.every((t) => t.status === "dropped")) return `${tasks.map((t) => t.id).join(", ")} ${tasks.length === 1 ? "was" : "were"} dropped`;
  const moves = ["task.added", "task.updated"]
    .flatMap((kind) => ledger.eventsSince(0, kind))
    .sort((a, b) => a.id - b.id)
    .map((e) => ({ at: e.id, ...((e.kind === "task.added" ? e.payload.task : { id: e.payload.id, status: (e.payload.to as Partial<Task> | undefined)?.status }) as Partial<Task>) }))
    .filter((m) => m.status);
  const was = (id: string | undefined, at: number) => moves.filter((m) => m.id === id && m.at < at).at(-1)?.status;
  // Work goes on where it was already going on, and one not finished yet that is made ready changes nothing until it runs.
  const again = moves.find((m) => m.at > since && tasks.some((t) => t.id === m.id) && ((m.status === "running" && was(m.id, since) !== "running") || (m.status === "ready" && (w.task ? m.id === w.task : was(m.id, m.at) === "done"))));
  if (again) return `${again.id} was taken up again after the review began`;
  const asked = tasks.filter((t) => (w.task ? t.id === w.task : t.status === "done" || t.status === "verifying"));
  const reviews = ledger.eventsSince(0, "task.reviewed");
  // One of the whole stream that spoke need not repeat a verdict that was there when it began.
  const spoke = !w.task && reviews.some((e) => e.id > since && e.actor === w.agent);
  return asked.length && asked.every((t) => reviews.some((e) => e.payload.task === t.id && (spoke || e.id > since))) ? `the review of ${asked.map((t) => t.id).join(", ")} is recorded` : undefined;
}

/**
 * Withdraw each command approval nothing can use any more (#709): the session that asked has ended
 * and its work is over, so no worker takes it over, and none that already did is still running. A
 * replacement alone proves neither, and any other question is the owner's to settle. The question
 * and why it went stay in the ledger.
 */
export function withdrawUnusable(ledger: Ledger): void {
  const running = (w: WorkerWork) => ledger.eventsSince(0, "worker.started").some((e) => sessionOpen(ledger, String(e.payload.session)) && sameWork(e.payload as unknown as WorkerWork, w));
  for (const q of ledger.listQuestions("open")) {
    if (!q.agent_id?.startsWith("approval:")) continue;
    const agent = ledger.eventsSince(0, "approval.asked").find((e) => e.payload.question === q.id)?.payload.agent;
    const started = ledger.eventsSince(0, "worker.started").filter((e) => e.payload.agent === agent).at(-1);
    if (!started || sessionOpen(ledger, String(started.payload.session)) || running(started.payload as unknown as WorkerWork)) continue;
    const why = workOver(ledger, started.payload as unknown as WorkerWork, started.id);
    if (why) ledger.cancelQuestion(q.id, `${why} and the worker that asked has ended, so nothing would use an answer`);
  }
}

/** Why a blocked task's worker stopped, in its own words, inert: a code span on one line. */
export function blockedReason(agent: Agent): string {
  const said = agent.last_summary?.trim();
  return said ? `: ${renderQuestionText([quotedCommand(commandPreview(said, 160), true)])}` : "";
}

/** "question #3", "questions #3 and #4". */
export const questionRefs = (ids: (number | string)[]) => `question${ids.length === 1 ? "" : "s"} ${ids.map((i) => (typeof i === "number" ? `#${i}` : i)).join(" and ")}`;

const doingKey = (agent: string) => `doing:${agent}`;

/** Where `npm test` or `git commit` says more than the program alone; another program's arguments are never shown. */
const SUBCOMMANDS = /^(npm|pnpm|yarn|git|cargo|go|make|orchid)$/;

/**
 * A tool call in a few words for the owner. Never the command line, which may hold a secret: only
 * the program's name, and only when it reads as one.
 */
export function doingText(tool: string, input: Record<string, unknown>): string {
  const file = String(input.file_path ?? input.notebook_path ?? "").split(/[\\/]/).at(-1)!;
  const named = /^[\w.@+ -]{1,60}$/.test(file) ? `\`${file}\`` : "a file";
  switch (tool) {
    case "Bash": {
      const words = String(input.command ?? "").trim().replace(/^cd\s+[^\s"']+\s*&&\s*/, "").split(/\s+/);
      const program = commandName(words[0] ?? "");
      if (!/^[a-z][a-z0-9.+-]{0,19}$/.test(program)) return "running a command";
      const sub = SUBCOMMANDS.test(program) && /^[a-z]{2,12}$/.test(words[1] ?? "") ? ` ${words[1]}` : "";
      return `running \`${program}${sub}\``;
    }
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return `editing ${named}`;
    case "Read":
      return `reading ${named}`;
    case "Grep":
    case "Glob":
      return "searching the code";
    case "WebFetch":
    case "WebSearch":
      return "reading the web";
    default:
      return "working";
  }
}

/** A worker made a tool call: when (the supervisor spots stalls by it) and what. */
export function noteToolCall(ledger: Ledger, agent: string, tool: string, input: Record<string, unknown>): void {
  ledger.setSetting(`heartbeat:${agent}`, new Date().toISOString());
  ledger.setSetting(doingKey(agent), doingText(tool, input));
}

export interface WorkerStatus {
  agent: Agent;
  state: "working" | "waiting" | "stopped";
  /** What it does now, or why it stopped. */
  detail?: string;
  /** The questions it waits on. */
  questions: number[];
  /** When it last did something: while it works, when its current tool call began. */
  last: string;
}

const STOPPED: Partial<Record<Agent["status"], string>> = { done: "its task is not finished", stalled: "it did nothing for too long", failed: "it failed", paused: "Orchid paused it", blocked: "it is blocked", abandoned: "Orchid closed it" };

/**
 * The workers running, and the last one of each unfinished task. `supervised`: Orchid runs, so a
 * worker it started runs too; one left marked running by an Orchid that died has stopped.
 */
export function workerStatuses(ledger: Ledger, supervised = true): WorkerStatus[] {
  const rows = ledger.listAgents({ active: true }).filter((a) => a.role === "worker" && a.status === "running");
  for (const t of ledger.tasksWithStatus(["running", "paused", "blocked"])) {
    const last = (t.stream_id ? ledger.streamAgents(t.stream_id) : []).filter((a) => a.task_id === t.id && a.role === "worker" && a.status !== "queued").at(-1);
    if (last && !rows.some((a) => a.id === last.id || a.task_id === t.id)) rows.push(last);
  }
  const open = ledger.listQuestions("open");
  const optional = open.length ? deletesAsked(ledger) : new Set();
  return rows.map((agent) => {
    const beat = ledger.getSetting(`heartbeat:${agent.id}`);
    const last = beat ?? agent.updated_at;
    const runs = agent.status === "running" && (supervised || !runByOrchid(ledger, agent));
    // A running worker that went on after it asked is working; one that failed or stalled does not wait, as in taskWaitsFor.
    const waits = (q: Question) => !(agent.kind === "reviewer" && optional.has(q.id)) && (runs ? !beat || q.created_at >= beat : agent.status === "done" || agent.status === "abandoned");
    const questions = [...openFrom(ledger, agent, open).filter(waits), ...(runs ? [] : open.filter((q) => askedAbout(ledger, q) === agent.task_id))].map((q) => q.id);
    if (questions.length) return { agent, state: "waiting", questions, last };
    if (runs) return { agent, state: "working", detail: beat ? ledger.getSetting(doingKey(agent.id)) : "starting", questions, last };
    return { agent, state: "stopped", detail: agent.status === "running" ? "Orchid is not running" : agent.status === "blocked" || (agent.status === "done" && ledger.getTask(agent.task_id ?? "")?.status === "blocked") ? STOPPED.blocked + blockedReason(agent) : (STOPPED[agent.status] ?? agent.status), questions, last };
  });
}

/** Whether Orchid runs this agent in a session of its own, which it watches itself. */
export function runByOrchid(ledger: Ledger, agent: Agent): boolean {
  return !!agent.session_id && !!sessionRecord(ledger, agent.session_id);
}

/**
 * One worker in one line; the surface says how a time and a question look there. A working
 * worker's time is when its current call began (the heartbeat is written before each call), so a
 * long `npm test` reads "since", not "last active" (#635).
 */
export function workerLine(w: WorkerStatus, when: (iso: string) => string, question: (id: number) => string = (id) => `#${id}`): string {
  const what = w.state === "waiting" ? `waiting for your answer to ${questionRefs(w.questions.map(question))}` : w.state === "stopped" ? `stopped: ${w.detail}` : w.detail && w.detail !== "working" ? `working, ${w.detail}` : "working";
  return `\`${w.agent.id.replace(/`/g, "")}\`${w.agent.task_id ? ` (${w.agent.task_id})` : ""}: ${what}, ${w.state === "working" ? "since" : "last active"} ${when(w.last)}`;
}
