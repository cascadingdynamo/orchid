import { placeKey, type Worktree, type WorktreeSource } from "../git/worktrees.js";
import type { Agent, Ledger } from "./ledger.js";
import { TERMINAL_AGENT_STATUSES } from "./schema.js";

/** Liveness of an agent's Claude session. "unknown" when the probe has nothing to go on. */
export type Liveness = "live" | "dead" | "unknown";

export interface SessionProbe {
  liveness(agent: Agent): Liveness;
}

/**
 * Checks the agent's recorded pid. Agents registered without a pid are "unknown",
 * and reconcile leaves them as they are. Phase 4's supervisor will supply a probe
 * that knows the sessions it launched.
 */
export class PidSessionProbe implements SessionProbe {
  liveness(agent: Agent): Liveness {
    if (agent.pid == null) return "unknown";
    try {
      process.kill(agent.pid, 0);
      return "live";
    } catch (err) {
      // EPERM means the process exists but belongs to someone else.
      return (err as NodeJS.ErrnoException).code === "EPERM" ? "live" : "dead";
    }
  }
}

export interface WorktreeView extends Worktree {
  /** Agents (any status) whose worktree_path is this worktree. */
  agentIds: string[];
  orphan: boolean;
}

export interface ReconcileResult {
  worktrees: WorktreeView[];
  /** Linked worktrees no agent points at. Reported, never deleted. */
  orphans: WorktreeView[];
  /** Agents just marked abandoned because their worktree is gone. */
  abandoned: Agent[];
  /** Agents just marked stalled because they were running with no live session. */
  stalled: Agent[];
  /** Running agents whose liveness could not be checked. */
  unchecked: Agent[];
}

const ACTOR = "reconcile";

/**
 * Match worktrees to agents without changing anything. Each distinct agent path is resolved once
 * (resolving per agent and worktree cost 0.7 s at 2,000 finished agents, #247).
 */
export function worktreeViews(listed: Worktree[], agents: Agent[]): WorktreeView[] {
  const keys = new Map<string, string | undefined>();
  const keyOf = (p: string) => {
    if (!keys.has(p)) keys.set(p, placeKey(p));
    return keys.get(p);
  };
  return listed.map((wt) => {
    const agentIds = agents
      .filter((a) => a.worktree_path && keyOf(a.worktree_path) === wt.path)
      .map((a) => a.id);
    // A prunable entry is a worktree git still knows about whose directory is gone.
    return { ...wt, agentIds, orphan: !wt.main && !wt.bare && !wt.prunable && agentIds.length === 0 };
  });
}

/**
 * The agents that can sit in one of `listed`, without loading every agent ever (#247): the active
 * ones, and those whose stored path ends in a listed worktree's folder name. Stored paths are
 * absolute (agent register normalizes them), so a path to a listed worktree through a symlinked
 * parent still ends in its name; only a symlink that renames the worktree folder itself is missed.
 */
export function worktreeAgents(ledger: Ledger, listed: Worktree[]): Agent[] {
  const names = [...new Set(listed.map((w) => w.path.split(/[\\/]/).filter(Boolean).pop() ?? "").filter(Boolean))];
  const like = (s: string) => s.replace(/[!%_]/g, (c) => `!${c}`);
  const patterns = names.flatMap((n) => ["/", "\\"].flatMap((sep) => [`%${sep}${like(n)}`, `%${sep}${like(n)}${sep}`]));
  const terminal = TERMINAL_AGENT_STATUSES.map((s) => `'${s}'`).join(", ");
  const match = patterns.map(() => "worktree_path LIKE ? ESCAPE '!'").join(" OR ");
  const sql = `SELECT * FROM agents WHERE status NOT IN (${terminal})${match ? ` OR (worktree_path IS NOT NULL AND (${match}))` : ""} ORDER BY started_at, id`;
  return ledger.db.prepare(sql).all(...patterns) as Agent[];
}

/**
 * Compare the ledger with `git worktree list` and live sessions, fix agent
 * statuses, and report orphans. Safe to run any number of times.
 */
export function reconcile(ledger: Ledger, worktrees: WorktreeSource, sessions: SessionProbe): ReconcileResult {
  const listed = worktrees.list();
  const existing = new Map(listed.filter((w) => !w.prunable).map((w) => [w.path, w]));

  return ledger.transaction(() => {
    const abandoned: Agent[] = [];
    const stalled: Agent[] = [];
    const unchecked: Agent[] = [];

    for (const agent of ledger.listAgents({ active: true })) {

      // A queued agent may be registered before its worktree is created, so only
      // agents that have started can be abandoned for a missing worktree.
      // A stored worktree that cannot be resolved (a symlink loop) is not judged gone and never
      // throws, but the agent still gets the liveness check below.
      const key = agent.worktree_path ? placeKey(agent.worktree_path) : undefined;
      if (agent.status !== "queued" && key !== undefined && !existing.has(key)) {
        abandoned.push(
          ledger.updateAgent(
            agent.id,
            { status: "abandoned", last_summary: `Worktree ${agent.worktree_path} is gone (was ${agent.status}).` },
            ACTOR,
          ),
        );
        continue;
      }

      if (agent.status === "running") {
        const live = sessions.liveness(agent);
        if (live === "dead") {
          stalled.push(ledger.updateAgent(agent.id, { status: "stalled" }, ACTOR));
        } else if (live === "unknown") {
          unchecked.push(agent);
        }
      }
    }

    const views = worktreeViews(listed, worktreeAgents(ledger, listed));
    const orphans = views.filter((v) => v.orphan);

    // Log each orphan once, not on every run, so the event log stays readable.
    const reported = new Set(
      ledger.listEvents({ kind: "worktree.orphan", limit: 10_000 }).map((e) => String(e.payload.path)),
    );
    const newOrphans = orphans.filter((o) => !reported.has(o.path));
    for (const orphan of newOrphans) {
      ledger.logEvent("worktree.orphan", { path: orphan.path, branch: orphan.branch ?? null }, ACTOR);
    }

    // Status runs reconcile every time; only log a summary when something changed.
    if (abandoned.length || stalled.length || newOrphans.length) {
      ledger.logEvent(
        "reconcile",
        {
          worktrees: listed.length,
          new_orphans: newOrphans.map((o) => o.path),
          abandoned: abandoned.map((a) => a.id),
          stalled: stalled.map((a) => a.id),
        },
        ACTOR,
      );
    }

    return { worktrees: views, orphans, abandoned, stalled, unchecked };
  });
}
