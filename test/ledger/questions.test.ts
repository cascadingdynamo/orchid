import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { asksToRunCommand, planAskInput, referencedQuestions } from "../../src/ledger/questions.js";
import { ownerAction } from "../../src/ledger/owner-actions.js";
import { tempRepo, testProject } from "../helpers.js";

function setup() {
  const repo = tempRepo();
  const project = testProject(repo);
  const run = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: (x) => out.push(x), err: (x) => err.push(x) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { repo, project, ledger: project.ledger, run };
}

describe("one question per decision", () => {
  it("updates the open question a checkpoint restates by number (first run: q8 and q10)", async () => {
    const t = setup();
    const first = await t.run(["question", "ask", "Thanks for approving Install the README way. There is no PR for fix/install-readme yet. Open it now?", "--recommend", "approve", "--why", "Test reason."]);
    expect(first.out).toBe("1");
    // The same minute, the orchestrator's checkpoint carried it over, restated by number.
    const cp = await t.run(["checkpoint", "--note", "n", "--question", "Question #1: please open and merge the fix/install-readme PR, then answer yes."], { ORCHID_ROLE: "orchestrator" });
    expect(cp.code).toBe(0);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    expect(t.ledger.getQuestion(1)!.text).toBe("please open and merge the fix/install-readme PR, then answer yes.");
    expect(t.ledger.listEvents({ kind: "question.updated" })[0]!.payload).toMatchObject({ id: 1, why: "it restates #1" });
  });

  it("refuses to restate an answered question, and a checkpoint drops it without failing", async () => {
    const t = setup();
    t.ledger.askQuestion({ text: "How should finished branches land?", options: ["PR", "Direct"], recommend: "PR", why: "Test reason." });
    t.ledger.answerQuestion(1, "PR", OWNER);
    const again = await t.run(["question", "ask", "#1: how should the finished branches land?", "--recommend", "approve", "--why", "Test reason."]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/question #1 is already answered \("PR"\)\. Act on that answer/);
    const cp = await t.run(["checkpoint", "--note", "n", "--question", "#1: how should the finished branches land?"], { ORCHID_ROLE: "orchestrator" });
    expect(cp.code).toBe(0);
    expect(cp.err).toMatch(/Question not carried over/);
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it("treats the same subject as the same decision, and the same words as the same question", async () => {
    const t = setup();
    await t.run(["question", "ask", "Land web with a PR?", "--about", "landing:web", "--recommend", "approve", "--why", "Test reason."]);
    const r = await t.run(["question", "ask", "Land web by squash merge instead?", "--about", "landing:web", "--recommend", "approve", "--why", "Test reason."]);
    expect(r.out).toBe("1");
    expect(r.err).toMatch(/Updated question #1 instead of asking again: it has the same subject \(landing:web\)/);
    expect(t.ledger.getQuestion(1)!.text).toBe("Land web by squash merge instead?");
    // The CLI (no agent id) and a checkpoint (orchestrator) are the same asker.
    t.ledger.askQuestion({ text: "Land web by squash merge instead?", agent_id: "orchestrator", recommend: "approve", why: "Test reason." });
    expect(t.ledger.listQuestions()).toHaveLength(1);
    // Orchid's own tagged questions are never merged by wording.
    t.ledger.askQuestion({ text: "T1 (a) failed 3 times. What next?", agent_id: "heal:T1", options: ["Retry"], recommend: "Retry", why: "Test reason." });
    t.ledger.askQuestion({ text: "T2 (a) failed 3 times. What next?", agent_id: "heal:T2", options: ["Retry"], recommend: "Retry", why: "Test reason." });
    expect(t.ledger.listQuestions()).toHaveLength(3);
  });

  it("never asks the owner to run a command; owner-only ones become owner actions", async () => {
    const t = setup();
    for (const text of ["Question #7: please run the --force stream open command so web can start.", "Please run `orchid stream open web --force`.", "Can you run git push origin main?"]) {
      expect(asksToRunCommand(text), text).toBeTruthy();
      const r = await t.run(["question", "ask", text, "--recommend", "approve", "--why", "Test reason."]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/does not use a terminal.*--type action --run/s);
    }
    expect(asksToRunCommand("T1 failed the same way 3 runs in a row (`npm test`, log x). What next?")).toBeUndefined();
    const ok = await t.run(["question", "ask", "Web is over the stream cap; opening it lets T7 start.", "--type", "action", "--run", "orchid stream open web --task T7 --force", "--unblocks", "T7", "--recommend", "run", "--why", "Test reason."]);
    expect(ok.code).toBe(0);
    expect(t.ledger.getQuestion(1)).toMatchObject({ kind: "action", action: ["stream", "open", "web", "--task", "T7", "--force"], unblocks: "T7" });
    const bad = await t.run(["question", "ask", "Delete it?", "--type", "action", "--run", "agent update w1 --status done", "--recommend", "run", "--why", "Test reason."]);
    expect(bad.err).toMatch(/is not an owner action/);
    expect(() => ownerAction("stream open web --force; rm -rf /")).toThrow(/one plain orchid command/);
    expect(referencedQuestions("Fixes #14 in the parser")).toEqual([]);
    expect(referencedQuestions("#14: how?")).toEqual([14]);
  });
});

describe("planAskInput: what planAsk reads, chosen in one place (#248)", () => {
  const q = (id: number, status: "open" | "answered", subject: string | null = null) => ({ id, agent_id: null, text: `q${id}`, status, answer: status === "answered" ? "yes" : null, subject });

  it("reads the open questions and the ones the text names by number, each once, never the whole table", () => {
    const calls: string[] = [];
    const rows = new Map([1, 2, 3].map((id) => [id, q(id, id === 3 ? "open" : "answered")]));
    const source = {
      openQuestions: () => (calls.push("open"), [rows.get(3)!]),
      question: (id: number) => (calls.push(`#${id}`), rows.get(id)),
    };
    const input = planAskInput("Question #1: still? See question #3 and question #9.", source);
    expect(input.map((x) => x.id).sort()).toEqual([1, 3]);
    // #3 is open, so it is not fetched again; #9 does not exist.
    expect(calls).toEqual(["open", "#1", "#9"]);
  });

  it("is what the ledger's ask reads: restating an answered question by number is refused", () => {
    const project = testProject(tempRepo());
    const first = project.ledger.askQuestion({ text: "Ship the parser now?", kind: "text" });
    project.ledger.answerQuestion(first.id, "yes", OWNER);
    expect(() => project.ledger.askQuestion({ text: `Question #${first.id}: ship the parser now?`, kind: "text" })).toThrow(/already answered/);
  });
});
