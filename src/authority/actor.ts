import { execGit } from "../git/daemon-git.js";
import { isMainPlace } from "../git/admin.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { samePlace, tryReal } from "./real-path.js";
import path from "node:path";
import { fromGit } from "../git/reported-path.js";

/**
 * Who is calling: the owner, the orchestrator or a worker. Every owner-only check in Orchid asks
 * this one function (docs/decisions/2026-12-05-one-authority-check.md), so the answer cannot
 * differ between the CLI, the hooks and the ledger.
 *
 * The supervisor starts every agent session with ORCHID_ROLE, ORCHID_SESSION_ID and
 * ORCHID_SUPERVISED, and each worker's commands carry its own role and session (workerTag). The
 * Bash policy refuses the easy ways to drop them (`env -u`, `unset`, `VAR=value`), but an agent
 * runs as the owner's user and a program it may run (node, python) can still drop them. So a
 * shell with none of them is the owner only when no supervisor runs for the project; while one
 * does, it is `unconfirmed` and owner authority comes from Discord (docs/guide/authority.md).
 * A worker is named by its session in the ledger, and by where it runs only as a fallback.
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

export interface Actor {
  kind: ActorKind;
  /** A label for the ledger: "owner", "owner (Discord)", "orchestrator", or the worker's agent id. */
  id: string;
  /** The supervised session, when there is one. */
  session?: string;
  /** The ledger agent, when Orchid can tell which one it is. */
  agent?: string;
  /**
   * The call runs in that agent's own worktree and names it by its exact session (not its id):
   * the two signals agree. A check that only a given agent may pass asks for this (review-gate.ts).
   */
  placed?: boolean;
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
}

/** What else is known about the call: the ledger's agents, the main checkout and where it runs. */
export interface Where {
  agents?: () => AgentRow[];
  root?: string;
  cwd?: string;
}

/**
 * Identities that carry authority are Orchid's own: its question askers ("heal:T7", "approval:3",
 * "supervisor") that gates look up to find the owner's yes. They come only from Orchid's own call
 * sites, never from a caller's input (#317): actor() never gives a non-owner one, the ledger
 * registers no agent under one, and askerTag refuses one as a second layer (tags.ts).
 */
/** The prefixes of Orchid's own tags, for the docs and the refusals. Any id with a `:` is reserved. */
export const RESERVED_TAG_PREFIXES = [
  "selfcheck:", "closecheck:", "close_verify:", "plan:", "landing:", "land:", "spec:", "regression:", "maintenance-poll:",
  "goal:", "purpose:", "followups:", "repro:", "heal:", "release:", "schedule:", "archive:", "skill-proposal:",
  "decision-merge:", "orchid-update:", "ratchet:", "gates:", "approval:", "owner-action:", "intent:", "piece:",
] as const;

/** Names that are not an agent's to use. */
export const RESERVED_NAMES: readonly string[] = Object.freeze(["supervisor", "owner", "orchid", "hook", "github", "daemon"]);

/** Whether an id is Orchid's own: it has a `:` (every Orchid tag does), is a reserved name, or starts with "owner". */
export function isReservedTag(tag: string): boolean {
  const t = tag.trim().toLowerCase();
  return t.includes(":") || RESERVED_NAMES.includes(t) || t.startsWith("owner");
}

/**
 * A non-owner's label: the one asked for unless it is reserved, else the role's plain default. A
 * fallback, not a refusal: a running agent whose every command failed would stop mid-task, and the
 * plain default carries no authority.
 */
const plainId = (label: string | undefined, role: "orchestrator" | "worker") => (label && !isReservedTag(label) ? label : role);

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

export function actor(env: NodeJS.ProcessEnv, where: Where = {}): Actor {
  if (!isAgentEnv(env)) return env[UNCONFIRMED_VAR] ? { kind: "unconfirmed", id: "terminal" } : { kind: "owner", id: env.ORCHID_ACTOR || "owner" };
  const session = env.ORCHID_SESSION_ID || undefined;
  // An agent under a reserved id (registered before the ledger refused one) names no one.
  const agents = (where.agents?.() ?? []).filter((a) => !isReservedTag(a.id));
  const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
  const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
  // The orchestrator's own place counts as the main checkout (src/git/admin.ts).
  const elsewhere = !!top && !!where.root && !isMainPlace(top, where.root);
  const byPlace = elsewhere ? agents.find((a) => a.worktree_path && same(a.worktree_path, top!)) : undefined;
  // Only an agent that names the orchestrator is it: no role or an unknown one is a worker (#105).
  if (env.ORCHID_ROLE !== "orchestrator" || bySession || elsewhere) {
    const agent = bySession ?? byPlace;
    const placed = !!bySession && !!top && bySession.session_id === session && !!bySession.worktree_path && same(bySession.worktree_path, top);
    return { kind: "worker", id: agent?.id ?? plainId(env.ORCHID_ACTOR, "worker"), session, agent: agent?.id, ...(placed ? { placed } : {}) };
  }
  return { kind: "orchestrator", id: plainId(env.ORCHID_ACTOR, "orchestrator"), session };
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
