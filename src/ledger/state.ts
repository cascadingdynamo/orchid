import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Agent, Question, Task } from "./ledger.js";
import { TERMINAL_AGENT_STATUSES } from "./schema.js";
import type { WorktreeView } from "./reconcile.js";
import { type HiddenTasks, historyLine, moreLine, type TaskHistory } from "./context.js";

export interface Snapshot {
  generatedAt: string;
  /** Agents to list: the active ones, or every one with `showAll`. */
  agents: Agent[];
  /** Finished agents not in `agents`, counted in SQL so the snapshot never loads them all. */
  finishedAgents?: number;
  /** The tasks to list: the bounded selection of src/ledger/context.ts, not every task ever (#247). */
  tasks: Task[];
  /** Selected tasks past the cap, counted by kind and not listed. */
  hiddenTasks?: HiddenTasks;
  /** Finished work in counts, for the history line. */
  history?: TaskHistory;
  openQuestions: Question[];
  /** Worktrees matched to agents. Undefined when git was not checked. */
  worktrees?: WorktreeView[];
  /** Include done, failed, and abandoned agents in the table. */
  showAll?: boolean;
  /** Warning counts per gate on unfinished tasks, in one line. */
  warnings?: string;
  /** The status to show per task id: done shows as built, landed or verified (work-state.ts). */
  labels?: Record<string, string>;
}

const cell = (value: unknown) =>
  value === null || value === undefined || value === "" ? "" : String(value).replace(/\|/g, "\\|").replace(/\n/g, " ");

function table(headers: string[], rows: unknown[][]): string {
  const lines = [`| ${headers.join(" | ")} |`, `|${headers.map(() => "---").join("|")}|`];
  for (const row of rows) lines.push(`| ${row.map(cell).join(" | ")} |`);
  return lines.join("\n");
}

function worktreeLabel(wt: WorktreeView): string {
  if (wt.prunable) return `MISSING${wt.agentIds.length ? ` (was ${wt.agentIds.join(", ")})` : ""}`;
  if (wt.main) return ["main", ...wt.agentIds].join(", ");
  if (wt.orphan) return "ORPHAN";
  return wt.agentIds.join(", ");
}

/** Render the readable STATE.md view of the ledger. Pure, for easy testing. */
export function renderStateMarkdown(s: Snapshot): string {
  const out: string[] = [];
  out.push("# Orchid state", "");
  out.push(`Generated ${s.generatedAt} from .orchid/orchid.db. Do not edit; run \`orchid status\` to refresh.`, "");

  const active = s.showAll ? s.agents : s.agents.filter((a) => !TERMINAL_AGENT_STATUSES.includes(a.status));
  const finished = s.showAll ? 0 : (s.finishedAgents ?? s.agents.length - active.length);
  out.push("## Agents", "");
  if (active.length === 0) {
    out.push(s.agents.length || finished ? "No active agents." : "No agents.");
  } else {
    out.push(
      table(
        ["id", "role", "status", "task", "branch", "worktree", "updated", "last summary"],
        active.map((a) => [a.id, a.role, a.status, a.task_id, a.branch, a.worktree_path, a.updated_at, a.last_summary]),
      ),
    );
  }
  if (finished > 0) out.push("", `${finished} finished agent(s) not shown. \`orchid status --all\` lists them.`);
  out.push("");

  out.push("## Tasks", "");
  if (s.tasks.length === 0) {
    out.push(s.history && (s.history.done || s.history.dropped) ? "No unfinished tasks." : "No tasks.");
  } else {
    out.push(
      table(
        ["id", "status", "title", "owner", "depends on", "roadmap"],
        s.tasks.map((t) => [t.id, s.labels?.[t.id] ?? (t.status === "done" ? "built" : t.status), t.title, t.owner_agent, t.depends_on.join(", "), t.roadmap_ref]),
      ),
    );
  }
  const more = s.hiddenTasks && moreLine(s.hiddenTasks);
  const history = s.history && historyLine(s.history);
  if (more || history) out.push("", ...[more, history].filter((l): l is string => !!l));
  out.push("");

  if (s.warnings) out.push(`${s.warnings} \`orchid warn list --open\` lists them.`, "");

  out.push("## Open questions", "");
  if (s.openQuestions.length === 0) {
    out.push("None.");
  } else {
    for (const q of s.openQuestions) {
      const opts = q.options.length ? ` (options: ${q.options.join(" / ")})` : "";
      out.push(`- #${q.id}${q.agent_id ? ` from ${q.agent_id}` : ""}: ${q.text}${opts}`);
    }
  }
  out.push("");

  out.push("## Worktrees", "");
  if (!s.worktrees) {
    out.push("Not checked in this snapshot.");
  } else {
    out.push(
      table(
        ["path", "branch", "agents"],
        s.worktrees.map((w) => [w.path, w.branch ?? (w.detached ? "(detached)" : ""), worktreeLabel(w)]),
      ),
    );
    if (s.worktrees.some((w) => w.orphan)) {
      out.push("", "Orphan worktrees have no agent in the ledger. Orchid never deletes them; decide what to do.");
    }
  }
  out.push("");
  return out.join("\n");
}

/** Write STATE.md atomically, so a reader never sees half a file. */
export function writeStateFile(file: string, markdown: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, markdown);
  renameSync(tmp, file);
}
