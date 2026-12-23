import { HOURS, idleLiftText, idleState, ROADMAP_DONE, workerStartHeld } from "../actors/index.js";
import { ROLE_IDS } from "../authority/actor.js";
import { sessionOpen } from "../authority/session-record.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../config.js";
import type { Agent, Ledger, LedgerEvent, Task } from "../ledger/ledger.js";
import { AGENT_STATUS_HOLDS_SESSION, TERMINAL_AGENT_STATUSES, type AgentStatus, type TaskStatus } from "../ledger/schema.js";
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
 * The rule is the table in docs/decisions/2026-12-22-a-task-review-holds-the-merge-offer.md: what did each
 * reviewer's last session say since it began? Orchid has no rule for which task needs a review, so one
 * holds the offer once it was started or recorded, and until the orchestrator, which starts it, has read
 * that the task is finished.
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
   * What the orchestrator has to do (freshAgentWork in src/cli/honesty.ts says how): start a review, start the
   * task again where it was reviewed, end a reviewer that is stuck, or start nobody until the owner answers
   * its reviewer. None while someone is at it, or while Idle starts nobody.
   */
  next?: "review" | "redo" | "end" | "answer";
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
 * The orchestrator ended a turn with nothing more waiting for it: it has read every result, but that of a
 * worker whose session is still open (it calls its task done, and itself, before its last message), and
 * that of one that failed since, until healStreams has told of it.
 */
export function clearUnread(ledger: Ledger): void {
  const marks = ledger.settingsWithPrefix(unreadKey(""));
  if (!marks.length) return;
  const failed = ledger.eventsSince(Number(ledger.getSetting("heal.lastEvent") ?? 0), "agent.updated").filter((e) => (e.payload.to as { status?: string } | undefined)?.status === "failed");
  const untold = new Set(failed.map((e) => ledger.getAgent(String(e.payload.id))?.session_id));
  for (const { key, value } of marks) if (!sessionOpen(ledger, value) && !untold.has(value)) ledger.setSetting(key, undefined);
}

/** A task's or an agent's change of status, or an agent's of session. Event numbers order them all. */
interface Move {
  id: number;
  of: string;
  was: AgentStatus | TaskStatus | null;
  now: AgentStatus | TaskStatus | null;
  session: string | null;
}

/**
 * Every move of the stream's tasks, or of these agents of it, oldest first, starting with what each was when the
 * stream was added: nothing older is read, so a long history before the stream costs nothing.
 */
function movesOf(ledger: Ledger, stream: string, what: "task" | "agent", rows: { id: string; status: TaskStatus | AgentStatus }[]): Map<string, Move[]> {
  const found = new Map<string, Move[]>(rows.map((r) => [r.id, []]));
  if (!rows.length) return found;
  const field = (path: string, added: string) => `COALESCE(json_extract(payload, '$.${path}'), json_extract(payload, '$.${what}.${added}'))`;
  const moves = ledger.db
    .prepare(
      `SELECT id, ${field("id", "id")} AS of, json_extract(payload, '$.from.status') AS was, ${field("to.status", "status")} AS now, ${field("to.session_id", "session_id")} AS session
       FROM events WHERE kind IN ('${what}.updated', '${what}.${what === "task" ? "added" : "registered"}')
         AND id > COALESCE((SELECT MIN(id) FROM events WHERE kind = 'stream.added' AND json_valid(payload) AND json_extract(payload, '$.stream.id') = ?), 0)
         AND json_valid(payload) AND ${field("id", "id")} IN (${rows.map(() => "?").join(", ")}) ORDER BY id`,
    )
    .all(stream, ...rows.map((r) => r.id)) as unknown as Move[];
  for (const m of moves) if (m.now || m.session) found.get(m.of)!.push(m);
  for (const r of rows) {
    const known = found.get(r.id)!;
    if (!known.length || known[0]!.was) known.unshift({ id: 0, of: r.id, was: null, now: known[0]?.was ?? r.status, session: null });
  }
  return found;
}

