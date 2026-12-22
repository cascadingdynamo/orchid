import { execGit } from "../git/daemon-git.js";
import { isMainPlace } from "../git/admin.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { samePlace, tryReal } from "./real-path.js";
import path from "node:path";
import { fromGit } from "../git/reported-path.js";

/**
 * Who is calling: the owner, the orchestrator or a worker. Every authority check in Orchid asks
 * this one function (docs/decisions/2026-12-05-one-authority-check.md), so the answer cannot
 * differ between the CLI, the hooks and the ledger.
 *
 * The answer comes from what Orchid knows, never from what the caller says
 * (docs/decisions/2026-12-09-identity-from-orchids-records.md, #317 class 5):
 * - a call through the daemon is the session the daemon bound its socket to (`bound`);
 * - a process of an agent session (a hook, say) is the session the supervisor recorded when it
 *   started it, proved by the key only that session's environment holds (SessionRecord);
 * - a shell with no agent's variables is the owner, or `unconfirmed` while a supervisor runs.
 * An agent process the supervisor has no record of, while it runs, is a worker with no name.
 * Only with no supervisor at all (a plain Claude Code session and its subagents, nothing
 * sandboxed and no daemon to protect) are the variables read as labels, as before.
 * `ORCHID_ACTOR` labels only the owner's own commands; in an agent's environment it is ignored.
 */

/**
 * `unconfirmed`: a shell with no agent's variables while a supervisor runs for the project. It may
 * be the owner's terminal, or an agent that dropped its variables (agents run as the owner's
 * user); Orchid cannot tell, so it gets no owner power and its owner-only commands become a
 * Discord confirm (src/authority/confirm.ts).
 */
export type ActorKind = "owner" | "orchestrator" | "worker" | "unconfirmed";

/** Set by the CLI for itself while a supervisor runs (src/cli/app.ts): never inherited as power, only as its lack. */
export const UNCONFIRMED_VAR = "ORCHID_UNCONFIRMED";

/** The variable that carries a session's key (SessionRecord): set only in that session's environment. */
export const SESSION_KEY_VAR = "ORCHID_SESSION_KEY";

/** The variable that labels the owner's own commands ("owner (Discord)"); ignored for agents. */
export const OWNER_LABEL_VAR = "ORCHID_ACTOR";

export interface Actor {
  kind: ActorKind;
  /** A label for the ledger: "owner", "owner (Discord)", "orchestrator", "worker", or the worker's agent id. */
  id: string;
  /** The supervised session, when there is one. */
  session?: string;
  /** The ledger agent, when Orchid can tell which one it is. */
  agent?: string;
  /** The task the caller works on: its agent row's, or the bound session's. */
  task?: string;
  /**
   * The call runs in that agent's own worktree and names it by its exact session (not its id):
   * the two signals agree. A check that only a given agent may pass asks for this (review-gate.ts).
   */
  placed?: boolean;
  /** An id Orchid refused to use for this caller (a reserved or malformed agent row id), for the note (#318). */
  declined?: string;
}

/** The owner, for code that acts for them (a Discord answer, the daemon running an owner action). */
export const OWNER: Actor = Object.freeze({ kind: "owner", id: "owner" }) as Actor;

/** The variables an agent session always carries. */
export const AGENT_MARKERS = ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_SUPERVISED"] as const;

export interface AgentRow {
  id: string;
  role: string;
  session_id: string | null;
  worktree_path: string | null;
  task_id?: string | null;
}

/** Who a session is, as Orchid recorded it: the socket's binding, or the supervisor's session record. */
export interface BoundCaller {
  role?: string;
  session?: string;
  agent?: string;
  task?: string;
}

/**
 * What the supervisor wrote when it started a session (src/authority/session-record.ts): its role,
 * its agent, and the hash of a key that only the session's own environment holds. The ledger is
 * readable to workers, so a session id alone proves nothing; the key does.
 */
