import { redactSecrets } from "./redact.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "../db/sqlite.js";
import { confirmTarget } from "./answer-how.js";
import { openLedgerDb } from "./open.js";
import { branchKey, holderConflict, placeClaimProblem, readPlace, type ClaimHolder, type HolderConflict, type PlaceClaim, type PlaceRead } from "./stream-place.js";
import type { PlaceOverlap } from "../authority/real-path.js";
import { hostname } from "node:os";
import type { EventPayload } from "./gate-names.js";
import { changeable, normalizeQuestion, noteable, planAsk, planAskInput, RepeatRefused, renderQuestionText, withFinding, tookRecommendation, type AskPlan, type QuestionInput, type QuestionKind } from "./questions.js";
import { isReservedTag, RESERVED_NAMES, requireOwner, ROLE_IDS, type Actor } from "../authority/index.js";
import { isOwnerEvent, isOwnerPiece, isOwnerSetting, noteOwnerWrite, PIECE_PREFIX } from "../authority/applied.js";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  AGENT_ROLES,
  AGENT_STATUSES,
  RISKS,
  SEVERITIES,
  STREAM_STATUSES,
  type StreamStatus,
  TASK_STATUSES,
  TERMINAL_AGENT_STATUSES,
  migrate,
  type Risk,
  type Severity,
  type AgentRole,
  type AgentStatus,
  type QuestionStatus,
  type SessionEndReason,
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
  stream_id: string | null;
  /** implementer (the stream's one editor) or reviewer (reads only). */
  kind: string;
}

/**
 * An agent id is a name, never a path: it becomes a folder (its cache), a socket's file name and a
 * part of settings keys (#106). Letters, digits, `_`, `.` and `-`, starting with a letter or digit,
 * no `..`, at most 64 characters.
 */
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Why `id` is not an agent id, or undefined. */
export function agentIdProblem(id: string): string | undefined {
  // Orchid's own askers ("heal:T7", "supervisor") are never an agent's id, whoever registers it (#317).
  if (isReservedTag(id)) return `Agent id ${JSON.stringify(id.slice(0, 80))} is reserved for Orchid's own askers (an id with ":", ${RESERVED_NAMES.join(", ")}, or a name starting with "owner"). Pick a plain id, or leave out --id.`;
  // "orchestrator" and "worker" are what Orchid calls an agent with no row of its own: a row under one could pass for it (#318).
  if (ROLE_IDS.includes(id.toLowerCase())) return `Agent id ${JSON.stringify(id)} is the name Orchid gives an agent with no id of its own. Pick another id, or leave out --id.`;
  if (!AGENT_ID_PATTERN.test(id) || id.includes("..")) return `Agent id ${JSON.stringify(id.slice(0, 80))} is not a name: use letters, digits, _, . and -, starting with a letter or digit, no "..", at most 64 characters.`;
  return undefined;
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
  /** fix or feature (or a lane the config adds). */
  lane: string;
  severity: Severity;
  /** Higher runs sooner within a lane. */
  priority: number;
  parent: string | null;
  plan_path: string | null;
  risk: Risk | null;
  size: string | null;
  stream_id: string | null;
  /** GitHub issue number, for tasks that came from an issue. */
  issue: number | null;
  milestone: string | null;
  /** Queue order: lower was queued earlier. */
  seq: number;
  /** The model its implementer last started on, and why (#256); null before one did. */
  model?: string | null;
  model_reason?: string | null;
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
  /** What kind of answer it needs: confirm, choose, text or poll. */
  kind: QuestionKind;
  /** For a poll: the answer if nobody votes before `expires_at`. */
  default_answer: string | null;
  expires_at: string | null;
  /** For a poll: more than one option may be picked. */
  multi: boolean;
  /** The decision's key: a new question with the same one updates this one. */
  subject: string | null;
  /** For an owner action: the orchid command its button runs, as words. */
  action: string[] | null;
  /** What the answer lets go ahead. */
  unblocks: string | null;
  /** When the answer was acted on (relayed to the orchestrator, or applied); until then it can be replaced. */
  acted_at: string | null;
  /** The owner's notes on it, oldest first. */
  notes: string[];
  /** The asker's recommended answer, in the form an answer takes; shown first, never applied. */
  recommended: string | null;
  /** Why, in one line. */
  recommend_why: string | null;
  /** Whether the owner's answer took the recommendation; null while open or with none. */
  recommend_taken: boolean | null;
  /** "owner" when the owner answered; null while open, and for answers from before it was recorded. */
  answered_by: string | null;
  /**
   * For an owner override (src/ledger/override.ts): the exact commit or points it is about, set by
   * Orchid. Gates match it exactly, never the text, which quotes an agent's reason (#451).
   */
  override_key: string | null;
}

export type AskOutcome = "new" | "updated" | "same";

/** One branch in one worktree, working through its tasks with at most one editing agent. */
export interface Stream {
  id: string;
  display_name: string;
  lane: string;
  status: StreamStatus;
  branch: string | null;
  worktree: string | null;
  milestone: string | null;
  /** The area this stream owns (path globs such as `web/**`). */
  owned_paths: string[];
  depends_on: string[];
  created_at: string;
  updated_at: string;
}

export interface AddStreamInput {
  id: string;
  display_name?: string;
  lane?: string;
  status?: StreamStatus;
  branch?: string;
  worktree?: string;
  milestone?: string;
  owned_paths?: string[];
  depends_on?: string[];
}

export type StreamPatch = Partial<Omit<Stream, "id" | "created_at" | "updated_at">>;

/** One `orchid run`: the evidence a task's done gate looks for. */
export interface Run {
  id: number;
  task_id: string | null;
  stream_id: string | null;
  kind: string;
  command: string;
  cwd: string;
  branch: string | null;
  commit_sha: string | null;
  /** 1 if the working tree had no uncommitted changes when the run started; 0 if it had; null when unknown. */
  clean: number | null;
  /** Why `clean` is unknown: what kept Orchid from reading the tree (#537). */
  tree_problem: string | null;
  exit_code: number | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  log_path: string | null;
}

/**
 * What a run's listing says about its tree (#537): nothing when it was clean, "dirty tree" only when
 * git said it had changes, and why when git couldn't read it. A tree Orchid couldn't read is never
 * shown as a dirty one.
 */
export function runTreeNote(r: Pick<Run, "clean" | "tree_problem">): string {
  if (r.clean === 1) return "";
  if (r.clean === 0) return " (dirty tree)";
  return r.tree_problem ? ` (couldn't read the tree: ${r.tree_problem})` : " (tree not read)";
}

export interface StartRunInput {
  task_id?: string;
  stream_id?: string;
  kind: string;
  command: string;
  cwd: string;
  branch?: string;
  commit_sha?: string;
  clean?: boolean;
  /** Why `clean` is unknown (git couldn't read the tree); kept only when `clean` is unset. */
  tree_problem?: string;
  log_path?: string;
}

export interface LedgerEvent {
  id: number;
  ts: string;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface Checkpoint {
  id: number;
  ts: string;
  session_id: string | null;
  source: "agent" | "auto";
  note: string;
  decisions: string[];
  next_steps: string[];
}

export interface SessionRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  end_reason: SessionEndReason | null;
  tokens_at_end: number | null;
  compactions: number;
  source: string | null;
  /** The session's estimated API spend so far (#142), whatever the billing; null before its first turn. */
  cost_usd: number | null;
  /** The model it runs on (#256): asked for at its start, then as Claude Code reported it; null when unknown. */
  model?: string | null;
  /** Why that model, in one line ("role default (implementer: standard)"). */
  model_reason?: string | null;
  /** orchestrator, or the worker role; with the agent and task it worked for. */
  role?: string | null;
  agent_id?: string | null;
  task_id?: string | null;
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
  stream_id?: string;
  kind?: string;
}

export type AgentPatch = Partial<
  Pick<Agent, "task_id" | "worktree_path" | "branch" | "session_id" | "pid" | "status" | "last_summary" | "stream_id" | "kind">
>;

export interface AddTaskInput {
  id: string;
  title: string;
  roadmap_ref?: string;
  status?: TaskStatus;
  owner_agent?: string;
  depends_on?: string[];
  lane?: string;
  severity?: Severity;
  priority?: number;
  parent?: string;
  plan_path?: string;
  risk?: Risk;
  size?: string;
  stream_id?: string;
  issue?: number;
  milestone?: string;
}

export type TaskPatch = Partial<
  Pick<
    Task,
    | "title"
    | "roadmap_ref"
    | "status"
    | "owner_agent"
    | "depends_on"
    | "lane"
    | "severity"
    | "priority"
    | "parent"
    | "plan_path"
    | "risk"
    | "size"
    | "stream_id"
    | "issue"
    | "milestone"
  >