/** Every review of these tasks, oldest first. None is older than its task, so a long history before them costs nothing. */
function reviewsOf(ledger: Ledger, tasks: Task[]): LedgerEvent[] {
  const ids = tasks.map((t) => t.id);
  const any = ids.map(() => "?").join(", ");
  const rows = ledger.db
    .prepare(
      `SELECT * FROM events WHERE kind = 'task.reviewed' AND (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.task') END) IN (${any})
         AND id > COALESCE((SELECT MIN(id) FROM events WHERE kind = 'task.added' AND (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.task.id') END) IN (${any})), 0) ORDER BY id`,
    )
    .all(...ids, ...ids) as unknown as (Omit<LedgerEvent, "payload"> & { payload: string })[];
  return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as LedgerEvent["payload"] }));
}

const runs = (status: Move["was"]) => !!status && !!AGENT_STATUS_HOLDS_SESSION[status as AgentStatus];
/**
 * The moves at which a session of the agent began: its row runs, in a session it had not run in before. Set
 * running again in the same one, it has seen no more than it had (a resumed subagent, say).
 */
function starts(moves: Move[]): { id: number; session: string | null }[] {
  const ran = new Set<string | null>();
  let session: string | null = null;
  let running = false;
  return moves.flatMap((m) => {
    session = m.session ?? session;
    running = m.now ? runs(m.now) : running;
    if (!running || ran.has(session)) return [];
    ran.add(session);
    return [{ id: m.id, session }];
  });
}
/** The task was sent back, or picked up again: what its last reviewers saw is not what it will be. */
const startsRound = (m: Move) => m.now === "ready" || m.now === "running";
const isDone = (m: Move) => m.now === "done";

