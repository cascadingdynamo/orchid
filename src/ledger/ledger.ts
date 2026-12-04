import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  AGENT_ROLES,
  AGENT_STATUSES,
  TASK_STATUSES,
  migrate,
  type AgentRole,
  type AgentStatus,
  type QuestionStatus,
  type TaskStatus,
} from "./schema.js";

export interface Agent {
  id: string;
  role: AgentRole;
  task_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  session_id: string | null;
  pid: number | null;
  status: AgentStatus;
  started_at: string;
  updated_at: string;
  last_summary: string | null;
}

export interface Task {
  id: string;
  title: string;
  roadmap_ref: string | null;
  status: TaskStatus;
  owner_agent: string | null;
  depends_on: string[];
  created_at: string;
  updated_at: string;
}

export interface Question {
  id: number;
  agent_id: string | null;
  text: string;
  options: string[];
  status: QuestionStatus;
  answer: string | null;
  discord_message_id: string | null;
  created_at: string;
  answered_at: string | null;
}

export interface LedgerEvent {
  id: number;
  ts: string;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface RegisterAgentInput {
  role: AgentRole;
  id?: string;
  task_id?: string;
  worktree_path?: string;
  branch?: string;
  session_id?: string;
  pid?: number;
  status?: AgentStatus;
  last_summary?: string;
}

export type AgentPatch = Partial<
  Pick<Agent, "task_id" | "worktree_path" | "branch" | "session_id" | "pid" | "status" | "last_summary">
>;

export interface AddTaskInput {
  id: string;
  title: string;
  roadmap_ref?: string;
  status?: TaskStatus;
  owner_agent?: string;
  depends_on?: string[];
}

export type TaskPatch = Partial<Pick<Task, "title" | "roadmap_ref" | "status" | "owner_agent" | "depends_on">>;

export interface LedgerOptions {
  /** Clock override for tests. */
  now?: () => Date;
  /** Who is writing, recorded on every event. */
  actor?: string;
}

const AGENT_PATCH_FIELDS = ["task_id", "worktree_path", "branch", "session_id", "pid", "status", "last_summary"] as const;

function assertOneOf<T extends string>(value: string, allowed: readonly T[], what: string): asserts value is T {
  if (!allowed.includes(value as T)) {
    throw new Error(`Invalid ${what} "${value}". Expected one of: ${allowed.join(", ")}`);
  }
}

/**
 * The project's source of truth. Every write is a transaction that also appends
 * to the events log, so the log always explains the current state.
 */
export class Ledger {
  readonly db: Database.Database;
  private readonly now: () => Date;
  private readonly actor: string;

  constructor(file: string, options: LedgerOptions = {}) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");
    migrate(this.db);
    this.now = options.now ?? (() => new Date());
    this.actor = options.actor ?? "cli";
  }

  close(): void {
    this.db.close();
  }

  private ts(): string {
    return this.now().toISOString();
  }