>;

export interface LedgerOptions {
  /** Clock override for tests. */
  now?: () => Date;
  /** Who is writing, recorded on every event. */
  actor?: string;
  /**
   * The project's main checkout, for the place-and-branch rule (src/ledger/stream-place.ts). By
   * default the folder above `.orchid/` when the file is `<root>/.orchid/orchid.db`, as projectPaths makes it.
   */
  root?: string;
}

export { branchKey } from "./stream-place.js";

/** Ledger.openReadOnly's option: not in LedgerOptions, so only that one opener sets it. */
const READ_ONLY = Symbol("read-only ledger");

/** A stream open's reservation of its branch and place while it makes the place (Ledger.reservePlace). */
const CLAIM_PREFIX = "stream.claim:";
/** A reservation older than this, or held by a process that is gone, is taken to be left behind. */
const CLAIM_STALE_MS = 60 * 60_000;
/** How far ahead of this clock a reservation may be dated (clocks between processes on one host agree). */
const CLAIM_FUTURE_MS = 60_000;

/** The fields `patch` changes on `before` (undefined values left out, as updateStream writes them). */
function streamChanges(before: Stream, patch: StreamPatch): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (JSON.stringify(before[field as keyof Stream]) !== JSON.stringify(value)) changes[field] = value;
  }
  return changes;
}

/**
 * The branch and place `patch` makes stream `before` claim, or undefined when it claims nothing new:
 * only when it stays or comes alive and its branch or place changes, or it comes back to life.
 */
function streamClaimOf(before: Stream, patch: StreamPatch): PlaceClaim | undefined {
  const changes = streamChanges(before, patch);
  const dead = (st: string) => st === "merged" || st === "dropped";
  const status = (changes.status as string | undefined) ?? before.status;
  if (dead(status) || !("branch" in changes || "worktree" in changes || dead(before.status))) return undefined;
  return {
    id: before.id,
    branch: "branch" in changes ? (changes.branch as string | null) : before.branch,
    worktree: "worktree" in changes ? (changes.worktree as string | null) : before.worktree,
  };
}

