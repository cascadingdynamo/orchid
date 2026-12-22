import { HOURS, idleLiftText, idleState, ROADMAP_DONE, workerStartHeld } from "../actors/index.js";
import { sessionOpen } from "../authority/session-record.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../config.js";
import type { Agent, Ledger, LedgerEvent, Task } from "../ledger/ledger.js";
import { AGENT_STATUS_HOLDS_SESSION, TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { checking, isBoundReviewer } from "./blind-review.js";
import { landsLocally } from "./merge.js";
import { awaitingMerge } from "./next.js";
import { isCheckerFor } from "./verify.js";
import { questionRefs, reviewersWaitFor } from "./worker-status.js";

/**
 * Whether the review of a finished stream's tasks (orchid:reviewer, before landing) is over, decided
 * once (#710): every surface that offers a merge into local main asks here, so none asks the owner
 * to merge under a running review. The blind review of a landed stream comes after and holds nothing.
 *
 * Orchid has no rule for which task needs a review: the orchestrator decides (depth by risk), and a
 * strict task's done gate requires one. So a review holds the offer once it was started or recorded,
 * and until the orchestrator, which starts it, has read that the task is finished.
 *
 * Only where the owner lands the work (landsLocally): a PR has its own checks, and each caller says so.
 */
export interface ReviewHold {
  task: string;
  /** What happened, in Orchid's own words with no closing mark: "w-4 ended without a verdict on T1". */
  reason: string;
  /** The reason, with the way out where a new review is not it or Idle refuses one: what every surface shows. */
  why: string;
  /**
   * What the orchestrator has to start (freshAgentWork in src/cli/honesty.ts says how): a review, or the
   * task again where it was reviewed; "answer": nothing until the owner answers its reviewer. None while
   * someone is at it, or while Idle starts nobody.
   */
  next?: "review" | "redo" | "answer";
}

/** Where noteBuilt (local-land.ts) keeps the commit a stream, and each task of it, was last called done at. */
export const builtKey = (stream: string) => `stream.built:${stream}`;
export const taskBuiltKey = (task: string) => `task.built:${task}`;
const unreadKey = (task: string) => `task.unread:${task}`;

/**
 * An agent of a running Orchid called `task` done: the orchestrator has yet to read that and start a
 * review or not. `worker` is the session of the worker that did, whose last message is still to come.
 */
export function noteUnread(ledger: Ledger, task: string, worker?: string): void {
  ledger.setSetting(unreadKey(task), worker ?? "orchestrator");
}

/**
 * The orchestrator ended a turn with nothing more waiting for it: it has read every result, but that of
 * a worker whose session is still open (it calls its task done, and itself, before its last message).
 */
export function clearUnread(ledger: Ledger): void {
  for (const { key, value } of ledger.settingsWithPrefix(unreadKey(""))) if (!sessionOpen(ledger, value)) ledger.setSetting(key, undefined);
}

export function reviewHold(ledger: Ledger, stream: string, config: Pick<OrchidConfig, "stallMinutes"> = DEFAULT_CONFIG): ReviewHold | undefined {
  const tasks = ledger.streamTasks(stream).filter((t) => t.status === "done");
  if (!tasks.length) return undefined;
  const reviews = new Map(tasks.map((t) => [t.id, ledger.listEvents({ kind: "task.reviewed", task: t.id, limit: 1 })[0]]));
  const built = (task: string | null) => (task ? ledger.getSetting(taskBuiltKey(task)) : undefined) ?? ledger.getSetting(builtKey(stream));
  const short = (commit: unknown) => String(commit).slice(0, 10);
  const on = (task: string | null) => (built(task) ? ` at commit ${short(built(task))}` : "");
  const reviewers = ledger.streamAgents(stream).filter((a) => a.kind === "reviewer" && !isCheckerFor(ledger, a.id, a.task_id) && !isBoundReviewer(ledger, a.id));

  // A verdict on `t` since `a` started, its own or another's, takes its place.
  const spoken = (a: Agent, t: Task) => (reviews.get(t.id)?.ts ?? "") > a.started_at;
  const owes = (a: Agent, t: Task) =>
    (!a.task_id || a.task_id === t.id) &&
    !spoken(a, t) &&
    // One for the whole stream need not repeat a verdict given before it started.
    (!!a.task_id || !reviews.get(t.id) || !tasks.some((x) => spoken(a, x))) &&
    a.started_at >= ledger.taskRunningSince(t) &&
    !stoppedBefore(ledger, a, t);
  // No sign of life for as long as Orchid takes for a stall: its row may be one nobody ends.
  const quiet = (a: Agent) => {
    const last = [ledger.getSetting(`heartbeat:${a.id}`) ?? "", a.updated_at, ...tasks.filter((t) => spoken(a, t)).map((t) => reviews.get(t.id)!.ts)].sort().at(-1)!;
    return config.stallMinutes > 0 && Date.now() - Date.parse(last) >= config.stallMinutes * 60_000;
  };

  // An open session holds whatever it recorded: one reviewer may go on to another task (a grouped review).
  for (const a of reviewers) {
    if (!AGENT_STATUS_HOLDS_SESSION[a.status] && !(a.session_id && sessionOpen(ledger, a.session_id))) continue;
    if (quiet(a) && !tasks.some((t) => owes(a, t))) continue;
    const reason = `${a.id} is reviewing ${a.task_id ?? "it"}${on(a.task_id)}`;
    return { task: a.task_id ?? tasks.at(-1)!.id, reason, why: reason };
  }

  // Nobody is at it: what is left to do, and in Idle, where no worker starts, what the owner can do.
  const stuck = (t: Task, reason: string, redo?: { at: string }): ReviewHold => {
    let why = reason;
    if (redo) why += `. No new review is needed: ${t.id} has to go back to ready (\`orchid task update ${t.id} --status ready\`) and be called done again at ${redo.at}`;
    const idle = workerStartHeld(ledger, t.id, checking(ledger, undefined, t.id));
    if (idle) {
      const by = idleState(ledger)?.by;
      const until = by === HOURS ? "working hours start or " : by === ROADMAP_DONE ? "a new ROADMAP task is merged or " : "";
      why += `. Orchid is ${by === ROADMAP_DONE ? "in Maintenance" : "idle"}, so starting a ${redo ? "worker" : "reviewer"} waits until ${until}${idleLiftText(undefined)}`;
      // A review recorded now would be of that same later commit again.
      if (!redo) why += `. The owner can also record the review: \`orchid task review ${t.id} --verdict clean\``;
    }
    return { task: t.id, reason, why, ...(idle ? {} : { next: redo ? "redo" : "review" }) };
  };
  for (const t of tasks) {
    const last = reviews.get(t.id);
    const seen = last?.payload.commit ? `commit ${short(last.payload.commit)}` : "an unknown commit";
    if (last && last.payload.verdict !== "clean") return stuck(t, `the last review of ${t.id} (${seen}) asked for changes, and none has passed it since`);
    const of = last && reviewed(ledger, stream, t, last);
    if (of === "before") return stuck(t, `${t.id} was last reviewed at ${seen}, not at ${short(built(t.id))}`);
    if (of === "after") return stuck(t, `the last clean review of ${t.id} was of ${seen}, but ${t.id} was called done at ${short(built(t.id))}`, { at: short(last!.payload.commit) });
    // One never started (no session) and given up holds nothing; one still to start does.
    const missing = reviewers.find((a) => (!!a.session_id || !TERMINAL_AGENT_STATUSES.includes(a.status)) && owes(a, t));
    const asked = missing ? reviewersWaitFor(ledger, (a) => a.id === missing.id).map((q) => q.id) : [];
    if (asked.length) {
      const reason = `${missing!.id} asked ${questionRefs(asked)} and ended, so the review of ${t.id} goes on once the owner answers`;
      return { task: t.id, reason, why: reason, next: "answer" };
    }
    if (missing) return stuck(t, TERMINAL_AGENT_STATUSES.includes(missing.status) ? `${missing.id} ended without a verdict on ${t.id}` : `${missing.id} (${missing.status}) has yet to review ${t.id}${on(t.id)}`);
    if (!last && ledger.getSetting(unreadKey(t.id)) !== undefined) {
      const reason = `the orchestrator has not read the result of ${t.id} yet, and may start a review of it`;
      return { task: t.id, reason, why: reason };
    }
  }
  return undefined;
}

/**
 * Which commit the clean review `r` of `t` was of. "lands": the commit `t` was called done at, the stream's
 * built one, or one between them, made while a later task was under way. "before": made before `t` was
 * last called done. "after": the branch had moved on since, so a review now would be of that later commit too.
 */
function reviewed(ledger: Ledger, stream: string, t: Task, r: LedgerEvent): "lands" | "before" | "after" {
  const own = ledger.getSetting(taskBuiltKey(t.id));
  // Finished before Orchid kept each task's commit: its verdict stands, as it did then.
  if (!own || r.payload.commit === own || r.payload.commit === ledger.getSetting(builtKey(stream))) return "lands";
  const since = new Set(ledger.eventsSince(r.id, "task.updated").filter((e) => (e.payload.to as { status?: string } | undefined)?.status === "done").map((e) => String(e.payload.id)));
  if (since.has(t.id)) return "before";
  if (ledger.streamTasks(stream).some((x) => since.has(x.id))) return "lands";
  return r.payload.commit ? "after" : "before";
}

/** Whether `a` stopped before `t` was finished: a diagnoser that came and went while it still ran, say, reviewed no finished work. */
function stoppedBefore(ledger: Ledger, a: Agent, t: Task): boolean {
  const first = (sql: string, ...ids: string[]) => (ledger.db.prepare(sql).get(...ids) as { id: number | null }).id;
  const of = (kind: string) => `FROM events WHERE kind = '${kind}' AND json_valid(payload) AND json_extract(payload, '$.id') = ?`;
  const stopped = first(`SELECT MAX(id) AS id ${of("agent.updated")} AND json_extract(payload, '$.from.status') IN ('running', 'blocked')`, a.id);
  const finished = first(
    `SELECT MIN(id) AS id ${of("task.updated")} AND json_extract(payload, '$.to.status') IN ('verifying', 'done') AND id > COALESCE((SELECT MAX(id) ${of("task.updated")} AND json_extract(payload, '$.to.status') = 'running'), 0)`,
    t.id,
    t.id,
  );
  return stopped !== null && finished !== null && stopped < finished;
}

/** Every finished stream whose merge into local main waits for a review of its tasks; none where streams land through PRs. */
export function reviewHolds(ledger: Ledger, root: string, config: OrchidConfig): { stream: string; hold: ReviewHold }[] {
  const held = ledger.listStreams().flatMap((s) => {
    const hold = awaitingMerge(ledger, s) ? reviewHold(ledger, s.id, config) : undefined;
    return hold ? [{ stream: s.id, hold }] : [];
  });
  return held.length && landsLocally(root, config) ? held : [];
}
