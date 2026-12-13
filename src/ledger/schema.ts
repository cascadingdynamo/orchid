import type Database from "../db/sqlite.js";

export const AGENT_ROLES = ["orchestrator", "worker"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AGENT_STATUSES = ["queued", "running", "blocked", "stalled", "paused", "done", "failed", "abandoned"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** Statuses that mean the agent is finished; reconcile leaves these alone. */
export const TERMINAL_AGENT_STATUSES: readonly AgentStatus[] = ["done", "failed", "abandoned"];

/**
 * Whether a row in each status claims a live session (#274). A daemon that starts settles the worker
 * rows that claim one its own pool does not hold: the daemon that ran them is gone. A Record, so a new
 * status does not compile until it is classified here.
 */
export const AGENT_STATUS_HOLDS_SESSION: Readonly<Record<AgentStatus, boolean>> = {
  queued: false,
  running: true,
  // Waiting on the owner with its session open.
  blocked: true,
  stalled: false,
  paused: false,
  done: false,
  failed: false,
  abandoned: false,
};

/**
 * inbox → planned → ready → running → verifying → done, plus blocked and dropped.
 * See docs/decisions/ ("Task stages and gates"). `todo` from older ledgers became `ready`.
 */
export const TASK_STATUSES = ["inbox", "planned", "ready", "running", "verifying", "blocked", "paused", "done", "dropped"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const LANES_DEFAULT = ["fix", "feature"] as const;
export const SEVERITIES = ["critical", "normal", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const RISKS = ["low", "medium", "high"] as const;
export type Risk = (typeof RISKS)[number];

export const STREAM_STATUSES = ["waiting", "open", "review", "merged", "dropped"] as const;
export type StreamStatus = (typeof STREAM_STATUSES)[number];

export const QUESTION_STATUSES = ["open", "answered", "cancelled"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const SESSION_END_REASONS = ["clear", "compact", "crash", "stop", "limit"] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

/**
 * Ordered migrations. Each runs once, in a transaction, and bumps
 * PRAGMA user_version to its index + 1. Never edit a released migration;
 * append a new one. Each has a short stable name; refer to a migration by name, since its number
 * is only its position. test/ledger/migrations.lock pins every number, name and SQL, so two
 * branches that each append a migration conflict there and the second renumbers on purpose.
 */
export interface Migration {
  name: string;
  sql: string;
}

// The lists migration 1 was released with. Later statuses are checked in code (migration 3).
const V1 = {
  agentRoles: ["orchestrator", "worker"],
  agentStatuses: ["queued", "running", "blocked", "stalled", "done", "failed", "abandoned"],
  taskStatuses: ["todo", "running", "blocked", "done", "dropped"],
  questionStatuses: ["open", "answered", "cancelled"],
  endReasons: ["clear", "compact", "crash", "stop"],
};

export const MIGRATIONS: readonly Migration[] = [
  {
    name: "initial-tables",
    sql: `
  CREATE TABLE agents (
    id            TEXT PRIMARY KEY,
    role          TEXT NOT NULL CHECK (role IN (${inList(V1.agentRoles)})),
    task_id       TEXT,
    worktree_path TEXT,
    branch        TEXT,
    session_id    TEXT,
    pid           INTEGER,
    status        TEXT NOT NULL CHECK (status IN (${inList(V1.agentStatuses)})),
    started_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    last_summary  TEXT
  );

  CREATE TABLE tasks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    roadmap_ref TEXT,
    status      TEXT NOT NULL CHECK (status IN (${inList(V1.taskStatuses)})),
    owner_agent TEXT,
    depends_on  TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE questions (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id           TEXT,
    text               TEXT NOT NULL,
    options            TEXT NOT NULL DEFAULT '[]',
    status             TEXT NOT NULL CHECK (status IN (${inList(V1.questionStatuses)})),
    answer             TEXT,
    discord_message_id TEXT,
    created_at         TEXT NOT NULL,
    answered_at        TEXT
  );

  CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,
    started_at    TEXT NOT NULL,
    ended_at      TEXT,
    end_reason    TEXT CHECK (end_reason IS NULL OR end_reason IN (${inList(V1.endReasons)})),
    tokens_at_end INTEGER
  );

  CREATE TABLE events (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      TEXT NOT NULL,
    actor   TEXT NOT NULL,
    kind    TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}'
  );

  CREATE INDEX events_kind ON events (kind, id);
  CREATE INDEX agents_status ON agents (status);
  `,
  },
  // 2: checkpoints written by `orchid checkpoint`, and small supervisor settings.
  {
    name: "checkpoints-kv",
    sql: `
  CREATE TABLE checkpoints (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          TEXT NOT NULL,
    session_id  TEXT,
    source      TEXT NOT NULL CHECK (source IN ('agent', 'auto')),
    note        TEXT NOT NULL,
    decisions   TEXT NOT NULL DEFAULT '[]',
    next_steps  TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  ALTER TABLE sessions ADD COLUMN compactions INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN source TEXT;
  `,
  },
  // 3: scheduling design. Status checks move from SQL into code (so new statuses need
  // no table rebuild), tasks gain queue fields, and streams and runs are added.
  {
    name: "scheduling",
    sql: `
  CREATE TABLE agents_new (
    id            TEXT PRIMARY KEY,
    role          TEXT NOT NULL,
    task_id       TEXT,
    worktree_path TEXT,
    branch        TEXT,
    session_id    TEXT,
    pid           INTEGER,
    status        TEXT NOT NULL,
    started_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    last_summary  TEXT,
    stream_id     TEXT,
    kind          TEXT NOT NULL DEFAULT 'implementer'
  );
  INSERT INTO agents_new (id, role, task_id, worktree_path, branch, session_id, pid, status, started_at, updated_at, last_summary)
    SELECT id, role, task_id, worktree_path, branch, session_id, pid, status, started_at, updated_at, last_summary FROM agents;
  DROP TABLE agents;
  ALTER TABLE agents_new RENAME TO agents;
  CREATE INDEX agents_status ON agents (status);

  CREATE TABLE tasks_new (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    roadmap_ref TEXT,
    status      TEXT NOT NULL,
    owner_agent TEXT,
    depends_on  TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    lane        TEXT NOT NULL DEFAULT 'feature',
    severity    TEXT NOT NULL DEFAULT 'normal',
    priority    INTEGER NOT NULL DEFAULT 0,
    parent      TEXT,
    plan_path   TEXT,
    risk        TEXT,
    size        TEXT,
    stream_id   TEXT,
    issue       INTEGER,
    milestone   TEXT,
    seq         INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO tasks_new (id, title, roadmap_ref, status, owner_agent, depends_on, created_at, updated_at, seq)
    SELECT id, title, roadmap_ref, CASE status WHEN 'todo' THEN 'ready' ELSE status END, owner_agent, depends_on, created_at, updated_at, rowid FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_new RENAME TO tasks;

  CREATE TABLE sessions_new (
    id            TEXT PRIMARY KEY,
    started_at    TEXT NOT NULL,
    ended_at      TEXT,
    end_reason    TEXT,
    tokens_at_end INTEGER,
    compactions   INTEGER NOT NULL DEFAULT 0,
    source        TEXT,
    cost_usd      REAL
  );
  INSERT INTO sessions_new (id, started_at, ended_at, end_reason, tokens_at_end, compactions, source)
    SELECT id, started_at, ended_at, end_reason, tokens_at_end, compactions, source FROM sessions;
  DROP TABLE sessions;
  ALTER TABLE sessions_new RENAME TO sessions;

  CREATE TABLE streams (
    id           TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    lane         TEXT NOT NULL,
    status       TEXT NOT NULL,
    branch       TEXT,
    worktree     TEXT,
    milestone    TEXT,
    owned_paths  TEXT NOT NULL DEFAULT '[]',
    depends_on   TEXT NOT NULL DEFAULT '[]',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );

  CREATE TABLE runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT,
    stream_id   TEXT,
    kind        TEXT NOT NULL,
    command     TEXT NOT NULL,
    cwd         TEXT NOT NULL,
    branch      TEXT,
    commit_sha  TEXT,
    clean       INTEGER,
    exit_code   INTEGER,
    started_at  TEXT NOT NULL,
    ended_at    TEXT,
    duration_ms INTEGER,
    log_path    TEXT
  );
  CREATE INDEX runs_task ON runs (task_id, id);
  `,
  },
  // 4: bugs by class. One row per failure fingerprint, one hit per time it was seen.
  {
    name: "bugs",
    sql: `
  CREATE TABLE bugs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint  TEXT NOT NULL UNIQUE,
    title        TEXT NOT NULL,
    kind         TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'open',
    task_id      TEXT,
    stream_id    TEXT,
    fixed_commit TEXT,
    fixed_at     TEXT,
    reopened     INTEGER NOT NULL DEFAULT 0,
    lesson       TEXT,
    sample       TEXT,
    first_seen   TEXT NOT NULL,
    last_seen    TEXT NOT NULL
  );
  CREATE TABLE bug_hits (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    bug_id     INTEGER NOT NULL REFERENCES bugs(id),
    task_id    TEXT,
    stream_id  TEXT,
    run_id     INTEGER,
    commit_sha TEXT,
    source     TEXT NOT NULL,
    flaky      INTEGER NOT NULL DEFAULT 0,
    at         TEXT NOT NULL
  );
  CREATE INDEX bug_hits_bug ON bug_hits (bug_id, id);
  `,
  },
  // 5: question types. The asker says what kind of answer it needs; Orchid alone picks the
  // Discord control for it (see src/ledger/questions.ts).
  {
    name: "question-kinds",
    sql: `
  ALTER TABLE questions ADD COLUMN kind TEXT NOT NULL DEFAULT 'confirm';
  ALTER TABLE questions ADD COLUMN default_answer TEXT;
  ALTER TABLE questions ADD COLUMN expires_at TEXT;
  ALTER TABLE questions ADD COLUMN multi INTEGER NOT NULL DEFAULT 0;
  UPDATE questions SET kind = 'choose' WHERE options != '[]';
  `,
  },
  // 6: one question per decision (subject), owner actions (the command a button runs), what an
  // answer unblocks, for "Waiting on you", and changing an answer: when it was acted on, and the
  // owner's notes (see src/ledger/questions.ts).
  {
    name: "question-subjects",
    sql: `
  ALTER TABLE questions ADD COLUMN subject TEXT;
  ALTER TABLE questions ADD COLUMN action TEXT;
  ALTER TABLE questions ADD COLUMN unblocks TEXT;
  ALTER TABLE questions ADD COLUMN acted_at TEXT;
  ALTER TABLE questions ADD COLUMN notes TEXT NOT NULL DEFAULT '[]';
  `,
  },
  // 7: the asker's recommended answer and its reason, and whether the owner's answer took it
  // (null when there was no recommendation), for the agreement rate on the board.
  {
    name: "question-recommendations",
    sql: `
  ALTER TABLE questions ADD COLUMN recommended TEXT;
  ALTER TABLE questions ADD COLUMN recommend_why TEXT;
  ALTER TABLE questions ADD COLUMN recommend_taken INTEGER;
  `,
  },
  // 8: who answered (src/authority): only the owner's answer moves a gate. Answers from before
  // this was recorded cannot be told apart from an agent's (orchid question answer had no role
  // check), so they stay NULL and count as nobody's; their gates ask again.
  {
    name: "question-answered-by",
    sql: `
  ALTER TABLE questions ADD COLUMN answered_by TEXT;
  `,
  },
  // Indexes for the bounded context (#247, docs/decisions/2026-12-08-bounded-initial-context.md):
  // the selection a fresh session gets reads unfinished tasks, the newest finished ones, the tasks
  // of open streams and the agents in listed worktrees, without scanning all of history. Indexes
  // only, IF NOT EXISTS: no row changes, and safe to run again.
  {
    name: "bounded-context-indexes",
    sql: `
  CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, milestone);
  CREATE INDEX IF NOT EXISTS tasks_updated ON tasks (updated_at);
  CREATE INDEX IF NOT EXISTS tasks_stream ON tasks (stream_id);
  CREATE INDEX IF NOT EXISTS streams_status ON streams (status);
  CREATE INDEX IF NOT EXISTS agents_worktree ON agents (worktree_path);
  `,
  },
  // Lookups that must not read all of history (#248): one stream's agents (Ledger.streamAgents,
  // the forum tags per stream) and the open questions and the answered ones of a subject (every ask, via planAskInput). Indexes only,
  // IF NOT EXISTS: no row changes, and safe to run again.
  {
    name: "history-lookup-indexes",
    sql: `
  CREATE INDEX IF NOT EXISTS agents_stream ON agents (stream_id, started_at);
  CREATE INDEX IF NOT EXISTS questions_status ON questions (status);
  CREATE INDEX IF NOT EXISTS questions_subject ON questions (subject);
  `,
  },
  // Runs by commit (#286 D2, #317): admission and `orchid ci sync` look up every run on one commit
  // (ledger.ts runsOnCommit, evidence.ts forgeRunsOn), and the flaky check reads runs on it too,
  // without scanning all of history. An index only, IF NOT EXISTS: no row changes.
  {
    name: "runs-commit-index",
    sql: `
  CREATE INDEX IF NOT EXISTS runs_commit ON runs (commit_sha);
  `,
  },
  // The model each session started on and why (#256, src/models/): the recorded reason, and the
  // same in plain words for the owner (model_why), with its role, agent and task,
  // so a session row joins its spend (cost_usd) to the task's outcome; and the task's latest model.
  // Rows from before stay NULL: their model was never recorded. Status and the dashboard look up
  // a stream editor's latest session and the orchestrator's by index, never by scanning (#248).
  {
    name: "session-models",
    sql: `
  ALTER TABLE sessions ADD COLUMN model TEXT;
  ALTER TABLE sessions ADD COLUMN model_reason TEXT;
  ALTER TABLE sessions ADD COLUMN model_why TEXT;
  ALTER TABLE sessions ADD COLUMN role TEXT;
  ALTER TABLE sessions ADD COLUMN agent_id TEXT;
  ALTER TABLE sessions ADD COLUMN task_id TEXT;
  ALTER TABLE tasks ADD COLUMN model TEXT;
  ALTER TABLE tasks ADD COLUMN model_reason TEXT;
  CREATE INDEX IF NOT EXISTS sessions_agent ON sessions (agent_id, started_at);
  CREATE INDEX IF NOT EXISTS sessions_role ON sessions (role, started_at);
  `,
  },
  // The exact thing an owner override is about (#451, src/ledger/override.ts): a commit, or a list of
  // unchecked points, as a field Orchid sets, so a gate matches its key exactly and never by a
  // substring of the question's text, which quotes the worker's own reason. Rows from before stay
  // NULL and count for no key: their gates ask again.
  {
    name: "question-override-key",
    sql: `
  ALTER TABLE questions ADD COLUMN override_key TEXT;
  `,
  },
  // Why a run's tree state is unknown (#537): git could not read the checkout (a clone Orchid
  // refused, a damaged index), said as that, never as a dirty tree. Rows from before stay NULL.
  {
    name: "run-tree-problem",
    sql: `
  ALTER TABLE runs ADD COLUMN tree_problem TEXT;
  `,
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** The ledger's schema version, without migrating it. */
export function schemaVersionOf(db: Database): number {
  return db.pragma("user_version", { simple: true }) as number;
}

/**
 * Bring the ledger up to `target` (the latest by default; tests pass a lower one to build an old
 * ledger). `backup` runs first when an existing ledger is about to change, so a failed update can
 * be rolled back to it (a migration cannot be undone in place).
 */
export function migrate(db: Database, target: number = MIGRATIONS.length, backup?: (from: number) => void): void {
  const current = schemaVersionOf(db);
  if (current > MIGRATIONS.length) {
    throw new Error(
      `Ledger schema version ${current} is newer than this Orchid (${MIGRATIONS.length}). Upgrade Orchid, or run \`orchid update\`; if an update was just rolled back, restore the ledger from .orchid/backups/.`,
    );
  }
  if (backup && current > 0 && current < target) backup(current);
  for (let v = current; v < target; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!.sql);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