/** Whether process `pid` (on this host) is running: a process we may not signal still runs. */
function processRuns(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The project root a ledger file at `<root>/.orchid/orchid.db` belongs to, or undefined. */
function rootOf(file: string): string | undefined {
  if (file === ":memory:" || path.basename(file) !== "orchid.db" || path.basename(path.dirname(file)) !== ".orchid") return undefined;
  return path.dirname(path.dirname(file));
}

/** The finished and the active agent statuses as SQL lists (fixed strings from the schema, never input). */
const TERMINAL_IN = TERMINAL_AGENT_STATUSES.map((s) => `'${s}'`).join(", ");
const ACTIVE_IN = AGENT_STATUSES.filter((s) => !TERMINAL_AGENT_STATUSES.includes(s)).map((s) => `'${s}'`).join(", ");

const AGENT_PATCH_FIELDS = ["task_id", "worktree_path", "branch", "session_id", "pid", "status", "last_summary", "stream_id", "kind"] as const;

function assertOneOf<T extends string>(value: string, allowed: readonly T[], what: string): asserts value is T {
  if (!allowed.includes(value as T)) {
    throw new Error(`Invalid ${what} "${value}". Expected one of: ${allowed.join(", ")}`);
  }
}

/**
 * The project's source of truth. Every write is a transaction that also appends
 * to the events log, so the log always explains the current state.
 */
export interface OwnerQuestionRow {
  id: number;
  status: string;
  answer: string | null;
  answered_by: string | null;
  answered_at: string | null;
}

export interface OwnerState {
  questions: OwnerQuestionRow[];
  settings: { key: string; value: string }[];
  events: { id: number; ts: string; actor: string; kind: string; payload: string }[];
  lastEvent: number;
  /** How many events exist in the window read: fewer than the ids span means some were deleted. */
  eventCount: number;
  /** Every task's and stream's status, so the watch can put back what a forged owner action moved. */
  tasks: { id: string; status: string }[];
  streams: { id: string; status: string }[];
  /** Every plan piece's row: the watch judges the ones the owner settled (isOwnerPiece). */
  pieces: { key: string; value: string }[];
}

/** The first string after every string that starts with `prefix`, for a key range (`>= prefix AND < end`). */
const prefixEnd = (prefix: string) => prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

/**
 * What an unreadable depends_on reads as (#299): one dependency that is never done, so the deps
 * gate and stream merges fail closed on a row nobody can read. Not a valid task or stream id.
 */
export const UNREADABLE_DEPENDENCY = "(unreadable depends_on)";

/** The last malformed-row event the owner was told about (Ledger.takeMalformedNotes). */
const MALFORMED_TOLD = "ledger.malformed.told";

export class Ledger {
  readonly db: Database;
  private readonly now: () => Date;
  private readonly actor: string;

  /** The database file, resolved: owner writes are noted per ledger (src/authority/applied.ts). */
  readonly file: string;
  /** The project's main checkout, when known (LedgerOptions.root): the place-and-branch rule judges places against it. */
  private readonly root: string | undefined;

  constructor(file: string, options: LedgerOptions = {}) {
    this.file = file === ":memory:" ? file : path.resolve(file);
    const readOnly = (options as { [READ_ONLY]?: boolean })[READ_ONLY] === true;
    if (file !== ":memory:" && !readOnly) mkdirSync(path.dirname(file), { recursive: true });
    this.db = openLedgerDb(file, { readOnly });
    try {
      if (!readOnly) migrate(this.db, undefined, file === ":memory:" ? undefined : (from) => backupLedger(this.db, file, from));
    } catch (err) {
      // A ledger refused (one from a newer Orchid, say) leaves no open handle behind (#178).
      this.db.close();
      throw err;
    }
    this.now = options.now ?? (() => new Date());
    this.actor = options.actor ?? "cli";
    this.root = options.root ?? rootOf(this.file);
  }

  /**
   * The one read-only way to open a ledger (#332), for diagnostics (`orchid doctor` and what it
   * reads): no migration, no backup, no folder made, and SQLite refuses every write. A ledger from
   * a newer Orchid is still refused; one from an older Orchid is read as it is, so a read that needs
   * a newer column fails, and the caller says it could not read it.
   */
  static openReadOnly(file: string): Ledger {
    return new Ledger(file, { [READ_ONLY]: true } as LedgerOptions);
  }

  close(): void {
    this.db.close();
  }

  /** False once closed: recurring work that touches the ledger stops then (src/db/ticks.ts). */
  get isOpen(): boolean {
    return this.db.open;
  }

  private ts(): string {
    return this.now().toISOString();
  }

  private event(kind: string, payload: Record<string, unknown>, actor = this.actor): void {
    const info = this.db
      .prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, ?, ?, ?)")
      .run(this.ts(), actor, kind, JSON.stringify(payload));
    if (isOwnerEvent(kind, actor)) this.afterCommit(() => noteOwnerWrite(this.file, `event:${Number(info.lastInsertRowid)}`));
  }

  /**
   * Run `fn` once this write is committed (never for one rolled back), as the caller it was made for:
   * the Discord interaction or agent call in effect now, not at the commit. The owner writes noted
   * for the daemon's watch go through here, so a write rolled back leaves no note (#506 review L1).
   */
  private afterCommit(fn: () => void): void {
    const asNow = AsyncLocalStorage.snapshot();
    this.db.afterCommit(() => asNow(fn));
  }

  /**
   * An owner-attributed write this process made: noted for the daemon's watch
   * (src/authority/applied.ts), and, when a Discord interaction asked for it, recorded with that
   * interaction's id.
   */
  private ownerWrote(what: string): void {
    this.afterCommit(() => {
      const by = noteOwnerWrite(this.file, what);
      if (by) this.event("authority.owner_applied", { what, interaction: by.id, via: by.via }, "supervisor");
    });
  }

  /**
   * An owner decision made outside a question, such as an inbox card's Promote or Drop: recorded
   * the way an answer is (authority.owner_applied, with the Discord interaction that asked for it).
   */
  ownerApplied(what: string): void {
    this.ownerWrote(what);
  }

  // ---- agents -------------------------------------------------------------

  registerAgent(input: RegisterAgentInput): Agent {
    assertOneOf(input.role, AGENT_ROLES, "role");
    const status = input.status ?? "queued";
    assertOneOf(status, AGENT_STATUSES, "agent status");
    return this.db.transaction(() => {
      const id = input.id ?? this.nextAgentId(input.role);
      const bad = agentIdProblem(id);
      if (bad) throw new Error(bad);
      if (this.getAgent(id)) throw new Error(`Agent ${id} already exists`);
      const ts = this.ts();
      this.db
        .prepare(
          `INSERT INTO agents (id, role, task_id, worktree_path, branch, session_id, pid, status, started_at, updated_at, last_summary, stream_id, kind)
           VALUES (@id, @role, @task_id, @worktree_path, @branch, @session_id, @pid, @status, @ts, @ts, @last_summary, @stream_id, @kind)`,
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
          stream_id: input.stream_id ?? null,
          kind: input.kind ?? "implementer",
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
      // A finished agent no longer beats; drop its heartbeat (round 4: 23 stale keys).
      if (changes.status === "done" || changes.status === "failed" || changes.status === "abandoned") for (const key of ["heartbeat", "doing"]) this.setSetting(`${key}:${id}`, undefined);
      return this.getAgent(id)!;
    })();
  }

  getAgent(id: string): Agent | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Agent | undefined;
  }

  /** Every agent, or with `active` only those not done, failed or abandoned (bounded by the work in flight). */
  listAgents(options: { active?: boolean } = {}): Agent[] {
    const where = options.active ? `WHERE status IN (${ACTIVE_IN})` : "";
    return this.db.prepare(`SELECT * FROM agents ${where} ORDER BY started_at, id`).all() as Agent[];
  }

  /** How many agents have finished (done, failed or abandoned), counted in SQL. */
  finishedAgentCount(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE status IN (${TERMINAL_IN})`).get() as { n: number };
    return Number(row.n);
  }

  private nextAgentId(role: AgentRole): string {
    const prefix = role === "orchestrator" ? "orch" : "worker";
    // The highest <prefix>-<n> in SQL (#248): one row back, not every agent id ever registered.
    // Only ids that are exactly <prefix>-<digits> count; GLOB is case-sensitive, as ids are.
    const row = this.db
      .prepare("SELECT MAX(CAST(substr(id, ?) AS INTEGER)) AS n FROM agents WHERE id GLOB ? AND substr(id, ?) NOT GLOB '*[^0-9]*'")
      .get(prefix.length + 2, `${prefix}-[0-9]*`, prefix.length + 2) as { n: number | null };
    return `${prefix}-${Number(row.n ?? 0) + 1}`;
  }

  // ---- tasks --------------------------------------------------------------

  addTask(input: AddTaskInput): Task {
    const status = input.status ?? "ready";
    assertOneOf(status, TASK_STATUSES, "task status");
    if (input.severity !== undefined) assertOneOf(input.severity, SEVERITIES, "severity");
    if (input.risk !== undefined) assertOneOf(input.risk, RISKS, "risk");
    return this.db.transaction(() => {
      if (this.getTask(input.id)) throw new Error(`Task ${input.id} already exists`);
      const ts = this.ts();
      this.db
        .prepare(
          `INSERT INTO tasks (id, title, roadmap_ref, status, owner_agent, depends_on, created_at, updated_at,
             lane, severity, priority, parent, plan_path, risk, size, stream_id, issue, milestone, seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM tasks))`,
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
          input.lane ?? "feature",
          input.severity ?? "normal",
          input.priority ?? 0,
          input.parent ?? null,
          input.plan_path ?? null,
          input.risk ?? null,
          input.size ?? null,
          input.stream_id ?? null,
          input.issue ?? null,
          input.milestone ?? null,
        );
      const task = this.getTask(input.id)!;
      this.event("task.added", { task });
      return task;
    })();
  }

  updateTask(id: string, patch: TaskPatch): Task {
    if (patch.status !== undefined) assertOneOf(patch.status, TASK_STATUSES, "task status");
    if (patch.severity !== undefined) assertOneOf(patch.severity, SEVERITIES, "severity");
    if (patch.risk != null) assertOneOf(patch.risk, RISKS, "risk");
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
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? this.taskFromRow(row) : undefined;
  }

  /** The start of the current run. Unrelated edits also move updated_at. */
  taskRunningSince(task: Task): string {
    const row = this.db.prepare(
      "SELECT ts FROM events WHERE kind = 'task.updated' AND json_valid(payload) AND json_extract(payload, '$.id') = ? AND json_extract(payload, '$.to.status') = 'running' ORDER BY id DESC LIMIT 1",
    ).get(task.id) as { ts: string } | undefined;
    return row?.ts ?? task.created_at;
  }

  /** Every task ever. O(history): a view that must stay bounded selects in SQL (src/ledger/context.ts). */
  listTasks(): Task[] {
    return (this.db.prepare("SELECT * FROM tasks ORDER BY created_at, id").all() as TaskRow[]).map((r) => this.taskFromRow(r));
  }

  /** The tasks in any of `statuses`, oldest first, read through the tasks_status index. */
  tasksWithStatus(statuses: readonly TaskStatus[]): Task[] {
    if (!statuses.length) return [];
    const marks = statuses.map(() => "?").join(", ");
    return (this.db.prepare(`SELECT * FROM tasks WHERE status IN (${marks}) ORDER BY created_at, id`).all(...statuses) as TaskRow[]).map((r) => this.taskFromRow(r));
  }

  // ---- questions ----------------------------------------------------------

  askQuestion(input: QuestionInput): Question {
    return this.ask(input).question;
  }

  /**
   * Ask the owner, one question per decision (planAsk in src/ledger/questions.ts): a question that
   * restates or shares a subject with an open one updates it in place, so #inbox keeps one
   * message per decision.
   */
  ask(input: QuestionInput): { question: Question; outcome: AskOutcome; why?: string } {
    const q = normalizeQuestion(input, Date.parse(this.ts()));
    const asked = typeof input.text === "string" ? input.text : renderQuestionText(input.text);
    if (q.action?.[0] === "task" && q.action[1] === "promote") {
      const task = this.getTask(q.action[2] ?? "");
      if (task && task.status !== "inbox") throw new Error(`${task.id} is already ${task.status}, so there is nothing to promote and nothing to ask.`);
    }
    let refused: RepeatRefused | undefined;
    const planned = (): AskPlan | undefined => {
      try {
        const existing = planAskInput(asked, q.subject, {
          openQuestions: () => this.listQuestions("open"),
          question: (id) => this.getQuestion(id),
          answeredWithSubject: (subject) => this.answeredQuestionsWithSubject(subject),
        });
        return planAsk(q, existing, asked, (a) => this.getAgent(a)?.task_id);
      } catch (err) {
        if (!(err instanceof RepeatRefused)) throw err;
        refused = err;
        return undefined;
      }
    };
    const result = this.db.transaction(() => {
      const plan = planned();
      if (!plan) return undefined;
      // An override's key never changes (#451): a card the owner saw for one commit must not come to
      // mean another. askOwnerOverride cancels the old question and asks anew; anything else is refused.
      if ((plan.do === "same" || (plan.do === "update" && !plan.finding)) && (this.getQuestion(plan.id)!.override_key ?? null) !== q.override_key) {
        throw new Error(`Question #${plan.id} is about another key; an override question's key never changes. Cancel it and ask again.`);
      }
      if (plan.do === "same") return { question: this.getQuestion(plan.id)!, outcome: "same" as const };
      const action = q.action ? JSON.stringify(q.action) : null;
      if (plan.do === "update") {
        const before = this.getQuestion(plan.id)!;
        // A finding on Orchid's shared card keeps Orchid's lead line and options, quotes the finding
        // and says whose it is (#285 F3).
        const text = plan.finding ? withFinding(before.text, plan.finding, q.text) : q.text;
        this.db
          .prepare(
            "UPDATE questions SET text = ?, options = ?, kind = ?, expires_at = ?, multi = ?, subject = COALESCE(?, subject), action = ?, unblocks = COALESCE(?, unblocks), recommended = ?, recommend_why = ? WHERE id = ?",
          )
          .run(text, JSON.stringify(q.options), q.kind, q.expires_at, q.multi ? 1 : 0, q.subject, action, q.unblocks, q.recommended, q.recommend_why, plan.id);
        const question = this.getQuestion(plan.id)!;
        this.event("question.updated", { id: plan.id, from: before.text, why: plan.why, by: q.agent_id ?? "orchestrator" });
        // A pending terminal confirm for this question named a choice as it stood: it is stale now
        // (its Run would be refused for the new revision), so it is cancelled, not left saying the old option (#503).
        for (const card of this.listQuestions("open")) {
          if (confirmTarget(card) !== plan.id) continue;
          this.db.prepare("UPDATE questions SET status = 'cancelled', answered_at = ? WHERE id = ?").run(this.ts(), card.id);
          this.event("question.cancelled", { id: card.id, why: `question #${plan.id} was asked again` });
        }
        return { question, outcome: "updated" as const, why: plan.why };
      }
      const info = this.db
        .prepare(
          "INSERT INTO questions (agent_id, text, options, status, created_at, kind, default_answer, expires_at, multi, subject, action, unblocks, recommended, recommend_why, override_key) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(q.agent_id ?? null, q.text, JSON.stringify(q.options), this.ts(), q.kind, q.default_answer, q.expires_at, q.multi ? 1 : 0, q.subject, action, q.unblocks, q.recommended, q.recommend_why, q.override_key);
      const question = this.getQuestion(Number(info.lastInsertRowid))!;
      this.event("question.asked", { question });
      return { question, outcome: "new" as const };
    })();
    if (result) return result;
    // A refused repeat is counted for the owner-load measure (#285 F7), then refused.
    const r = refused!;
    this.event("question.repeat_refused", { id: r.id, how: r.how, subject: r.subject, asker: q.agent_id ?? null });
    throw r;
  }

  /** The owner answers (src/authority): anyone else is refused here, whatever path they came by. */
  answerQuestion(id: number, answer: string, by: Actor): Question {
    requireOwner(by, "question.answer");
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (!q) throw new Error(`No question with id ${id}`);
      if (q.status !== "open") throw new Error(`Question ${id} is already ${q.status}`);
      this.db
        .prepare("UPDATE questions SET status = 'answered', answer = ?, answered_at = ?, recommend_taken = ?, answered_by = 'owner' WHERE id = ?")
        .run(answer, this.ts(), takenFlag(q, answer), id);
      this.event("question.answered", { id, answer, by: by.id, ...(q.recommended ? { recommended: q.recommended, took: tookRecommendation(q, answer) } : {}) }, by.id);
      this.ownerWrote(`question:${id}`);
      return this.getQuestion(id)!;
    })();
  }

  /**
   * The owner changes their answer within `windowMs` of first answering (questions.changeWindowMinutes).
   * The new answer replaces the old one. If the old one was already acted on, the outcome is
   * "relay": the orchestrator undoes it the git way (a revert PR, a restored branch, a superseding
   * release). Reverting an older decision is a new request, not a change.
   */
  changeAnswer(id: number, answer: string, windowMs: number, by: Actor): { question: Question; outcome: "replaced" | "relay"; from: string } {
    requireOwner(by, "question.answer");
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (!q) throw new Error(`No question with id ${id}`);
      if (q.status !== "answered") throw new Error(`Question ${id} is ${q.status}, not answered`);
      if (!changeable(q, windowMs, Date.parse(this.ts()))) {
        throw new Error(`Question #${id} was answered too long ago to change. To revert that decision, ask for it in #orchestrator as a new request.`);
      }
      const from = q.answer ?? "";
      const outcome = q.acted_at ? ("relay" as const) : ("replaced" as const);
      this.db.prepare("UPDATE questions SET answer = ?, recommend_taken = ?, answered_by = 'owner' WHERE id = ?").run(answer, takenFlag(q, answer), id);
      // Telling a worker No used up nothing: a command that never ran, allowed after all, may still run once (#708).
      if (q.agent_id?.startsWith("approval:") && from === "Deny") this.unmarkActed(id);
      this.event("question.answer_changed", { id, from, to: answer, outcome });
      this.ownerWrote(`question:${id}`);
      return { question: this.getQuestion(id)!, outcome, from };
    })();
  }

  /** The answer was acted on: from now on a change goes to the orchestrator instead of replacing it. */
  markActed(id: number): void {
    this.db.prepare("UPDATE questions SET acted_at = COALESCE(acted_at, ?) WHERE id = ?").run(this.ts(), id);
  }

  /** An answer taken for something that then did not happen: it is unused again, in the ledger, so a restart keeps it. A yes a run has used stays used. */
  unmarkActed(id: number): void {
    if (this.eventsSince(0, "approval.used").some((e) => e.payload.question === id)) return;
    this.db.prepare("UPDATE questions SET acted_at = NULL WHERE id = ?").run(id);
  }

  /** Offer a recommended answer on an open question: shown with ⭐, never picked for the owner (#621). */
  recommendAnswer(id: number, recommended: string, why: string, by: string, reason: string): Question {
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (q?.status !== "open") throw new Error(`Question #${id} is not open.`);
      this.db.prepare("UPDATE questions SET recommended = ?, recommend_why = ? WHERE id = ?").run(recommended, why, id);
      this.event("question.updated", { id, from: q.text, why: reason, by });
      return this.getQuestion(id)!;
    })();
  }

  /** The owner's note on a question, passed to the orchestrator with the answer. */
  addQuestionNote(id: number, note: string, windowMs: number): Question {
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (!q) throw new Error(`No question with id ${id}`);
      if (!note.trim()) throw new Error("The note is empty.");
      // A later word on an old decision is new input for the orchestrator, not part of the decision.
      if (!noteable(q, windowMs, Date.parse(this.ts()))) throw new Error(`Question #${id} was answered too long ago for notes. Say it in #orchestrator instead.`);
      this.db.prepare("UPDATE questions SET notes = ? WHERE id = ?").run(JSON.stringify([...q.notes, note.trim()]), id);
      this.event("question.noted", { id, note: note.trim() });
      return this.getQuestion(id)!;
    })();
  }

  /**
   * A question's revision: the id of its last question.asked or question.updated event. Every
   * re-ask moves it, whatever changed, and no agent picks it; a printed `--choice` is bound to it
   * (src/ledger/answer-how.ts choiceStamp). 0 for a question with no such event.
   */
  questionRevision(id: number): number {
    const row = this.db
      .prepare(
        "SELECT MAX(id) AS id FROM events WHERE (kind = 'question.asked' AND json_valid(payload) AND json_extract(payload, '$.question.id') = ?) OR (kind = 'question.updated' AND json_valid(payload) AND json_extract(payload, '$.id') = ?)",
      )
      .get(id, id) as { id: number | null };
    return row.id ?? 0;
  }

  /** A question with its revision, as the terminal renders it (src/ledger/answer-how.ts). */
  withRevision<T extends Question>(q: T): T & { revision: number } {
    return { ...q, revision: this.questionRevision(q.id) };
  }

  getQuestion(id: number): Question | undefined {
    const row = this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as RawQuestion | undefined;
    return row ? parseQuestion(row) : undefined;
  }

  /** The owner's answered questions with this subject, through the subject index (planAskInput). */
  answeredQuestionsWithSubject(subject: string): Question[] {
    return (this.db.prepare("SELECT * FROM questions WHERE subject = ? AND status = 'answered' ORDER BY id").all(subject) as RawQuestion[]).map(parseQuestion);
  }

  listQuestions(status?: QuestionStatus): Question[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM questions WHERE status = ? ORDER BY id").all(status)
        : this.db.prepare("SELECT * FROM questions ORDER BY id").all()
    ) as RawQuestion[];
    return rows.map(parseQuestion);
  }

  /** Take back an open question. `why` is kept with it, and shown by `orchid question show`. */
  cancelQuestion(id: number, why?: string): Question {
    return this.db.transaction(() => {
      const q = this.getQuestion(id);
      if (!q) throw new Error(`No question with id ${id}`);
      if (q.status !== "open") return q;
      this.db.prepare("UPDATE questions SET status = 'cancelled', answered_at = ? WHERE id = ?").run(this.ts(), id);
      this.event("question.cancelled", { id, ...(why ? { why } : {}) });
      return this.getQuestion(id)!;
    })();
  }

  setQuestionMessage(id: number, discordMessageId: string): void {
    this.db.prepare("UPDATE questions SET discord_message_id = ? WHERE id = ?").run(discordMessageId, id);
  }

  // ---- checkpoints ----------------------------------------------------------

  addCheckpoint(input: {
    note: string;
    decisions?: string[];
    next_steps?: string[];
    session_id?: string;
    source?: "agent" | "auto";
  }): Checkpoint {
    if (!input.note.trim()) throw new Error("A checkpoint needs a note");
    return this.db.transaction(() => {
      const info = this.db
        .prepare(
          "INSERT INTO checkpoints (ts, session_id, source, note, decisions, next_steps) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          this.ts(),
          input.session_id ?? null,
          input.source ?? "agent",
          input.note,
          JSON.stringify(input.decisions ?? []),
          JSON.stringify(input.next_steps ?? []),
        );
      const cp = this.getCheckpoint(Number(info.lastInsertRowid))!;
      this.event("checkpoint", { id: cp.id, source: cp.source, session_id: cp.session_id });
      return cp;
    })();
  }

  getCheckpoint(id: number): Checkpoint | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(id) as RawCheckpoint | undefined;
    return row ? parseCheckpoint(row) : undefined;
  }

  /** The newest checkpoint, preferring one the agent wrote over an automatic one. */
  latestCheckpoint(options: { source?: "agent" | "auto" } = {}): Checkpoint | undefined {
    const row = (
      options.source
        ? this.db.prepare("SELECT * FROM checkpoints WHERE source = ? ORDER BY id DESC LIMIT 1").get(options.source)
        : this.db.prepare("SELECT * FROM checkpoints ORDER BY id DESC LIMIT 1").get()
    ) as RawCheckpoint | undefined;
    return row ? parseCheckpoint(row) : undefined;
  }

  // ---- sessions -----------------------------------------------------------

  /** Record an orchestrator session. Starting a session that exists only updates its source. */
  startSession(id: string, source: string): SessionRow {
    return this.db.transaction(() => {
      if (this.getSession(id)) {
        this.db.prepare("UPDATE sessions SET source = ?, ended_at = NULL, end_reason = NULL WHERE id = ?").run(source, id);
      } else {
        this.db.prepare("INSERT INTO sessions (id, started_at, source) VALUES (?, ?, ?)").run(id, this.ts(), source);
      }
      this.event("session.started", { id, source });
      return this.getSession(id)!;
    })();
  }

  /**
   * `windowTokens` is the session's context window, and `trigger` what ended it (for a clear: the
   * clear trigger, such as task_boundary or context; otherwise `reason`), so a run report can say
   * why each session ended (#637).
   */
  endSession(id: string, reason: SessionEndReason, tokensAtEnd?: number, detail: { windowTokens?: number; trigger?: string } = {}): void {
    this.db.transaction(() => {
      const row = this.getSession(id);
      if (!row) this.db.prepare("INSERT INTO sessions (id, started_at) VALUES (?, ?)").run(id, this.ts());
      if (row?.ended_at) return;
      this.db
        .prepare("UPDATE sessions SET ended_at = ?, end_reason = ?, tokens_at_end = ? WHERE id = ?")
        .run(this.ts(), reason, tokensAtEnd ?? null, id);
      this.event("session.ended", { id, reason, trigger: detail.trigger ?? reason, tokens_at_end: tokensAtEnd ?? null, window_tokens: detail.windowTokens ?? null });
    })();
  }

  recordCompaction(id: string, preTokens?: number): SessionRow {
    return this.db.transaction(() => {
      if (!this.getSession(id)) this.db.prepare("INSERT INTO sessions (id, started_at) VALUES (?, ?)").run(id, this.ts());
      this.db.prepare("UPDATE sessions SET compactions = compactions + 1 WHERE id = ?").run(id);
      this.event("session.compacted", { id, pre_tokens: preTokens ?? null });
      return this.getSession(id)!;
    })();
  }

  /** A row for the session, made now if it has none (a worker's, whose start startSession does not record). */
  ensureSession(id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO sessions (id, started_at) VALUES (?, ?)").run(id, this.ts());
  }

  /** The session's estimated spend so far, in USD (src/streams/spend.ts). */
  setSessionCost(id: string, usd: number): void {
    if (!this.getSession(id)) this.db.prepare("INSERT INTO sessions (id, started_at) VALUES (?, ?)").run(id, this.ts());
    this.db.prepare("UPDATE sessions SET cost_usd = ? WHERE id = ?").run(usd, id);
  }

  /**
   * The project's estimated spend in `month` (YYYY-MM, UTC), in USD, for one kind of billing (#142):
   * API and subscription spend are kept apart, so only API-billed turns count toward an API budget.
   * NaN when the stored value is not a number of 0 or more: callers fail closed on it.
   */
  spent(month: string, billing: "api" | "subscription"): number {
    const raw = this.getSetting(spentKey(month, billing));
    if (raw === undefined) return 0;
    const n = Number(raw);
    return raw.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : Number.NaN;
  }

  /** Add to the month's spend; an unreadable value is left as it is (spent() reports it). */
  addSpent(month: string, billing: "api" | "subscription", usd: number): void {
    const now = this.spent(month, billing);
    if (Number.isNaN(now)) return;
    this.setSetting(spentKey(month, billing), String(now + usd));
  }

  /** The month's API-billed spend (spent(month, "api")). */
  apiSpent(month: string): number {
    return this.spent(month, "api");
  }

  addApiSpent(month: string, usd: number): void {
    this.addSpent(month, "api", usd);
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
  }

  /** The orchestrator's open sessions. A worker's session row (role set, #256) is its pool's to end, not a /clear's or a restart's. */
  openSessions(): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions WHERE ended_at IS NULL AND (role IS NULL OR role = 'orchestrator') ORDER BY started_at DESC").all() as SessionRow[];
  }

  // ---- streams ------------------------------------------------------------

  /**
   * `options.place`: the stream's place as readPlace found it. Read here when not given; inside an
   * outer write transaction it must be given, read before that transaction opened (git never runs
   * under the write lock).
   */
  addStream(input: AddStreamInput, options: { place?: PlaceRead } = {}): Stream {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(input.id)) {
      throw new Error(`Stream name "${input.id}" must be a short slug: lowercase letters, digits and dashes.`);
    }
    const status = input.status ?? "open";
    assertOneOf(status, STREAM_STATUSES, "stream status");
    const live = status !== "merged" && status !== "dropped";
    const place = live ? (options.place ?? this.placeFor({ id: input.id, branch: input.branch, worktree: input.worktree })) : undefined;
    return this.db.transaction(() => {
      if (this.getStream(input.id)) throw new Error(`Stream ${input.id} already exists`);
      if (live) this.requireClaim({ id: input.id, branch: input.branch, worktree: input.worktree }, place);
      this.takeOwnReservation(input.id);
      if (input.depends_on) this.assertStreamDependencies(input.id, input.depends_on);
      const ts = this.ts();
      this.db
        .prepare(
          `INSERT INTO streams (id, display_name, lane, status, branch, worktree, milestone, owned_paths, depends_on, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.display_name ?? input.id,
          input.lane ?? "feature",
          status,
          input.branch ?? null,
          input.worktree ?? null,
          input.milestone ?? null,
          JSON.stringify(input.owned_paths ?? []),
          JSON.stringify(input.depends_on ?? []),
          ts,
          ts,
        );
      const stream = this.getStream(input.id)!;
      this.event("stream.added", { stream });
      return stream;
    })();
  }

  /** `options.place` as for addStream: read before any write transaction when the update claims a place. */
  updateStream(id: string, patch: StreamPatch, options: { place?: PlaceRead } = {}): Stream {
    if (patch.status !== undefined) assertOneOf(patch.status, STREAM_STATUSES, "stream status");
    // What git says about the place is read now, before the transaction (never under the write lock).
    const first = this.getStream(id);
    const ahead = first ? streamClaimOf(first, patch) : undefined;
    const place = options.place ?? (ahead ? this.placeFor(ahead) : undefined);
    return this.db.transaction(() => {
      const before = this.getStream(id);
      if (!before) throw new Error(`No stream with id ${id}`);
      if (patch.depends_on) this.assertStreamDependencies(id, patch.depends_on);
      const changes = streamChanges(before, patch);
      if (Object.keys(changes).length === 0) return before;
      // A branch and place are claimed when either changes, or when a merged or dropped stream comes
      // back to life: the one rule (src/ledger/stream-place.ts) judges the pair as it will stand.
      // A live stream moving between live states (waiting to open, open to blocked) claims nothing
      // new: refusing it would wedge a ledger from before #317 (sharedBranches, orchid doctor).
      // The place read before the transaction must be the one the claim names now (the rule checks).
      const claim = streamClaimOf(before, patch);
      if (claim) this.requireClaim(claim, place);
      const params: Record<string, unknown> = { ...changes, updated_at: this.ts(), id };
      for (const f of ["owned_paths", "depends_on"]) if (params[f]) params[f] = JSON.stringify(params[f]);
      const sets = Object.keys(changes).map((f) => `${f} = @${f}`);
      this.db.prepare(`UPDATE streams SET ${sets.join(", ")}, updated_at = @updated_at WHERE id = @id`).run(params);
      this.event("stream.updated", { id, to: changes });
      return this.getStream(id)!;
    })();
  }

  /** The place a claim needs read (one with a branch and a place), read now; undefined when it needs none. */
  private placeFor(claim: PlaceClaim, make = false): PlaceRead | undefined {
    return !make && claim.branch && claim.worktree ? readPlace(claim.worktree) : undefined;
  }


  /**
   * One branch belongs to one live stream (#317), and a stream's place holds the branch it records
   * (#332): the rule is src/ledger/stream-place.ts, asked here inside addStream's and updateStream's
   * own transactions (the authority), and by callers before they make anything on disk
   * (streamPlaceProblem). A merged or dropped stream's branch and place are free again.
   */
  private requireClaim(claim: PlaceClaim, place: PlaceRead | undefined, make = false): void {
    const problem = this.claimProblem(claim, place, make);
    if (problem) throw new Error(problem);
  }

  /** The rule's answer for `claim` against the live streams and opens being made: why not, or undefined. */
  private claimProblem(claim: PlaceClaim, place: PlaceRead | undefined, make = false): string | undefined {
    return placeClaimProblem(claim, this.claimHolders(claim.id), { root: this.root, make, place });
  }

  /** The rule's holder half for `claim` (holderConflict): the live stream or open being made that has its branch or place. */
  private claimHolder(claim: PlaceClaim): HolderConflict | undefined {
    return holderConflict(claim, this.claimHolders(claim.id));
  }

  /**
   * Why stream `claim.id` may not have this branch and place, or undefined when it may
   * (src/ledger/stream-place.ts). Reads the place with git: never inside a write transaction.
   */
  streamPlaceProblem(claim: PlaceClaim, options: { make?: boolean } = {}): string | undefined {
    const place = this.placeFor(claim, options.make);
    return placeClaimProblem(claim, this.claimHolders(claim.id), { root: this.root, make: options.make, place });
  }

  /** Why stream `id` may not have `branch` (another live stream's, or one being opened), or undefined when it may. */
  branchProblem(id: string, branch: string | null | undefined): string | undefined {
    return branch ? this.streamPlaceProblem({ id, branch }) : undefined;
  }

  /** The live stream, or open being made, other than `id` whose branch is `branch` (as branchKey compares them), if any. */
  branchHolder(id: string, branch: string | null | undefined): string | undefined {
    return branch ? this.claimHolder({ id, branch })?.holder.id : undefined;
  }

  /** The live stream, or open being made, other than `id` whose place `dir` is, lies in or holds (the rule's holder half), if any. */
  placeHolder(id: string, dir: string): string | undefined {
    return this.claimHolder({ id, worktree: dir })?.holder.id;
  }

  /** What a claim by `id` must not take: the other live streams, then the other opens still making their places. */
  private claimHolders(id: string): ClaimHolder[] {
    const live = this.db
      .prepare("SELECT id, branch, worktree FROM streams WHERE id != ? AND status NOT IN ('merged', 'dropped') ORDER BY created_at, id")
      .all(id) as unknown as ClaimHolder[];
    return [...live, ...this.liveReservations().filter((r) => r.id !== id)];
  }

  /** Tokens of the reservations this Ledger made (reservePlace): addStream takes only its own. */
  private readonly reservations = new Map<string, string>();

  /**
   * Reserve stream `claim.id`'s branch and place while `stream open` makes the place (#332 item 1),
   * judged by the rule in the same write transaction. Until it is released, or addStream records the
   * stream, every other claim of that branch or place is refused, so no other open can take a place
   * this one made (and might remove on a refusal). A reservation left by a process that is gone, or
   * older than an hour, no longer counts.
   */
  reservePlace(claim: PlaceClaim, options: { make?: boolean } = {}): { release: () => void } {
    const key = CLAIM_PREFIX + claim.id;
    const token = `${process.pid} ${hostname()} ${Math.random().toString(36).slice(2)}`;
    const place = this.placeFor(claim, options.make);
    this.transaction(() => {
      if (this.getStream(claim.id)) throw new Error(`Stream ${claim.id} already exists`);
      if (this.liveReservations().some((r) => r.id === claim.id)) throw new Error(`Stream ${claim.id} is being opened by another orchid process.`);
      this.requireClaim(claim, place, options.make);
      const value = JSON.stringify({ branch: claim.branch ?? null, worktree: claim.worktree ?? null, token, at: Date.now() });
      this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    });
    this.reservations.set(claim.id, token);
    return {
      release: () => {
        if (this.reservations.get(claim.id) !== token) return;
        this.reservations.delete(claim.id);
        this.db.prepare("DELETE FROM kv WHERE key = ? AND json_valid(value) AND json_extract(value, '$.token') = ?").run(key, token);
      },
    };
  }

  /** addStream's step: a live reservation of `id` must be this Ledger's own, and is then used up. */
  private takeOwnReservation(id: string): void {
    const held = this.liveReservations().find((r) => r.id === id);
    if (held && held.token !== this.reservations.get(id)) throw new Error(`Stream ${id} is being opened by another orchid process.`);
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(CLAIM_PREFIX + id);
    this.reservations.delete(id);
  }

  /** The reservations that still count: their process is running (on this host) and they are under an hour old. */
  private liveReservations(): (ClaimHolder & { token: string })[] {
    const out: (ClaimHolder & { token: string })[] = [];
    for (const { key, value } of this.settingsWithPrefix(CLAIM_PREFIX)) {
      let r: { branch?: unknown; worktree?: unknown; token?: unknown; at?: unknown };
      try {
        r = JSON.parse(value) as typeof r;
      } catch {
        continue;
      }
      // Over an hour old, or dated ahead of now (a clock set back, or a forged row): it does not count.
      if (typeof r.token !== "string" || typeof r.at !== "number" || Date.now() - r.at > CLAIM_STALE_MS || r.at > Date.now() + CLAIM_FUTURE_MS) continue;
      const [pid, host] = r.token.split(" ");
      if (host === hostname() && !processRuns(Number(pid))) continue;
      out.push({
        id: key.slice(CLAIM_PREFIX.length),
        branch: typeof r.branch === "string" ? r.branch : null,
        worktree: typeof r.worktree === "string" ? r.worktree : null,
        making: true,
        token: r.token,
      });
    }
    return out;
  }

  /** Live streams that share a branch (as branchKey compares them): a ledger from before #317 may hold some. */
  sharedBranches(): { branch: string; streams: string[] }[] {
    const groups = new Map<string, { branch: string; streams: string[] }>();
    for (const s of this.listStreams({ open: true })) {
      if (!s.branch) continue;
      const g = groups.get(branchKey(s.branch)) ?? { branch: s.branch, streams: [] };
      g.streams.push(s.id);
      groups.set(branchKey(s.branch), g);
    }
    return [...groups.values()].filter((g) => g.streams.length > 1);
  }

  /**
   * The one check on a stream's depends_on (#317), run by every write of it (and by `stream open` before it makes anything): each id names a
   * stream, none is the stream itself, and following the dependencies from any of them never
   * leads back to it. An empty list is fine (it clears them).
   */
  assertStreamDependencies(id: string, depends: string[]): void {
    for (const dep of depends) {
      if (dep === id) throw new Error(`Stream ${id} can't depend on itself.`);
      if (!this.getStream(dep)) throw new Error(`Stream ${id} can't depend on ${dep}: there is no stream ${dep}.`);
    }
    for (const dep of depends) {
      // Walk from dep along its dependencies; reaching id means the new edge closes a cycle.
      const seen = new Set<string>();
      const walk = (at: string, trail: string[]): string[] | undefined => {
        if (at === id) return trail;
        if (seen.has(at)) return undefined;
        seen.add(at);
        for (const next of this.getStream(at)?.depends_on ?? []) {
          const found = walk(next, [...trail, next]);
          if (found) return found;
        }
        return undefined;
      };
      const path = walk(dep, [dep]);
      if (path) throw new Error(`Stream ${id} can't depend on ${dep}: ${dep} already depends on ${id} (${path.join(" → ")}).`);
    }
  }

  getStream(id: string): Stream | undefined {
    const row = this.db.prepare("SELECT * FROM streams WHERE id = ?").get(id) as RawStream | undefined;
    return row ? this.streamFromRow(row) : undefined;
  }

  /** Every stream, or with `open` only those not merged or dropped (through the streams_status index). */
  listStreams(options: { open?: boolean } = {}): Stream[] {
    const where = options.open ? `WHERE status IN (${STREAM_STATUSES.filter((s) => s !== "merged" && s !== "dropped").map((s) => `'${s}'`).join(", ")})` : "";
    return (this.db.prepare(`SELECT * FROM streams ${where} ORDER BY created_at, id`).all() as RawStream[]).map((r) => this.streamFromRow(r));
  }

  // ---- runs ---------------------------------------------------------------

  startRun(input: StartRunInput): Run {
    return this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO runs (task_id, stream_id, kind, command, cwd, branch, commit_sha, clean, tree_problem, started_at, log_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.task_id ?? null,
          input.stream_id ?? null,
          input.kind,
          input.command,
          input.cwd,
          input.branch ?? null,
          input.commit_sha ?? null,
          input.clean === undefined ? null : input.clean ? 1 : 0,
          input.clean === undefined ? (input.tree_problem ?? null) : null,
          this.ts(),
          input.log_path ?? null,
        );
      const run = this.getRun(Number(info.lastInsertRowid))!;
      this.event("run.started", { id: run.id, task_id: run.task_id, kind: run.kind, command: redactSecrets(run.command), commit: run.commit_sha });
      return run;
    })();
  }

  finishRun(id: number, exitCode: number, durationMs: number): Run {
    return this.db.transaction(() => {
      this.db.prepare("UPDATE runs SET exit_code = ?, ended_at = ?, duration_ms = ? WHERE id = ?").run(exitCode, this.ts(), durationMs, id);
      const run = this.getRun(id);
      if (!run) throw new Error(`No run with id ${id}`);
      this.event("run.finished", { id, task_id: run.task_id, kind: run.kind, exit_code: exitCode, duration_ms: durationMs });
      return run;
    })();
  }

  getRun(id: number): Run | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Run | undefined;
  }

  listRuns(options: { task_id?: string; limit?: number } = {}): Run[] {
    const limit = options.limit ?? 50;
    const rows = (
      options.task_id
        ? this.db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT ?").all(options.task_id, limit)
        : this.db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit)
    ) as Run[];
    return rows.reverse();
  }

  /** Every run on exactly this commit, under any task, oldest first. */
  runsOnCommit(commitSha: string): Run[] {
    return this.db.prepare("SELECT * FROM runs WHERE commit_sha = ? ORDER BY id").all(commitSha) as Run[];
  }

  /** A passing run of the task on exactly this commit, from a clean tree: the done gate's evidence. */
  passingRun(taskId: string, commitSha: string, kind?: string): Run | undefined {
    // Without a kind, any run but a `check` run: checks look at the diff, they don't test it.
    return (
      kind
        ? this.db.prepare("SELECT * FROM runs WHERE task_id = ? AND commit_sha = ? AND clean = 1 AND exit_code = 0 AND kind = ? ORDER BY id DESC LIMIT 1").get(taskId, commitSha, kind)
        : this.db
            .prepare("SELECT * FROM runs WHERE task_id = ? AND commit_sha = ? AND clean = 1 AND exit_code = 0 AND kind != 'check' ORDER BY id DESC LIMIT 1")
            .get(taskId, commitSha)
    ) as Run | undefined;
  }

  // ---- key/value ------------------------------------------------------------

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  /** The settings whose key starts with `prefix` (non-empty), as a range on the key. */
  settingsWithPrefix(prefix: string): { key: string; value: string }[] {
    if (!prefix) throw new Error("settingsWithPrefix needs a prefix");
    return this.db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key").all(prefix, prefixEnd(prefix)) as { key: string; value: string }[];
  }

  setSetting(key: string, value: string | undefined): void {
    // A plan piece settled by the owner, or unsettled again, is the owner's decision (isOwnerPiece).
    const piece = key.startsWith(PIECE_PREFIX) && (isOwnerPiece(value) || isOwnerPiece(this.getSetting(key)));
    if (value === undefined) this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    if (isOwnerSetting(key) || piece) this.ownerWrote(`setting:${key}`);
  }

  // ---- the owner watch (src/authority/watch.ts) ----------------------------

  /** Every question's answer fields, the owner's settings, and owner-labelled events after `afterEvent`. */
  ownerState(afterEvent: number): OwnerState {
    // The last id first: an event written while this reads is left for the next read, not skipped.
    const lastEvent = this.lastEventId() ?? 0;
    const questions = this.db.prepare("SELECT id, status, answer, answered_by, answered_at FROM questions").all() as unknown as OwnerQuestionRow[];
    const settings = (this.db.prepare("SELECT key, value FROM kv").all() as unknown as { key: string; value: string }[]).filter((r) => isOwnerSetting(r.key));
    const all = this.db.prepare("SELECT id, ts, actor, kind, payload FROM events WHERE id > ? AND id <= ? ORDER BY id").all(afterEvent, lastEvent) as unknown as { id: number; ts: string; actor: string; kind: string; payload: string }[];
    const events = all.filter((e) => isOwnerEvent(e.kind, e.actor));
    const tasks = this.db.prepare("SELECT id, status FROM tasks").all() as unknown as { id: string; status: string }[];
    const streams = this.db.prepare("SELECT id, status FROM streams").all() as unknown as { id: string; status: string }[];
    return { questions, settings, events, lastEvent, eventCount: all.length, tasks, streams, pieces: this.settingsWithPrefix(PIECE_PREFIX) };
  }

  /** Put a task's status back as it was before a forged owner action. For the watch only. */
  restoreTaskStatus(id: string, status: string): void {
    this.db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, id);
  }

  /**
   * Put a stream's status back as it was before a forged owner action (#374; #317 class 5). Putting
   * a merged or dropped stream back to a live status revives it, so the rule's holder half
   * (claimHolder) judges it in the same write transaction as the write: when another live stream,
   * or an open being made, now has its branch, or a place that is, lies inside or holds this one's
   * (#410), nothing is written and `held` names it, its branch or its place, how the places lie and
   * this stream's own place (`own`). Nothing else refuses a put-back: what the stream's own place has checked out
   * (another branch, none, or a read that fails) takes nothing from another stream, and refusing on
   * it would let a forged drop stick. It reads no place. For the watch only.
   */
  restoreStreamStatus(id: string, status: string): { held?: { by: string; making: boolean; branch?: string; place?: string; overlap?: PlaceOverlap; own?: string } } {
    return this.db.transaction(() => {
      const before = this.getStream(id);
      if (!before) return {};
      const claim = streamClaimOf(before, { status: status as Stream["status"] });
      const held = claim ? this.claimHolder(claim) : undefined;
      if (held) return { held: { by: held.holder.id, making: held.holder.making === true, branch: held.branch, place: held.place, overlap: held.overlap, own: held.place ? (claim?.worktree ?? undefined) : undefined } };
      this.db.prepare("UPDATE streams SET status = ? WHERE id = ?").run(status, id);
      return {};
    })();
  }

  /** Put a question's answer fields back as they were (no row before: open, unanswered). For the watch only. */
  restoreAnswer(id: number, row: OwnerQuestionRow | undefined): void {
    this.db
      .prepare("UPDATE questions SET status = ?, answer = ?, answered_by = ?, answered_at = ? WHERE id = ?")
      .run(row?.status ?? "open", row?.answer ?? null, row?.answered_by ?? null, row?.answered_at ?? null, id);
  }

  /** Remove a forged event. For the watch only. */
  dropEvent(id: number): void {
    this.db.prepare("DELETE FROM events WHERE id = ?").run(id);
  }

  // ---- rows to objects ----------------------------------------------------

  /**
   * A tasks row as a Task: the one place depends_on is parsed (#299). Every reader of task rows
   * goes through it (getTask, listTasks, streamTasks, context.ts, inbox.ts).
   */
  taskFromRow(row: TaskRow): Task {
    return { ...row, depends_on: this.listField("task", row.id, "depends_on", row.depends_on, [UNREADABLE_DEPENDENCY]) };
  }

  /** A streams row as a Stream, its JSON lists read the same careful way. */
  streamFromRow(row: RawStream): Stream {
    return {
      ...row,
      owned_paths: this.listField("stream", row.id, "owned_paths", row.owned_paths, []),
      depends_on: this.listField("stream", row.id, "depends_on", row.depends_on, [UNREADABLE_DEPENDENCY]),
    };
  }

  /** Unreadable rows met by a read, waiting to be logged (flushMalformed), and the keys already logged. */
  private readonly malformedPending = new Map<string, { table: "task" | "stream"; id: string; field: string; value: string }>();
  private readonly malformedLogged = new Set<string>();

  /**
   * A JSON list column. A value that is not a list of strings (a hand edit, a bad import) reads as
   * `fallback`, so one bad row can't take down every view that lists tasks: a depends_on as one
   * unfinished dependency (UNREADABLE_DEPENDENCY), so the row fails closed, never as "no
   * dependencies". A read writes nothing (the dashboard stays read-only, and a read may sit inside a
   * transaction that rolls back): it only remembers the row, and flushMalformed logs it.
   */
  private listField(table: "task" | "stream", id: string, field: string, text: string, fallback: string[]): string[] {
    const list = jsonList(text);
    if (list) return list;
    const key = `${table}:${id}:${field}`;
    if (!this.malformedLogged.has(key) && !this.malformedPending.has(key)) this.malformedPending.set(key, { table, id, field, value: String(text).slice(0, 200) });
    return [...fallback];
  }

  /**
   * Log the unreadable rows reads have met, one event each (task.malformed or stream.malformed), so
   * they can be found and fixed; `orchid status` tells the owner once (takeMalformedNotes). For
   * callers that may write: reconcile and status. A row counts as logged only once its event is in,
   * and never inside a transaction that could roll the event back (it is tried again later).
   */
  flushMalformed(): void {
    if (!this.malformedPending.size || this.db.inTransaction) return;
    for (const [key, row] of [...this.malformedPending]) {
      try {
        const kind = `${row.table}.malformed`;
        const logged = this.db
          .prepare(`SELECT 1 FROM events WHERE kind = ? AND json_valid(payload) AND json_extract(payload, '$.${row.table}') = ? AND json_extract(payload, '$.field') = ? LIMIT 1`)
          .get(kind, row.id, row.field);
        if (!logged) this.event(kind, { [row.table]: row.id, field: row.field, value: row.value }, "ledger");
        this.malformedPending.delete(key);
        this.malformedLogged.add(key);
      } catch {
        // Logging is a courtesy: the read went on, and the next flush tries again.
      }
    }
  }

  /**
   * One line per unreadable row logged since the owner was last told, then marks them told: each
   * malformed event reaches the owner once (`orchid status`), not on every read.
   */
  takeMalformedNotes(): string[] {
    this.flushMalformed();
    const after = Number(this.getSetting(MALFORMED_TOLD) ?? 0) || 0;
    const rows = this.db.prepare("SELECT * FROM events WHERE kind IN ('task.malformed', 'stream.malformed') AND id > ? ORDER BY id").all(after) as { id: number; kind: string; payload: string }[];
    if (!rows.length) return [];
    this.setSetting(MALFORMED_TOLD, String(rows.at(-1)!.id));
    return rows.flatMap((r) => {
      let p: { task?: string; stream?: string; field?: string; value?: string };
      try {
        p = JSON.parse(r.payload) as typeof p;
      } catch {
        return [];
      }
      const value = `("${p.value ?? ""}")`;
      if (p.task) return [`Task ${p.task}: its ${p.field} in the ledger can't be read ${value}, so it waits as if on an unfinished task. Set it again: orchid task update ${p.task} --depends <ids>.`];
      if (p.field === "owned_paths") return [`Stream ${p.stream}: its owned_paths in the ledger can't be read ${value}, so it owns no paths. Set them again: orchid stream update ${p.stream} --owns <paths>.`];
      return [`Stream ${p.stream}: its ${p.field} in the ledger can't be read ${value}, so it stays waiting. Set it again: orchid stream update ${p.stream} --depends <streams>; once those have merged, open it: orchid stream update ${p.stream} --status open.`];
    });
  }

  // ---- lookups bounded by what they ask for (#248) -------------------------
  // Each answers one stream's, task's or prefix's question through an index, so a view that asks
  // it once per stream or per task stays linear in history, never quadratic.

  /** One stream's tasks, oldest first. */
  streamTasks(streamId: string): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE stream_id = ? ORDER BY created_at, id").all(streamId) as TaskRow[]).map((r) => this.taskFromRow(r));
  }

  /** How many task ids start with `prefix` (case-sensitive), as a range on the primary key. */
  countTasksWithPrefix(prefix: string): number {
    if (!prefix) return Number((this.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n);
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id >= ? AND id < ?").get(prefix, prefixEnd(prefix)) as { n: number }).n);
  }

  /** One stream's agents, oldest first. */
  streamAgents(streamId: string): Agent[] {
    return this.db.prepare("SELECT * FROM agents WHERE stream_id = ? ORDER BY started_at, id").all(streamId) as Agent[];
  }

  /** The stream's implementer at work now (the oldest, if several), other than `except`. */
  runningEditor(streamId: string, except?: string): Agent | undefined {
    return this.db
      .prepare("SELECT * FROM agents WHERE status = 'running' AND stream_id = ? AND kind = 'implementer' AND id != ? ORDER BY started_at, id LIMIT 1")
      .get(streamId, except ?? "") as Agent | undefined;
  }

  // ---- events -------------------------------------------------------------

  /**
   * Append a free-form event, for actors outside the typed operations above. A gate event's `gate`
   * must be a GateName (#191): an unlisted name, or one held in a plain string, is a type error, and
   * so is any `gate` under a kind that might be a gate event (a plain string, a union; EventPayload).
   */
  logEvent<K extends string>(kind: K, payload?: EventPayload<K>, actor?: string): void {
    this.event(kind, payload ?? {}, actor);
  }

  /**
   * The newest `limit` events, oldest first: all, one kind, or with `task` only those whose payload
   * names that task (filtered in SQL, #248).
   */
  listEvents(options: { kind?: string; limit?: number; task?: string; exclude?: readonly string[] } = {}): LedgerEvent[] {
    const limit = options.limit ?? 100;
    // An empty kind means no filter, as it always has.
    const kind = options.kind || undefined;
    // `exclude` drops those kinds when no one kind is asked for.
    const exclude = kind === undefined ? (options.exclude ?? []) : [];
    const where = [
      kind !== undefined ? "kind = ?" : "",
      exclude.length ? `kind NOT IN (${exclude.map(() => "?").join(", ")})` : "",
      options.task !== undefined ? "(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.task') END) = ?" : "",
    ].filter(Boolean);
    const params = [kind, ...exclude, options.task].filter((x): x is string => x !== undefined);
    const rows = this.db.prepare(`SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...params, limit) as (Omit<LedgerEvent, "payload"> & { payload: string })[];
    return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) })).reverse();
  }

  /** Events newer than the given id, oldest first. */
  eventsSince(id: number, kind?: string): LedgerEvent[] {
    const rows = (
      kind
        ? this.db.prepare("SELECT * FROM events WHERE id > ? AND kind = ? ORDER BY id").all(id, kind)
        : this.db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id").all(id)
    ) as (Omit<LedgerEvent, "payload"> & { payload: string })[];
    return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  lastEventId(): number {
    const row = this.db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number | null };
    return row.id ?? 0;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

/** A tasks row as SQLite returns it: depends_on is still JSON text. */
export type TaskRow = Omit<Task, "depends_on"> & { depends_on: string };

/** A JSON list of strings, or undefined when the text is not one (bad JSON, an object, numbers). */
function jsonList(text: string | null): string[] | undefined {
  try {
    const v: unknown = JSON.parse(text ?? "");
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
  } catch {
    return undefined;
  }
}

type RawStream = Omit<Stream, "owned_paths" | "depends_on"> & { owned_paths: string; depends_on: string };

type RawQuestion = Omit<Question, "options" | "multi" | "action" | "notes" | "recommend_taken"> & {
  options: string;
  multi: number;
  action: string | null;
  notes: string;
  recommend_taken: number | null;
};

function parseQuestion(row: RawQuestion): Question {
  return {
    ...row,
    options: JSON.parse(row.options),
    multi: !!row.multi,
    action: row.action ? (JSON.parse(row.action) as string[]) : null,
    notes: JSON.parse(row.notes ?? "[]") as string[],
    recommend_taken: row.recommend_taken === null || row.recommend_taken === undefined ? null : !!row.recommend_taken,
    answered_by: row.answered_by ?? null,
    override_key: row.override_key ?? null,
  };
}

/** The recommend_taken column for an answer: 1, 0, or null when the question had no recommendation. */
function takenFlag(q: Question, answer: string): number | null {
  const took = tookRecommendation(q, answer);
  return took === null ? null : took ? 1 : 0;
}


type RawCheckpoint = Omit<Checkpoint, "decisions" | "next_steps"> & { decisions: string; next_steps: string };

function parseCheckpoint(row: RawCheckpoint): Checkpoint {
  return { ...row, decisions: JSON.parse(row.decisions), next_steps: JSON.parse(row.next_steps) };
}

/**
 * Copy the ledger before a migration, to <ledger dir>/backups/orchid-v<from>-<time>.db. A rolled
 * back update restores the newest one taken after it was applied (src/update/keeper.ts).
 */
export function backupLedger(db: Database, file: string, from: number): string | undefined {
  const dir = path.join(path.dirname(file), "backups");
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `orchid-v${from}-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  if (existsSync(target)) return undefined;
  try {
    db.prepare("VACUUM INTO ?").run(target);
    return target;
  } catch (err) {
    throw new Error(`Could not back up the ledger before migrating it (${(err as Error).message}); nothing was changed.`);
  }
}

/** The kv key of a month's spend for one kind of billing (#142). */
export function spentKey(month: string, billing: "api" | "subscription"): string {
  return `${billing}.spent.${month}`;
}