export function reviewHold(ledger: Ledger, stream: string, config: Pick<OrchidConfig, "stallMinutes"> = DEFAULT_CONFIG): ReviewHold | undefined {
  const all = ledger.streamTasks(stream);
  const tasks = all.filter((t) => t.status === "done");
  if (!tasks.length) return undefined;
  const agents = ledger.streamAgents(stream);
  const rows = agents.filter((a) => a.kind === "reviewer" && !isCheckerFor(ledger, a.id, a.task_id) && !isBoundReviewer(ledger, a.id));
  const reviews = reviewsOf(ledger, tasks);
  const recorded = tasks.map((t) => reviews.filter((e) => e.payload.task === t.id));
  const none = !rows.length && recorded.every((r) => !r.length);
  // One registered for no task or stream holds nothing, but what it says of these tasks counts.
  const speakers = [...new Set(recorded.flat().map((e) => e.actor))].flatMap((id) => ledger.getAgent(id) ?? []).filter((a) => a.kind === "reviewer");
  const ofTask = movesOf(ledger, stream, "task", none ? [] : all);
  const ofAgent = movesOf(ledger, stream, "agent", [...rows, ...speakers.filter((a) => !rows.some((r) => r.id === a.id))]);
  const last = (t: Task, is: (m: Move) => boolean) => ofTask.get(t.id)?.filter(is).at(-1)?.id ?? 0;
  const built = (t?: Task) => (t && ledger.getSetting(taskBuiltKey(t.id))) ?? ledger.getSetting(builtKey(stream));
  const short = (commit: unknown) => (commit ? `commit ${String(commit).slice(0, 10)}` : "an unknown commit");
  const minutes = config.stallMinutes || DEFAULT_CONFIG.stallMinutes;
  const silent = (a: Agent) => Date.now() - Date.parse([ledger.getSetting(`heartbeat:${a.id}`) ?? "", a.updated_at].sort().at(-1)!) >= minutes * 60_000;

  const verdicts = new Map(
    tasks.map((t, i) => [
      t.id,
      recorded[i]!.flatMap((e) => {
        const clean = e.payload.verdict === "clean";
        // When its session began. A person speaks of what is there as they do.
        const person = !ledger.getAgent(e.actor) && !ROLE_IDS.includes(e.actor);
        const began = person ? e.id : starts(ofAgent.get(e.actor) ?? []).filter((s) => s.id < e.id).at(-1)?.id;
        // An implementer's or the orchestrator's own "clean" is no review; what they say is wrong still counts.
        return clean && !began ? [] : [{ id: e.id, by: e.actor, clean, began: began ?? 0, commit: e.payload.commit, of: reviewed(t, e) }];
      }),
    ]),
  );

  // Each reviewer by its last session. One still to start waits since it was registered; one given up before it started is none.
  const reviewers = rows.flatMap((a) => {
    const moves = ofAgent.get(a.id)!;
    // A start that failed gave the row its old session back, so the last one is that of the session it has.
    const start = starts(moves).filter((s) => !s.session || s.session === a.session_id).at(-1)?.id ?? 0;
    const queued = moves.filter((m) => m.now === "queued").at(-1)?.id ?? 0;
    if (TERMINAL_AGENT_STATUSES.includes(a.status) && start <= queued) return [];
    const began = Math.max(start, queued);
    // An abandoned one is over, though Orchid closes its session only on its next look.
    const open = AGENT_STATUS_HOLDS_SESSION[a.status] || (a.status !== "abandoned" && !!a.session_id && sessionOpen(ledger, a.session_id));
    // shortcut: one resumed counts as there all along, so work finished and sent back while it slept may get a review
    // too many; keep each stretch it ran if that is ever seen.
    return [{ a, open, began, ended: moves.filter((m) => m.id > began && runs(m.was) && !!m.now && !runs(m.now)).at(-1)?.id ?? Infinity }];
  });
  type Reviewer = (typeof reviewers)[number];
  const spoke = (r: Reviewer, t: Task) => verdicts.get(t.id)!.some((v) => v.by === r.a.id && v.id > r.began);
  const owes = (r: Reviewer, t: Task) => (!r.a.task_id || r.a.task_id === t.id) && !spoke(r, t);

  /** What `a` asked the owner and still waits for: another reviewer would only ask it again (#708). */
  const waitsForOwner = (a: Agent) => {
    const asked = reviewersWaitFor(ledger, (x) => x.id === a.id).map((q) => q.id);
    return asked.length ? questionRefs(asked) : undefined;
  };

  for (const r of reviewers) {
    const owed = r.open ? tasks.filter((t) => owes(r, t)) : [];
    if (!owed.length) continue;
    const t = owed[0]!;
    const seen = r.began < last(t, startsRound) ? ", as it was before its last round of work" : built(t) ? ` at ${short(built(t))}` : "";
    const reason = `${r.a.id} is reviewing ${t.id}${seen}`;
    const waits = waitsForOwner(r.a);
    if (waits) return { task: t.id, reason, why: `${reason}, and waits for the owner's answer to ${waits}`, next: "answer" };
    if (!silent(r.a)) return { task: t.id, reason, why: reason };
    return { task: t.id, reason, why: `${reason}, and has started nothing new for ${minutes}+ minutes. It may be running a long command. If it is stuck, \`orchid agent update ${r.a.id} --status abandoned\` ends it`, next: "end" };
  }

  // Nobody is at it: what is left to do, and in Idle, where no worker starts, what the owner can do.
  const stuck = (t: Task, reason: string, next?: "review" | "redo"): ReviewHold => {
    let why = reason;
    if (next === "redo") why += `. ${t.id} has to go back to ready (\`orchid task update ${t.id} --status ready\`), be called done again, and then be reviewed`;
    const idle = workerStartHeld(ledger, t.id, checking(ledger, undefined, t.id));
    if (idle) {
      const by = idleState(ledger)?.by;
      const until = by === HOURS ? "working hours start or " : by === ROADMAP_DONE ? "a new ROADMAP task is merged or " : "";
      why += `. Orchid is ${by === ROADMAP_DONE ? "in Maintenance" : "idle"}, so starting a ${next === "redo" ? "worker" : "reviewer"} waits until ${until}${idleLiftText(undefined)}`;
      // A review recorded now would be of that same later commit again.
      if (next !== "redo") why += `. The owner can also record the review: \`orchid task review ${t.id} --verdict clean\``;
    }
    return { task: t.id, reason, why, ...(idle ? {} : { next }) };
  };
  for (const t of tasks) {
    const heard = verdicts.get(t.id)!;
    const passed = (since: number) => heard.filter((v) => v.clean && v.began > since && v.of !== "before");
    const request = heard.filter((v) => !v.clean).at(-1);
    const left = reviewers.filter((r) => owes(r, t) && met(r, t) && !hadOther(r, t));
    const passes = passed(Math.max(last(t, startsRound), request?.id ?? 0, ...left.map((r) => r.began)));
    if (passes.some((v) => v.of === "lands")) continue;
    if (passes.length) return stuck(t, `the last clean review of ${t.id} was of ${short(passes.at(-1)!.commit)}, but ${t.id} was called done at ${short(built(t))}`, "redo");
    // One that asked the owner and ended is waited for first, whoever else asked for changes or is missing.
    for (const { a } of reviewers.filter((r) => owes(r, t) && met(r, t) && !hadOther(r, t) && r.began > (request?.id ?? 0) && !passed(r.began).length)) {
      const waits = waitsForOwner(a);
      const reason = `${a.id} asked ${waits} and ended, so the review of ${t.id} goes on once the owner answers`;
      if (waits) return { task: t.id, reason, why: reason, next: "answer" };
    }
    if (request && !passed(request.id).length) return stuck(t, `a review of ${t.id} (${short(request.commit)}) asked for changes, and no reviewer that started since has passed it`, "review");
    // The one place that says a reviewer ended without a verdict.
    const missing = left.find((r) => !passed(r.began).length)?.a;
    if (missing) return stuck(t, TERMINAL_AGENT_STATUSES.includes(missing.status) ? `${missing.id} ended without a verdict on ${t.id}` : `${missing.id} (${missing.status}) has yet to review ${t.id}${built(t) ? ` at ${short(built(t))}` : ""}`, "review");
    if (heard.length) return stuck(t, `no reviewer that started since the last round of work on ${t.id} has passed ${short(built(t))}`, "review");
    const mark = ledger.getSetting(unreadKey(t.id));
    const worker = mark ? ledger.listAgents().find((a) => a.session_id === mark) : undefined;
    // One that crashed, or hangs before its last message: the orchestrator may have nothing to read, so this ends by itself.
    const gone = worker && (worker.status !== "done" || sessionOpen(ledger, mark!)) && silent(worker);
    if (mark !== undefined && !gone) return stuck(t, `the orchestrator has not read the result of ${t.id} yet, and may start a review of it`);
  }
  return undefined;

  /**
   * Which commit the review `e` of `t` was of. "lands": the commit `t` was called done at, the stream's
   * built one, or one between them, made while a later task was under way. "before": another, from before `t`
   * was last called done. "after": the branch had moved on since, so a review now would be of that later commit too.
   */
  function reviewed(t: Task, e: LedgerEvent): "lands" | "before" | "after" {
    const own = ledger.getSetting(taskBuiltKey(t.id));
    // Finished before Orchid kept each task's commit: its verdict stands, as it did then.
    if (!own || e.payload.commit === own || e.payload.commit === built()) return "lands";
    if (e.id < last(t, isDone) || !e.payload.commit) return "before";
    return all.some((x) => last(x, isDone) > e.id) ? "lands" : "after";
  }

  /** Whether `t` was finished at any time while `r`'s session was open: a diagnoser that came and went while it still ran reviewed nothing. */
  function met(r: Reviewer, t: Task): boolean {
    const moves = ofTask.get(t.id)!;
    return moves.some((m, i) => (m.now === "verifying" || isDone(m)) && m.id < r.ended && (moves[i + 1]?.id ?? Infinity) > r.began);
  }

  /** A reviewer of the whole stream need not repeat a verdict that was there when it began, once it spoke on another task. */
  function hadOther(r: Reviewer, t: Task): boolean {
    return !r.a.task_id && verdicts.get(t.id)!.some((v) => v.id < r.began) && tasks.some((x) => spoke(r, x));
  }
}

/** Every finished stream whose merge into local main waits for a review of its tasks; none where streams land through PRs. */
export function reviewHolds(ledger: Ledger, root: string, config: OrchidConfig): { stream: string; hold: ReviewHold }[] {
  const held = ledger.listStreams().flatMap((s) => {
    const hold = awaitingMerge(ledger, s) ? reviewHold(ledger, s.id, config) : undefined;
    return hold ? [{ stream: s.id, hold }] : [];
  });
  return held.length && landsLocally(root, config) ? held : [];
}
