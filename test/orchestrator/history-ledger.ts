import type { Project } from "../../src/ledger/project.js";
import { addWorktree } from "../helpers.js";

/**
 * A ledger with a fixed active workload and `history` finished tasks, built through the ledger API
 * the way Orchid builds it (#247). Only the history grows with `history`: the active set is always
 * 15 unfinished tasks (5 of them depending on finished work), 3 open streams with a worktree and a
 * running agent each, 3 open questions and 1 checkpoint. History is done (seven in eight) and
 * dropped tasks across milestones of 25, a merged stream per 4 tasks with its finished agent and
 * events, and an answered question per 20.
 */
export interface HistoryShape {
  active: string[];
  /** Done tasks an active task depends on. */
  doneDeps: string[];
  /** A done task on an open stream: built, not landed. */
  builtNotLanded: string;
  doneCount: number;
  droppedCount: number;
  milestones: number;
  closedStreams: number;
}

export const ACTIVE_COUNT = 15;
export const OPEN_QUESTIONS = ["Should the lexer stay table-driven?", "Which release gets the docs rewrite?", "May the parser drop Python 2 syntax?"];

export function buildHistory(project: Project, repo: string, history: number, clock: { t: number }): HistoryShape {
  const ledger = project.ledger;
  const tick = () => (clock.t += 1000);
  let done = 0;
  let dropped = 0;
  const milestones = new Set<string>();
  let closedStreams = 0;
  ledger.transaction(() => {
    for (let i = 1; i <= history; i++) {
      tick();
      const stream = `h-s${Math.ceil(i / 4)}`;
      if (i % 4 === 1) {
        ledger.addStream({ id: stream, lane: "feature", branch: `feat/${stream}`, worktree: `${repo}-wt/${stream}` });
        closedStreams++;
      }
      const milestone = `M${Math.ceil(i / 25)}`;
      milestones.add(milestone);
      const status = i % 8 === 0 ? "dropped" : "done";
      if (status === "done") done++;
      else dropped++;
      ledger.addTask({ id: `H${i}`, title: `Historic change ${i} to the parser module`, status, milestone, stream_id: stream, roadmap_ref: `Section ${milestone}` });
      ledger.registerAgent({ role: "worker", id: `worker-h${i}`, task_id: `H${i}`, status: "done", worktree_path: `${repo}-wt/${stream}`, branch: `feat/${stream}`, last_summary: `Finished H${i}` });
      ledger.logEvent("task.reviewed", { task: `H${i}`, verdict: "clean" });
      if (i % 4 === 0) ledger.updateStream(stream, { status: "merged" });
      if (i % 20 === 0) ledger.cancelQuestion(ledger.askQuestion({ text: `Old question about H${i}?`, subject: `old:${i}`, kind: "text" }).id);
    }
  });
  tick();
  // The fixed active workload.
  const streams = ["parser", "lexer", "docs"].map((name) => {
    const worktree = addWorktree(repo, `wt-${name}`);
    return ledger.addStream({ id: name, lane: "feature", branch: `feat/wt-${name}`, worktree });
  });
  const doneDeps = history >= 5 ? [1, 2, 3, 4, 5].map((n) => `H${Math.max(1, Math.floor((history * n) / 6))}`) : [];
  // Built, not landed: done on an open stream.
  tick();
  ledger.addTask({ id: "B1", title: "Built work waiting on its stream's merge", status: "done", stream_id: "parser", milestone: "Now" });
  const active: string[] = [];
  const statuses = ["running", "ready", "planned", "inbox", "verifying"] as const;
  for (let i = 1; i <= ACTIVE_COUNT; i++) {
    tick();
    const id = `A${i}`;
    active.push(id);
    ledger.addTask({ id, title: `Active work item ${i} on the lexer`, status: statuses[i % statuses.length], stream_id: streams[i % 3]!.id, milestone: "Now", depends_on: i <= doneDeps.length ? [doneDeps[i - 1]!] : [] });
  }
  for (const [n, s] of streams.entries()) {
    ledger.registerAgent({ role: "worker", id: `worker-a${n + 1}`, task_id: `A${n + 1}`, status: "running", worktree_path: s.worktree!, branch: s.branch!, stream_id: s.id });
  }
  for (const [q, text] of OPEN_QUESTIONS.entries()) ledger.askQuestion({ text, subject: `open:${q}`, kind: "text" });
  ledger.addCheckpoint({ note: "Lexer work in progress.", decisions: ["Keep the lexer table-driven"], next_steps: ["Finish A1"] });
  return { active, doneDeps, builtNotLanded: "B1", doneCount: done + 1, droppedCount: dropped, milestones: milestones.size + 1, closedStreams };
}
