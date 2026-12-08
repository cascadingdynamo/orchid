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

/** Match worktrees to agents without changing anything. */
export function worktreeViews(listed: Worktree[], agents: Agent[]): WorktreeView[] {
  return listed.map((wt) => {
    const agentIds = agents
      .filter((a) => a.worktree_path && placeKey(a.worktree_path) === wt.path)
      .map((a) => a.id);
    // A prunable entry is a worktree git still knows about whose directory is gone.
    return { ...wt, agentIds, orphan: !wt.main && !wt.bare && !wt.prunable && agentIds.length === 0 };
  });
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

    for (const agent of ledger.listAgents()) {
      if (TERMINAL_AGENT_STATUSES.includes(agent.status)) continue;

      // A queued agent may be registered before its worktree is created, so only
      // agents that have started can be abandoned for a missing worktree.
      // A stored worktree that cannot be resolved (a symlink loop) is skipped: neither gone nor fatal.
      const key = agent.worktree_path ? placeKey(agent.worktree_path) : undefined;
      if (agent.worktree_path && key === undefined) continue;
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

    const views = worktreeViews(listed, ledger.listAgents());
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
