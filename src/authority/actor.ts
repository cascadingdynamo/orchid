import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Who is calling: the owner, the orchestrator or a worker. Every owner-only check in Orchid asks
 * this one function (docs/decisions/2026-12-05-one-authority-check.md), so the answer cannot
 * differ between the CLI, the hooks and the ledger.
 *
 * The supervisor starts every agent session with ORCHID_ROLE, ORCHID_SESSION_ID and
 * ORCHID_SUPERVISED, and subagents inherit them. An agent cannot drop them: Orchid's Bash policy
 * refuses `env`, `unset` and `VAR=value` prefixes. So any one of them marks an agent, and only a
 * shell with none of them is the owner's (their terminal, or a Discord button run as them).
 * Workers inherit the orchestrator's ORCHID_ROLE, so a worker is also told apart by the ledger
 * (its session) and by where it runs (a linked worktree, not the main checkout).
 */

export type ActorKind = "owner" | "orchestrator" | "worker";

export interface Actor {
  kind: ActorKind;
  /** A label for the ledger: "owner", "owner (Discord)", "orchestrator", or the worker's agent id. */
  id: string;
  /** The supervised session, when there is one. */
  session?: string;
  /** The ledger agent, when Orchid can tell which one it is. */
  agent?: string;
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

export function isAgentEnv(env: NodeJS.ProcessEnv): boolean {
  return AGENT_MARKERS.some((k) => !!env[k]);
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const same = (a: string, b: string) => real(a) === real(b);

function toplevel(cwd: string): string | undefined {
  if (!existsSync(cwd)) return undefined;
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function actor(env: NodeJS.ProcessEnv, where: Where = {}): Actor {
  if (!isAgentEnv(env)) return { kind: "owner", id: env.ORCHID_ACTOR || "owner" };
  const session = env.ORCHID_SESSION_ID || undefined;
  const agents = where.agents?.() ?? [];
  const bySession = session ? agents.find((a) => a.role === "worker" && (a.session_id === session || a.id === session)) : undefined;
  const top = where.cwd && where.root ? toplevel(where.cwd) : undefined;
  const elsewhere = !!top && !!where.root && !same(top, where.root);
  const byPlace = elsewhere ? agents.find((a) => a.worktree_path && same(a.worktree_path, top!)) : undefined;
  if (env.ORCHID_ROLE === "worker" || bySession || elsewhere) {
    const agent = bySession ?? byPlace;
    return { kind: "worker", id: agent?.id ?? (env.ORCHID_ACTOR || "worker"), session, agent: agent?.id };
  }
  return { kind: "orchestrator", id: env.ORCHID_ACTOR || "orchestrator", session };
}

export const isOwner = (a: Actor) => a.kind === "owner";

/**
 * Who sent a Discord interaction: the owner when it is DISCORD_OWNER_ID, else nobody Orchid
 * obeys, refused by every owner-only check.
 */
export function discordActor(userId: string, ownerId: string): Actor {
  return userId && userId === ownerId ? { kind: "owner", id: "owner (Discord)" } : { kind: "worker", id: `discord:${userId}` };
}