  private event(kind: string, payload: Record<string, unknown>, actor = this.actor): void {
    this.db
      .prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, ?, ?, ?)")
      .run(this.ts(), actor, kind, JSON.stringify(payload));
  }

  // ---- agents -------------------------------------------------------------

  registerAgent(input: RegisterAgentInput): Agent {
    assertOneOf(input.role, AGENT_ROLES, "role");
    const status = input.status ?? "queued";
    assertOneOf(status, AGENT_STATUSES, "agent status");
    return this.db.transaction(() => {
      const id = input.id ?? this.nextAgentId(input.role);
      if (this.getAgent(id)) throw new Error(`Agent ${id} already exists`);
      const ts = this.ts();
      this.db
        .prepare(
          `INSERT INTO agents (id, role, task_id, worktree_path, branch, session_id, pid, status, started_at, updated_at, last_summary)
           VALUES (@id, @role, @task_id, @worktree_path, @branch, @session_id, @pid, @status, @ts, @ts, @last_summary)`,
        )
        .run({
          id,
          role: input.role,
          task_id: input.task_id ?? null,
          worktree_path: input.worktree_path ?? null,
          branch: input.branch ?? null,
          session_id: input.session_id ?? null,
          pid: input.pid ?? null,
          status,
          ts,
          last_summary: input.last_summary ?? null,
        });
      const agent = this.getAgent(id)!;
      this.event("agent.registered", { agent });
      return agent;
    })();
  }

  updateAgent(id: string, patch: AgentPatch, actor?: string): Agent {
    if (patch.status !== undefined) assertOneOf(patch.status, AGENT_STATUSES, "agent status");
    return this.db.transaction(() => {
      const before = this.getAgent(id);
      if (!before) throw new Error(`No agent with id ${id}`);
      const changes: Record<string, unknown> = {};
      for (const field of AGENT_PATCH_FIELDS) {
        if (patch[field] !== undefined && patch[field] !== before[field]) changes[field] = patch[field];
      }
      if (Object.keys(changes).length === 0) return before;
      const sets = Object.keys(changes).map((f) => `${f} = @${f}`);
      this.db
        .prepare(`UPDATE agents SET ${sets.join(", ")}, updated_at = @updated_at WHERE id = @id`)
        .run({ ...changes, updated_at: this.ts(), id });
      const from = Object.fromEntries(Object.keys(changes).map((f) => [f, before[f as keyof Agent]]));
      this.event("agent.updated", { id, from, to: changes }, actor);
      return this.getAgent(id)!;
    })();
  }

  getAgent(id: string): Agent | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Agent | undefined;
  }

  listAgents(): Agent[] {
    return this.db.prepare("SELECT * FROM agents ORDER BY started_at, id").all() as Agent[];
  }

  private nextAgentId(role: AgentRole): string {
    const prefix = role === "orchestrator" ? "orch" : "worker";
    const ids = this.db.prepare("SELECT id FROM agents WHERE id LIKE ?").all(`${prefix}-%`) as { id: string }[];
    let n = 0;
    for (const { id } of ids) {
      const m = /-(\d+)$/.exec(id);
      if (m) n = Math.max(n, Number(m[1]));
    }
    return `${prefix}-${n + 1}`;
  }

  // ---- tasks --------------------------------------------------------------

  addTask(input: AddTaskInput): Task {
    const status = input.status ?? "todo";
    assertOneOf(status, TASK_STATUSES, "task status");
    return this.db.transaction(() => {
      if (this.getTask(input.id)) throw new Error(`Task ${input.id} already exists`);
      const ts = this.ts();
      this.db
        .prepare(
          `INSERT INTO tasks (id, title, roadmap_ref, status, owner_agent, depends_on, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.title,
          input.roadmap_ref ?? null,
          status,
          input.owner_agent ?? null,
          JSON.stringify(input.depends_on ?? []),
          ts,
          ts,
        );
      const task = this.getTask(input.id)!;
      this.event("task.added", { task });
      return task;
    })();
  }

  updateTask(id: string, patch: TaskPatch): Task {
    if (patch.status !== undefined) assertOneOf(patch.status, TASK_STATUSES, "task status");
    return this.db.transaction(() => {
      const before = this.getTask(id);
      if (!before) throw new Error(`No task with id ${id}`);
      const changes: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        const current = before[field as keyof Task];
        if (JSON.stringify(current) !== JSON.stringify(value)) changes[field] = value;
      }
      if (Object.keys(changes).length === 0) return before;
      const params: Record<string, unknown> = { ...changes, updated_at: this.ts(), id };
      if (params.depends_on) params.depends_on = JSON.stringify(params.depends_on);
      const sets = Object.keys(changes).map((f) => `${f} = @${f}`);
      this.db.prepare(`UPDATE tasks SET ${sets.join(", ")}, updated_at = @updated_at WHERE id = @id`).run(params);
      this.event("task.updated", { id, to: changes });
      return this.getTask(id)!;
    })();
  }

  getTask(id: string): Task | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      | (Omit<Task, "depends_on"> & { depends_on: string })
      | undefined;
    return row ? { ...row, depends_on: JSON.parse(row.depends_on) } : undefined;
  }

  listTasks(): Task[] {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY created_at, id").all() as (Omit<Task, "depends_on"> & {
      depends_on: string;
    })[];
    return rows.map((row) => ({ ...row, depends_on: JSON.parse(row.depends_on) }));
  }

  // ---- questions ----------------------------------------------------------

  askQuestion(input: { text: string; agent_id?: string; options?: string[] }): Question {
    return this.db.transaction(() => {
      const info = this.db
        .prepare(
          "INSERT INTO questions (agent_id, text, options, status, created_at) VALUES (?, ?, ?, 'open', ?)",
        )
        .run(input.agent_id ?? null, input.text, JSON.stringify(input.options ?? []), this.ts());
      const question = this.getQuestion(Number(info.lastInsertRowid))!;
      this.event("question.asked", { question });
      return question;
    })();
  }

  answerQuestion(id: number, answer: string): Question {
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (!q) throw new Error(`No question with id ${id}`);
      if (q.status !== "open") throw new Error(`Question ${id} is already ${q.status}`);
      this.db
        .prepare("UPDATE questions SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?")
        .run(answer, this.ts(), id);
      this.event("question.answered", { id, answer });
      return this.getQuestion(id)!;
    })();
  }

  getQuestion(id: number): Question | undefined {
    const row = this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as
      | (Omit<Question, "options"> & { options: string })
      | undefined;
    return row ? { ...row, options: JSON.parse(row.options) } : undefined;
  }

  listQuestions(status?: QuestionStatus): Question[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM questions WHERE status = ? ORDER BY id").all(status)
        : this.db.prepare("SELECT * FROM questions ORDER BY id").all()
    ) as (Omit<Question, "options"> & { options: string })[];
    return rows.map((row) => ({ ...row, options: JSON.parse(row.options) }));
  }

  // ---- events -------------------------------------------------------------

  /** Append a free-form event, for actors outside the typed operations above. */
  logEvent(kind: string, payload: Record<string, unknown> = {}, actor?: string): void {
    this.event(kind, payload, actor);
  }

  listEvents(options: { kind?: string; limit?: number } = {}): LedgerEvent[] {
    const limit = options.limit ?? 100;
    const rows = (
      options.kind
        ? this.db.prepare("SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?").all(options.kind, limit)
        : this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit)
    ) as (Omit<LedgerEvent, "payload"> & { payload: string })[];
    return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) })).reverse();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
