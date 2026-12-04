import type Database from "better-sqlite3";

export const AGENT_ROLES = ["orchestrator", "worker"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AGENT_STATUSES = ["queued", "running", "blocked", "stalled", "done", "failed", "abandoned"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** Statuses that mean the agent is finished; reconcile leaves these alone. */
export const TERMINAL_AGENT_STATUSES: readonly AgentStatus[] = ["done", "failed", "abandoned"];

export const TASK_STATUSES = ["todo", "running", "blocked", "done", "dropped"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const QUESTION_STATUSES = ["open", "answered", "cancelled"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const SESSION_END_REASONS = ["clear", "compact", "crash", "stop"] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

/**
 * Ordered migrations. Each runs once, in a transaction, and bumps
 * PRAGMA user_version to its index + 1. Never edit a released migration;
 * append a new one.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE agents (
    id            TEXT PRIMARY KEY,
    role          TEXT NOT NULL CHECK (role IN (${inList(AGENT_ROLES)})),
    task_id       TEXT,
    worktree_path TEXT,
    branch        TEXT,
    session_id    TEXT,
    pid           INTEGER,
    status        TEXT NOT NULL CHECK (status IN (${inList(AGENT_STATUSES)})),
    started_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    last_summary  TEXT
  );

  CREATE TABLE tasks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    roadmap_ref TEXT,
    status      TEXT NOT NULL CHECK (status IN (${inList(TASK_STATUSES)})),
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
    status             TEXT NOT NULL CHECK (status IN (${inList(QUESTION_STATUSES)})),
    answer             TEXT,
    discord_message_id TEXT,
    created_at         TEXT NOT NULL,
    answered_at        TEXT
  );

  CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,
    started_at    TEXT NOT NULL,
    ended_at      TEXT,
    end_reason    TEXT CHECK (end_reason IS NULL OR end_reason IN (${inList(SESSION_END_REASONS)})),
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
  // 2: checkpoints written by `orchid checkpoint`, and small supervisor settings.
  `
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
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Database.Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `Ledger schema version ${current} is newer than this Orchid (${MIGRATIONS.length}). Upgrade Orchid.`,
    );
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
