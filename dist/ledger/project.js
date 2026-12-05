import path from "node:path";
import { GitWorktreeSource, mainRepoRoot } from "../git/worktrees.js";
import { Ledger } from "./ledger.js";
import { reconcile, worktreeViews } from "./reconcile.js";
import { renderStateMarkdown, writeStateFile } from "./state.js";
import { warningLine } from "./warnings.js";
import { statusLabel } from "../streams/work-state.js";
/**
 * Where a project's ledger lives. Every worktree of a repository shares the one
 * under the main worktree, so workers and the orchestrator see the same state.
 * ORCHID_ROOT overrides the lookup.
 */
export function projectPaths(cwd, env = process.env) {
    const root = env.ORCHID_ROOT ? path.resolve(cwd, env.ORCHID_ROOT) : mainRepoRoot(cwd);
    const dir = path.join(root, ".orchid");
    return { root, dir, db: path.join(dir, "orchid.db"), state: path.join(dir, "STATE.md") };
}
/** A ledger plus the files and git checks around it. */
export class Project {
    paths;
    sessions;
    ledger;
    worktrees;
    constructor(paths, sessions, options = {}) {
        this.paths = paths;
        this.sessions = sessions;
        this.ledger = new Ledger(paths.db, options);
        this.worktrees = options.worktrees ?? new GitWorktreeSource(paths.root);
        this.now = options.now ?? (() => new Date());
    }
    now;
    close() {
        this.ledger.close();
    }
    reconcile() {
        return reconcile(this.ledger, this.worktrees, this.sessions);
    }
    /** Read the ledger, optionally reconciling first, and refresh STATE.md. */
    snapshot(options = {}) {
        let result;
        let views;
        if (options.reconcile) {
            result = this.reconcile();
            views = result.worktrees;
        }
        else {
            try {
                views = worktreeViews(this.worktrees.list(), this.ledger.listAgents());
            }
            catch {
                views = undefined;
            }
        }
        const tasks = this.ledger.listTasks();
        const snapshot = {
            generatedAt: this.now().toISOString(),
            agents: this.ledger.listAgents(),
            tasks,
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
