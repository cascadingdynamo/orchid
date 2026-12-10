import { describe, expect, it } from "vitest";
import type { Agent } from "../../src/ledger/ledger.js";
import { renderStateMarkdown } from "../../src/ledger/state.js";

const agent = (over: Partial<Agent>): Agent => ({
  id: "w1",
  role: "worker",
  task_id: null,
  worktree_path: null,
  branch: null,
  session_id: null,
  pid: null,
  status: "running",
  started_at: "2026-12-04T10:00:00.000Z",
  updated_at: "2026-12-04T10:00:00.000Z",
  last_summary: null,
  stream_id: null,
  kind: "implementer",
  ...over,
});

describe("renderStateMarkdown", () => {
  it("renders an empty ledger", () => {
    const md = renderStateMarkdown({ generatedAt: "T", agents: [], tasks: [], openQuestions: [] });
    expect(md).toContain("No agents.");
    expect(md).toContain("No tasks.");
    expect(md).toContain("Not checked in this snapshot.");
  });

  it("hides finished agents unless asked, flags orphans, and escapes pipes", () => {
    const s = {
      generatedAt: "T",
      agents: [agent({ id: "w1", last_summary: "a | b" }), agent({ id: "w2", status: "done" })],
      tasks: [],
      openQuestions: [
        {
          id: 3,
          agent_id: "orch-1",
          text: "Merge?",
          options: ["yes", "no"],
          status: "open" as const,
          answer: null,
          discord_message_id: null,
          created_at: "T",
          answered_at: null,
          kind: "confirm" as const,
          default_answer: null,
          expires_at: null,
          multi: false,
          subject: null,
          action: null,
          unblocks: null,
          acted_at: null,
          notes: [],
          recommended: null,
          recommend_why: null,
          recommend_taken: null, answered_by: null, override_key: null,
        },
      ],
      worktrees: [
        { path: "/r", main: true, bare: false, detached: false, prunable: false, branch: "main", agentIds: [], orphan: false },
        { path: "/r-x", main: false, bare: false, detached: false, prunable: false, branch: "x", agentIds: [], orphan: true },
      ],
    };
    const md = renderStateMarkdown(s);
    expect(md).toContain("| w1 |");
    expect(md).not.toContain("| w2 |");
    expect(md).toContain("1 finished agent(s) not shown");
    expect(md).toContain("a \\| b");
    expect(md).toContain("| /r-x | x | ORPHAN |");
    expect(md).toContain("- #3 from orch-1: Merge? (options: yes / no)");

    expect(renderStateMarkdown({ ...s, showAll: true })).toContain("| w2 |");
  });
});
