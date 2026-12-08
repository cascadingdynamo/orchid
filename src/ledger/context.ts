import type { Ledger, Task, TaskRow } from "./ledger.js";
import { taskFromRow } from "./ledger.js";
import { STREAM_STATUSES, TASK_STATUSES } from "./schema.js";
import { taskOrder } from "./rank.js";

/**
 * Bounded initial context (#247, docs/decisions/2026-12-08-bounded-initial-context.md): what a fresh
 * orchestrator and STATE.md list of the task table, chosen in SQL so neither the list nor the
 * time to build it grows with history. Nothing here writes; every task stays in the ledger and
 * `orchid task list` pages through all of them.
 *
 * The selection, in this order, without repeats:
 * 1. in flight: paused, running, verifying and blocked tasks, in `orchid next`'s rank order;
 * 2. built, not landed: done tasks on a stream that is still open, with no landing recorded
 *    (bounded by the open streams, so it is cheap to rank it above queued work);
 * 3. queued: ready and planned tasks, in rank order;
 * 4. dependencies: the tasks an unfinished task other than an inbox idea depends on directly
 *    (done or dropped);
 * 5. recent: the last `recent` finished tasks, newest first;
 * 6. inbox: ideas nobody has planned yet, in rank order. They come last, and their own
 *    dependencies are not picked, so however many wait, they never push built work,
 *    dependencies or history out of the list. An idea a planned task depends on stays here.
 * Past `cap` rows the rest is counted by kind, not listed, except in-flight tasks: they are always
 * listed, even past the cap, so work under way is never hidden.
 */
export const CONTEXT_TASK_CAP = 60;
export const RECENT_FINISHED = 10;

/** Finished work in counts: the one history line that stands for every task not listed. */
export interface TaskHistory {
  done: number;
  dropped: number;
  /** Milestones that finished tasks belong to. */
  milestones: number;
  /** Streams merged or dropped. */
  closedStreams: number;
}

/** Selected tasks past the cap, by kind, so the line under the table names the command for each. */
export interface HiddenTasks {
  /** Ready and planned tasks. */
  queued: number;
  /** Built, dependency and recent tasks (done or dropped). */
  finished: number;
  /** Inbox ideas. */
  inbox: number;
}

export interface ContextTasks {
  tasks: Task[];
  /** Selected tasks past the cap, not listed. */
  more: number;
  hidden: HiddenTasks;
  history: TaskHistory;
}

/** Work under way: never hidden by the cap. */
const IN_FLIGHT: readonly string[] = ["paused", "running", "verifying", "blocked"];
/** Groups of the selection, in listing order. The SQL picks active (in flight or queued) as one group. */
const ACTIVE = 1;
const BUILT = 2;
const DEPS = 3;
const RECENT = 4;
const INBOX = 5;
/** Listing position of a picked row: in flight, built, queued, dependencies, recent, inbox. */
const slot = (p: { grp: number; task: Task }): number =>
  p.grp === ACTIVE ? (IN_FLIGHT.includes(p.task.status) ? 0 : 2) : p.grp === BUILT ? 1 : p.grp === DEPS ? 3 : p.grp === RECENT ? 4 : 5;

const FINISHED = "('done', 'dropped')";
const CLOSED_STREAM = "('merged', 'dropped')";
/** Unfinished statuses as a list, not NOT IN, so SQLite reads them through the tasks_status index. */
const UNFINISHED = `(${TASK_STATUSES.filter((s) => s !== "done" && s !== "dropped").map((s) => `'${s}'`).join(", ")})`;
const OPEN_STREAM = `(${STREAM_STATUSES.filter((s) => s !== "merged" && s !== "dropped").map((s) => `'${s}'`).join(", ")})`;

// Each part reads through an index (schema migration bounded-context-indexes), so none scans all of history:
// tasks_status for unfinished tasks, streams_status and tasks_stream for built work, and
// tasks_updated for the recent ones (`+` keeps SQLite off the status index where that would scan history).
// CROSS JOIN makes the few picked ids drive the lookup of their rows, not a walk over every task.
/** Exported for the test that checks it reads through indexes. */
export const SELECTION_SQL = `
  WITH active AS (SELECT id, status, depends_on FROM tasks WHERE status IN ${UNFINISHED}),
  built AS (
    SELECT t.id FROM streams s JOIN tasks t ON t.stream_id = s.id
    WHERE s.status IN ${OPEN_STREAM} AND +t.status = 'done'
      AND NOT EXISTS (SELECT 1 FROM kv WHERE kv.key = 'work.landed:' || t.id AND kv.value != '')
  ),
  deps AS (
    SELECT DISTINCT d.value AS id FROM active a, json_each(a.depends_on) d
    WHERE a.status != 'inbox' AND json_valid(a.depends_on)
  ),
  recent AS (SELECT id FROM tasks WHERE +status IN ${FINISHED} ORDER BY updated_at DESC, rowid DESC LIMIT ?),
  picked AS (
    SELECT id, 1 AS grp FROM active UNION ALL SELECT id, 2 FROM built
    UNION ALL SELECT id, 3 FROM deps UNION ALL SELECT id, 4 FROM recent
  )
  SELECT t.*, CASE WHEN t.status = 'inbox' THEN 5 ELSE MIN(p.grp) END AS grp
  FROM picked p CROSS JOIN tasks t ON t.id = p.id GROUP BY p.id`;

