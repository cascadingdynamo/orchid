import path from "node:path";
import { GitWorktreeSource, mainRepoRoot, type WorktreeSource } from "../git/worktrees.js";
import { Ledger, type LedgerOptions } from "./ledger.js";
import { reconcile, worktreeAgents, worktreeViews, type ReconcileResult, type SessionProbe } from "./reconcile.js";
import { renderStateMarkdown, writeStateFile, type Snapshot } from "./state.js";
import { warningLine } from "./warnings.js";
import { statusLabel } from "../streams/work-state.js";
import { contextTasks } from "./context.js";

export interface ProjectPaths {
  root: string;
  dir: string;
  db: string;
  state: string;
}

/**
 * Where a project's ledger lives. Every worktree of a repository shares the one
 * under the main worktree, so workers and the orchestrator see the same state.
 * ORCHID_ROOT overrides the lookup.
 */
export function projectPaths(cwd: string, env: NodeJS.ProcessEnv = process.env): ProjectPaths {
  const root = env.ORCHID_ROOT ? path.resolve(cwd, env.ORCHID_ROOT) : mainRepoRoot(cwd);
  const dir = path.join(root, ".orchid");
  return { root, dir, db: path.join(dir, "orchid.db"), state: path.join(dir, "STATE.md") };
}

/** A ledger plus the files and git checks around it. */
export class Project {
  readonly ledger: Ledger;
  readonly worktrees: WorktreeSource;

  constructor(
    readonly paths: ProjectPaths,
    private readonly sessions: SessionProbe,
    options: LedgerOptions & { worktrees?: WorktreeSource; readOnly?: boolean } = {},
  ) {
    // readOnly: the ledger through its one read-only opener (#332), for commands that promise to change nothing in it.
    this.ledger = options.readOnly ? Ledger.openReadOnly(paths.db) : new Ledger(paths.db, { root: paths.root, ...options });
    this.worktrees = options.worktrees ?? new GitWorktreeSource(paths.root);
    this.now = options.now ?? (() => new Date());
  }

  private readonly now: () => Date;

  close(): void {
    this.ledger.close();
  }

  reconcile(): ReconcileResult {
    this.ledger.flushMalformed();
    return reconcile(this.ledger, this.worktrees, this.sessions);
  }

  /** Read the ledger, optionally reconciling first, and refresh STATE.md. */
  snapshot(options: { reconcile?: boolean; showAll?: boolean } = {}): { snapshot: Snapshot; result?: ReconcileResult } {
    let result: ReconcileResult | undefined;
    let views;
    if (options.reconcile) {
      result = this.reconcile();
      views = result.worktrees;
    } else {
      try {
        const listed = this.worktrees.list();
        views = worktreeViews(listed, worktreeAgents(this.ledger, listed));
      } catch {
        views = undefined;
      }
    }
    // Bounded (#247): the selected tasks and the active agents, with the rest counted in SQL.
    const { tasks, hidden, history } = contextTasks(this.ledger);
    const agents = this.ledger.listAgents({ active: !options.showAll });
    const snapshot: Snapshot = {
      generatedAt: this.now().toISOString(),
      agents,
      finishedAgents: options.showAll ? undefined : this.ledger.finishedAgentCount(),
      tasks,
      hiddenTasks: hidden,
      history,
      labels: Object.fromEntries(tasks.map((t) => [t.id, statusLabel(this.ledger, t)])),
      openQuestions: this.ledger.listQuestions("open"),
      worktrees: views,
      warnings: warningLine(this.ledger),
    };
    // STATE.md always uses the default view, whatever the caller asked to print.
    writeStateFile(this.paths.state, renderStateMarkdown(snapshot));
    return { snapshot: { ...snapshot, showAll: options.showAll }, result };
  }
}