export interface SessionRecord {
  session: string;
  role: "orchestrator" | "worker";
  agent?: string;
  /** sha256 of the session's key, hex. */
  keyHash: string;
}

/**
 * Where the caller's identity comes from. `bound` is set only in-process, by the daemon, from the
 * socket the call arrived on (src/daemon/agent-call.ts): no environment or request can set it.
 */
export interface CallerSource {
  env: NodeJS.ProcessEnv;
  bound?: BoundCaller;
}

/** What else is known about the call: the ledger's agents and session records, the main checkout and where it runs. */
export interface Where {
  agents?: () => AgentRow[];
  root?: string;
  cwd?: string;
  /** The supervisor's record of a session (session-record.ts). */
  record?: (session: string) => SessionRecord | undefined;
  /** Whether a supervisor runs for the project now. */
  supervised?: () => boolean;
}

/**
 * Identities that carry authority are Orchid's own: its question askers ("heal:T7", "approval:3",
 * "supervisor") that gates look up to find the owner's yes. They come only from Orchid's own call
 * sites, never from a caller's input (#317): actor() never gives a non-owner one, the ledger
 * registers no agent under one, and askerTag refuses one as a second layer (tags.ts).
 */
/** The prefixes of Orchid's own tags, for the docs and the refusals. Any id with a `:` is reserved. */
export const RESERVED_TAG_PREFIXES = [
  "selfcheck:", "closecheck:", "close_verify:", "plan:", "landing:", "land:", "spec:", "regression:", "finding-test:", "maintenance-poll:",
  "goal:", "purpose:", "followups:", "repro:", "heal:", "release:", "schedule:", "archive:", "skill-proposal:",
  "decision-merge:", "orchid-update:", "ratchet:", "gates:", "approval:", "owner-action:", "intent:", "piece:",
] as const;

/** Names that are not an agent's to use: Orchid's own, and those the CLI records the owner under ("reviewer" up to v0.7.0). */
export const RESERVED_NAMES: readonly string[] = Object.freeze(["supervisor", "owner", "orchid", "hook", "github", "daemon", "cli", "terminal", "reviewer"]);

/** The asker of the supervisor's own questions (a weekly usage limit, say). */
export const ORCHID_SUPERVISOR_ASKER = "supervisor";

/** The plain ids of the two agent roles: what an agent with no row of its own is called, never an agent row's id. */
export const ROLE_IDS: readonly string[] = Object.freeze(["orchestrator", "worker"]);

/**
 * A tag folded to the form a reader sees: NFKC (fullwidth `：` becomes `:`, `ｈｅａｌ` becomes
 * `heal`) with format characters (zero-width spaces and joiners, \p{Cf}) removed, lower case.
 */
function folded(tag: string): string {
  return tag.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
}

/**
 * Whether an id is Orchid's own: it has a `:` (every Orchid tag does), is a reserved name, or
 * starts with "owner", once folded (`heal：T7` with a fullwidth colon, or a zero-width space, is
 * the same id to a reader).
 */
export function isReservedTag(tag: string): boolean {
  const t = folded(tag);
  return t.includes(":") || RESERVED_NAMES.includes(t) || t.startsWith("owner");
}

/** An agent's label as Discord and the dashboard show it: plain letters, digits, `.`, `_` and `-`, 1 to 64 of them (#318). */
export const AGENT_LABEL = /^[A-Za-z0-9._-]{1,64}$/;

/** Whether `id` may name an agent: a plain label that is not one of Orchid's own. */
export function isAgentLabel(id: string): boolean {
  return AGENT_LABEL.test(id) && !isReservedTag(id);
}

export function isAgentEnv(env: NodeJS.ProcessEnv): boolean {
  return AGENT_MARKERS.some((k) => !!env[k]);
}

const same = samePlace;