/** The tasks a fresh session sees, the count past the cap, and the history in counts. */
export function contextTasks(ledger: Ledger, options: { cap?: number; recent?: number } = {}): ContextTasks {
  const cap = options.cap ?? CONTEXT_TASK_CAP;
  const rows = ledger.db.prepare(SELECTION_SQL).all(options.recent ?? RECENT_FINISHED) as (TaskRow & { grp: number })[];
  const picked = rows.map((r) => {
    const { grp, ...row } = r;
    return { grp, task: taskFromRow(row) };
  });
  // Every unfinished task, inbox ideas too, so priority inheritance sees all of them.
  const order = taskOrder(picked.filter((p) => p.grp === ACTIVE || p.grp === INBOX).map((p) => p.task));
  picked.sort((a, b) => {
    if (slot(a) !== slot(b)) return slot(a) - slot(b);
    if (a.grp === ACTIVE || a.grp === INBOX) return order(a.task, b.task);
    if (a.grp === RECENT) return b.task.updated_at.localeCompare(a.task.updated_at) || b.task.seq - a.task.seq;
    return a.task.seq - b.task.seq;
  });
  // In-flight tasks sort first, so listing at least all of them never cuts one.
  const shown = Math.max(cap, picked.filter((p) => slot(p) === 0).length);
  const rest = picked.slice(shown);
  const hidden: HiddenTasks = {
    queued: rest.filter((p) => p.grp === ACTIVE).length,
    finished: rest.filter((p) => p.grp !== ACTIVE && p.grp !== INBOX).length,
    inbox: rest.filter((p) => p.grp === INBOX).length,
  };
  return { tasks: picked.slice(0, shown).map((p) => p.task), more: rest.length, hidden, history: taskHistory(ledger) };
}

/** Finished tasks, the milestones they span and the closed streams, counted in SQL. */
export function taskHistory(ledger: Ledger): TaskHistory {
  const count = (sql: string) => Number((ledger.db.prepare(sql).get() as { n: number }).n);
  return {
    done: count("SELECT COUNT(*) AS n FROM tasks WHERE status = 'done'"),
    dropped: count("SELECT COUNT(*) AS n FROM tasks WHERE status = 'dropped'"),
    milestones: count(`SELECT COUNT(DISTINCT milestone) AS n FROM tasks WHERE status IN ${FINISHED} AND milestone IS NOT NULL AND milestone != ''`),
    closedStreams: count(`SELECT COUNT(*) AS n FROM streams WHERE status IN ${CLOSED_STREAM}`),
  };
}

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;

/**
 * The history line under the task table: counts, then where the rest is. Undefined while
 * nothing has finished.
 */
export function historyLine(h: TaskHistory, cmd = "orchid"): string | undefined {
  if (!h.done && !h.dropped) return undefined;
  const across = [h.milestones ? `across ${plural(h.milestones, "milestone")}` : "", h.closedStreams ? `${plural(h.closedStreams, "closed stream")}` : ""].filter(Boolean);
  return (
    `History: ${n(h.done)} done, ${n(h.dropped)} dropped${across.length ? ` ${across.join(", ")}` : ""}. ` +
    `Finished tasks not listed above are in the ledger: \`${cmd} task show <id>\`, \`${cmd} recall <topic>\`, \`${cmd} task list --all\`.`
  );
}

/** The line for selected tasks past the cap: how many of each kind, and the command that lists them. */
export function moreLine(hidden: HiddenTasks, cmd = "orchid"): string | undefined {
  const parts = [
    hidden.queued ? `${n(hidden.queued)} ready or planned (\`${cmd} task list --status ready,planned\`)` : "",
    hidden.finished ? `${n(hidden.finished)} finished (\`${cmd} task list --all\`)` : "",
    hidden.inbox ? `${plural(hidden.inbox, "inbox idea")} (\`${cmd} task list --status inbox\`)` : "",
  ].filter(Boolean);
  const more = hidden.queued + hidden.finished + hidden.inbox;
  return more > 0 ? `${plural(more, "more task")} not shown: ${parts.join(", ")}.` : undefined;
}

export interface TaskListQuery {
  /** Only these statuses. Default: every unfinished task, or every task with `all`. */
  status?: string[];
  milestone?: string;
  all?: boolean;
  limit?: number;
  offset?: number;
}

/** One page of the task table, oldest first, and how many match in all. Reads only. */
export function listTaskPage(ledger: Ledger, q: TaskListQuery): { tasks: Task[]; total: number } {
  for (const s of q.status ?? []) {
    if (!(TASK_STATUSES as readonly string[]).includes(s)) throw new Error(`Unknown task status "${s}". Expected one of: ${TASK_STATUSES.join(", ")}`);
  }
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.status?.length) {
    where.push(`status IN (${q.status.map(() => "?").join(", ")})`);
    params.push(...q.status);
  } else if (!q.all) where.push(`status IN ${UNFINISHED}`);
  if (q.milestone !== undefined) {
    where.push("milestone = ?");
    params.push(q.milestone);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = Number((ledger.db.prepare(`SELECT COUNT(*) AS n FROM tasks ${clause}`).get(...params) as { n: number }).n);
  const limit = q.limit ?? -1;
  const rows = ledger.db.prepare(`SELECT * FROM tasks ${clause} ORDER BY seq, id LIMIT ? OFFSET ?`).all(...params, limit, q.offset ?? 0) as TaskRow[];
  return { tasks: rows.map(taskFromRow), total };
}

/**
 * Every roadmap reference any task ever had, once each: roadmap gaps are judged against all of
 * history (a section a finished task covered is not a gap), without loading every task.
 */
export function roadmapRefs(ledger: Ledger): { roadmap_ref: string; title: string }[] {
  const rows = ledger.db.prepare("SELECT DISTINCT roadmap_ref FROM tasks WHERE roadmap_ref IS NOT NULL AND roadmap_ref != ''").all() as { roadmap_ref: string }[];
  return rows.map((r) => ({ roadmap_ref: r.roadmap_ref, title: "" }));
}