function toplevel(cwd: string): string | undefined {
  if (!existsSync(cwd)) return undefined;
  try {
    return fromGit(execGit(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) || undefined;
  } catch {
    return undefined;
  }
}

/** `cwd` is inside the checkout at `worktree` (links followed): where a call runs, for a check pinned to a place. */
export function runsIn(cwd: string | undefined, worktree: string | null | undefined): boolean {
  const top = cwd ? toplevel(cwd) : undefined;
  return !!top && !!worktree && same(top, worktree);
}

/** The hash a SessionRecord keeps of a session's key. */
export function sessionKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function keyMatches(key: string | undefined, hash: string): boolean {
  if (!key || !/^[0-9a-f]{64}$/.test(hash)) return false;
  const a = Buffer.from(sessionKeyHash(key), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A worker Orchid cannot name: the most an unknown agent process gets. */
const NAMELESS: Actor = Object.freeze({ kind: "worker", id: "worker" }) as Actor;

/**
 * A worker named by its agent row: the row's id when it is a plain label, else "worker" with the
 * refused id in `declined`. Matched on every row, reserved or not (#318): a legacy row "heal:T7"
 * still makes its caller a worker, never the orchestrator.
 */
function namedWorker(row: AgentRow | undefined, session: string | undefined, top: string | undefined, task?: string): Actor {
  if (!row) return { kind: "worker", id: "worker", ...(session ? { session } : {}), ...(task ? { task } : {}) };
  const ok = isAgentLabel(row.id) && !ROLE_IDS.includes(row.id);
  const placed = !!session && row.session_id === session && !!row.worktree_path && !!top && same(row.worktree_path, top);
  const rowTask = row.task_id ?? task;
  return {
    kind: "worker",
    id: ok ? row.id : "worker",
    ...(session ? { session } : {}),
    ...(ok ? { agent: row.id } : { declined: row.id }),
    ...(rowTask ? { task: rowTask } : {}),
    ...(placed ? { placed } : {}),
  };
}

/**
 * The caller a recorded session is: its socket's binding, or its supervisor record. Nothing the
 * caller says, except the orchestrator's `labelTask`: the task it names for itself (an `orchid run`
 * sets it for the commands inside), which grants nothing it could not name with --task.
 */
function recorded(id: BoundCaller, where: Where, labelTask?: string): Actor {
  if (id.role === "orchestrator") {
    const task = id.task ?? labelTask;
    return { kind: "orchestrator", id: "orchestrator", ...(id.session ? { session: id.session } : {}), ...(task ? { task } : {}) };
  }
  if (!id.agent && !id.session) return { ...NAMELESS, ...(id.task ? { task: id.task } : {}) };
  const rows = where.agents?.() ?? [];
  const row = id.agent ? rows.find((a) => a.id === id.agent) : rows.find((a) => a.session_id === id.session);
  const top = row?.worktree_path && where.cwd ? toplevel(where.cwd) : undefined;
  return namedWorker(row, id.session, top, id.task);
}

export function actor(src: CallerSource, where: Where = {}): Actor {
  // Through the daemon: the socket's session, whatever the call or its environment says.
  if (src.bound) return recorded(src.bound, where);
  const env = src.env;
  if (!isAgentEnv(env)) {
    if (env[UNCONFIRMED_VAR]) return { kind: "unconfirmed", id: "terminal" };
    const label = env[OWNER_LABEL_VAR];
    const task = env.ORCHID_TASK_ID || undefined;
    return { kind: "owner", id: label && label.startsWith("owner") && label.length <= 64 ? label : "owner", ...(task ? { task } : {}) };
  }
  const session = env.ORCHID_SESSION_ID || undefined;
  // A process of a session the supervisor started: the record, proved by the session's own key.
  const record = session ? where.record?.(session) : undefined;
  if (record) {
    if (!keyMatches(env[SESSION_KEY_VAR], record.keyHash)) return NAMELESS;
    return recorded({ role: record.role, session: record.session, agent: record.agent }, where, env.ORCHID_TASK_ID || undefined);
  }
  // A supervisor runs and has no record of this session: an agent process Orchid cannot name.
  // Orchid can't tell whether a supervisor runs (no project to ask, say a bogus ORCHID_ROOT), or
  // one runs and has no record of this session: an agent process Orchid cannot name. Fails closed.
  if (!where.supervised || where.supervised()) return NAMELESS;
  // No supervisor: a plain Claude Code session's subagents, told apart only by the ledger and the place.
  const agents = where.agents?.() ?? [];
  const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
  const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
  // Only the main checkout (or the orchestrator's own place, src/git/admin.ts) is the orchestrator's;
  // anywhere else, a folder outside git or one that is gone included, is a worker's (#309).
  // Past the check above Orchid has looked for a supervisor and found none; a caller that gives no
  // place (a hook payload without one) is read as at the main checkout, as before.
  const atMain = !where.cwd || !where.root || (!!top && isMainPlace(top, where.root));
  const byPlace = !atMain && top ? agents.find((a) => a.worktree_path && same(a.worktree_path, top)) : undefined;
  // Only an agent that names the orchestrator is it: no role or an unknown one is a worker (#105).
  if (env.ORCHID_ROLE !== "orchestrator" || bySession || !atMain) {
    return namedWorker(bySession ?? byPlace, session, top, env.ORCHID_TASK_ID || undefined);
  }
  const task = env.ORCHID_TASK_ID || undefined;
  return { kind: "orchestrator", id: "orchestrator", ...(session ? { session } : {}), ...(task ? { task } : {}) };
}

/**
 * The caller of a CLI command: resolved once per command by runCli (`caller`, with the ledger, the
 * session records and the place), else from the environment and binding alone.
 */
export function callerOf(src: CallerSource & { caller?: () => Actor }): Actor {
  return src.caller ? src.caller() : actor(src);
}

export const isOwner = (a: Actor) => a.kind === "owner";

/**
 * Who sent a Discord interaction: the owner when it is DISCORD_OWNER_ID, else nobody Orchid
 * obeys, refused by every owner-only check.
 */
export function discordActor(userId: string, ownerId: string): Actor {
  return userId && userId === ownerId ? { kind: "owner", id: "owner (Discord)" } : { kind: "worker", id: `discord:${userId}` };
}

/**
 * A worker's identity, set on every Bash command it runs. Claude Code runs a subagent's tools in
 * the orchestrator's process, so a worker inherits the orchestrator's ORCHID_ROLE and session
 * and the SDK has no per-subagent environment. Orchid prefixes each of a worker's commands with
 * its own role and ids instead (the PreToolUse hook, and the supervisor's permission callback
 * when the hook is not installed), so `orchid` run by a worker knows which agent it is from the
 * ledger, wherever it runs.
 */
export interface WorkerIds {
  /** The SDK's subagent id: the ledger agent's session_id. */
  session: string;
  /** The ledger agent, when known. */
  agent?: string;
}

const quote = (v: string) => `'${v.replace(/'/g, "")}'`;

export function workerTag(ids: WorkerIds): string {
  return `export ORCHID_ROLE=worker ORCHID_SESSION_ID=${quote(ids.session)}${ids.agent ? ` ORCHID_AGENT_ID=${quote(ids.agent)}` : ""}\n`;
}

/** The command with the worker's identity in front; unchanged when it already has it. */
export function tagWorkerCommand(command: string, ids: WorkerIds): string {
  const tag = workerTag(ids);
  return command.startsWith(tag) || command.includes(tag) ? command : tag + command;
}

/** The command as the worker wrote it: Orchid's own tag taken off, for judging it. */
export function untagWorkerCommand(command: string, ids: WorkerIds): string {
  const tag = workerTag(ids);
  return command.startsWith(tag) ? command.slice(tag.length) : command;
}
