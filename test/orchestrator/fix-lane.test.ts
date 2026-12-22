import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { applyIntent, askIntent } from "../../src/direction/intent.js";
import { applyPieces, askPieces, getPiece, goalPieceId, proposeGoal, proposeTask, savePiece, taskPieceId } from "../../src/direction/plan-pieces.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { FIX_LANE_TABLE, type FixLaneState } from "../../src/orchestrator/fix-lane.js";
import { firstPlanSection } from "../../src/orchestrator/prompt.js";
import { tempRepo, testProject, testEnv } from "../helpers.js";

/** A project whose owner answered the next-release question with a bug report, and whose goal v0.2 is accepted. */
function bugProject() {
  const root = tempRepo();
  const ledger = testProject(root).ledger;
  const paths = { orchidDir: path.join(root, ".orchid"), root, roadmap: "ROADMAP.md" };
  const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
  for (const q of asked) ledger.answerQuestion(q.id, q.agent_id === "intent:release" ? "Fix the crash on export" : "nothing yet", OWNER);
  applyIntent(ledger, path.join(root, "ROADMAP.md"), OWNER, "approvals");
  proposeGoal(ledger, { name: "v0.2", text: "x", servesPurpose: "it does" }, "orchestrator");
  askPieces(ledger);
  answerPiece(ledger, goalPieceId("v0.2"), "Accept");
  applyPieces(ledger, paths, OWNER, "approvals");
  return { ledger, paths, root };
}

function answerPiece(ledger: Ledger, id: string, text: string) {
  const p = getPiece(ledger, id)!;
  ledger.answerQuestion(p.change ?? p.question!, text, OWNER);
}

/**
 * Bring piece R1 ("Repair export", in the fix lane when `fix`) to a state through the real flow,
 * then draft Q1 ("Add dark mode") so the first plan is still in the prompt. Q1 belongs to the first
 * plan only while no task piece has been accepted yet.
 */
function pieceIn(state: FixLaneState | "under way", fix: boolean) {
  const t = bugProject();
  const { ledger, paths } = t;
  proposeTask(ledger, { task: "R1", title: "Repair export", goal: "v0.2", ...(fix ? { lane: "fix" } : {}) }, "orchestrator");
  if (state === "failed") savePiece(ledger, { ...getPiece(ledger, taskPieceId("R1"))!, status: "failed", reason: "the question was refused" });
  if (state !== "draft" && state !== "failed") askPieces(ledger);
  if (state === "accepted" || state === "under way") accept(t, "R1");
  if (state === "under way") ledger.updateTask("R1", { status: "running" });
  if (state === "dropped") {
    answerPiece(ledger, taskPieceId("R1"), "Drop");
    applyPieces(ledger, paths, OWNER, "approvals");
  }
  proposeTask(ledger, { task: "Q1", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
  expect(getPiece(ledger, taskPieceId("R1"))!.status).toBe(state === "under way" ? "accepted" : state);
  return t;
}

function accept({ ledger, paths }: ReturnType<typeof bugProject>, task: string) {
  answerPiece(ledger, taskPieceId(task), "Accept");
  applyPieces(ledger, paths, OWNER, "approvals");
}

async function orchid(cwd: string, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv({ ORCHID_ROLE: "orchestrator" }), out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const section = (ledger: Ledger) => firstPlanSection(ledger, "orchid", 1).join("\n");
const FALLBACK = /draft the fix with `--lane fix`/;
const HEADER = /No task piece drafted so far goes to the fix lane/;
const guardLines = (ledger: Ledger) => firstPlanSection(ledger, "orchid", 1).filter((l) => HEADER.test(l) || /is the fix, but its question/.test(l));

describe("the fix-lane guard is one decision from piece state and lane (#241)", () => {
  it("the table gives every state and lane exactly one action, and every accepted or dropped fix cell is silent", () => {
    const states: FixLaneState[] = ["draft", "failed", "asked", "accepted", "dropped"];
    expect(Object.keys(FIX_LANE_TABLE).sort()).toEqual([...states].sort());
    expect(FIX_LANE_TABLE).toEqual({
      draft: { fix: "silent", other: "propose again" },
      failed: { fix: "propose again", other: "propose again" },
      asked: { fix: "silent", other: "wait" },
      accepted: { fix: "silent", other: "settled" },
      dropped: { fix: "silent", other: "none" },
    });
  });

  // Each cell: what the prompt says, and whether it tells the drafter to draft a new fix.
  const cells: { state: FixLaneState | "under way"; fix: boolean; says: RegExp | null; fallback: boolean }[] = [
    { state: "draft", fix: true, says: null, fallback: false },
    { state: "draft", fix: false, says: /R1, Q1 are not asked yet: if the fix is among them, propose it again under the same id with `--lane fix`\./, fallback: true },
    { state: "failed", fix: true, says: /R1 is the fix, but its question could not be asked \(the question was refused\): propose it again under the same id with `--lane fix`, reworded\./, fallback: false },
    { state: "failed", fix: false, says: /R1, Q1 are not asked yet: if the fix is among them, propose it again under the same id with `--lane fix`\./, fallback: true },
    { state: "asked", fix: true, says: null, fallback: false },
    { state: "asked", fix: false, says: /R1 is already asked: if it is the fix, draft nothing for it and wait for the owner's answer\./, fallback: false },
    // Accepted, started or not: the owner decided, so silent. Q1 came after the accept, so it is a later piece.
    { state: "accepted", fix: true, says: null, fallback: false },
    { state: "accepted", fix: false, says: null, fallback: false },
    { state: "under way", fix: true, says: null, fallback: false },
    { state: "under way", fix: false, says: null, fallback: false },
    // The owner dropped the fix: they chose, so silent.
    { state: "dropped", fix: true, says: null, fallback: false },
    { state: "dropped", fix: false, says: /Q1 is not asked yet: if it is the fix, propose it again/, fallback: true },
  ];

  for (const c of cells) {
    it(`${c.state}, ${c.fix ? "fix lane" : "feature lane"}`, () => {
      const { ledger } = pieceIn(c.state, c.fix);
      const text = section(ledger);
      // The first plan is still in the prompt (Q1 is open), so silence is the guard's own.
      expect(text).toMatch(/Draft the plan as pieces/);
      if (c.says) expect(text).toMatch(c.says);
      else expect(guardLines(ledger)).toEqual([]);
      if (!c.says) expect(text).not.toMatch(/R1 (is|are)|R1, /);
      expect(text, "tells the drafter to draft a new fix").toMatch(c.fallback ? FALLBACK : /^(?![\s\S]*draft the fix with)/);
      // No route moves an accepted task, and Change is no route to the lane.
      expect(text).not.toMatch(/give it the fix lane|Change lets/);
    });
  }

  it("an accepted first-plan piece in the feature lane: the drafts still hear --lane fix, but no new fix is asked for", () => {
    const t = bugProject();
    const { ledger } = t;
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    proposeTask(ledger, { task: "t2", title: "Speed up save", goal: "v0.2" }, "orchestrator");
    accept(t, "t1");
    const text = section(ledger);
    expect(text).toMatch(/No task piece drafted so far goes to the fix lane \(t2\)\. t2 is not asked yet: if it is the fix, propose it again under the same id with `--lane fix`\./);
    expect(text).not.toMatch(/t1/);
    expect(text).not.toMatch(FALLBACK);
  });

  it("an asked piece holds back the new fix; once all are asked, only the wait is said", () => {
    const { ledger } = bugProject();
    proposeTask(ledger, { task: "a", title: "Repair export", goal: "v0.2" }, "orchestrator");
    expect(section(ledger)).toMatch(/a is not asked yet: if it is the fix,/);
    expect(section(ledger)).toMatch(/If a is not the fix, draft the fix/);
    proposeTask(ledger, { task: "b", title: "Polish copy", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    expect(section(ledger)).toMatch(/a, b are already asked: if the fix is among them, draft nothing for it and wait for the owner's answer\./);
    expect(section(ledger)).not.toMatch(FALLBACK);
  });

  it("an accepted task cannot be moved to the fix lane: plan propose-task refuses it", async () => {
    const t = bugProject();
    const { ledger, root } = t;
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    accept(t, "t1");
    const r = await orchid(root, ["plan", "propose-task", "t1", "Repair export", "--goal", "v0.2", "--lane", "fix"]);
    expect(r).toMatchObject({ code: 1 });
    expect(r.err).toMatch(/There is already a task t1\./);
    expect(ledger.getTask("t1")!.lane).toBe("feature");
  });
});

describe("the fix-lane guard keeps to the first plan, and goes once it is settled", () => {
  it("is not in the prompt once no piece is open, even with an accepted feature task not started", () => {
    const t = bugProject();
    const { ledger } = t;
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    accept(t, "t1");
    expect(ledger.getTask("t1")).toMatchObject({ lane: "feature", status: "planned" });
    // Planning still needs the owner's original examples, without asking for another fix.
    expect(section(ledger)).toContain("> Fix the crash on export");
    expect(section(ledger)).not.toMatch(/--lane fix|plan propose-|No task piece|bug report/);
  });

  it("the owner dropping the fix silences it, with a feature accepted and nothing else open", () => {
    const t = bugProject();
    const { ledger } = t;
    proposeTask(ledger, { task: "t2", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
    proposeTask(ledger, { task: "t3", title: "Repair export", goal: "v0.2", lane: "fix" }, "orchestrator");
    askPieces(ledger);
    answerPiece(ledger, taskPieceId("t3"), "Drop");
    accept(t, "t2");
    proposeTask(ledger, { task: "t4", title: "Polish copy", goal: "v0.2" }, "orchestrator");
    expect(guardLines(ledger)).toEqual([]);
    expect(section(ledger)).not.toMatch(FALLBACK);
  });

  it("a later feature never brings it back (probe D)", () => {
    const t = bugProject();
    const { ledger } = t;
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    accept(t, "t1");
    ledger.updateTask("t1", { status: "done" });
    expect(section(ledger)).toBe("");
    proposeGoal(ledger, { name: "v0.3", text: "y", servesPurpose: "it does" }, "orchestrator");
    proposeTask(ledger, { task: "n1", title: "Add PDF export", goal: "v0.3" }, "orchestrator");
    expect(guardLines(ledger)).toEqual([]);
    expect(section(ledger)).not.toMatch(FALLBACK);
    askPieces(ledger);
    answerPiece(ledger, goalPieceId("v0.3"), "Accept");
    applyPieces(ledger, t.paths, OWNER, "approvals");
    askPieces(ledger);
    expect(guardLines(ledger)).toEqual([]);
  });

  it("the bug-report lines show before any acceptance, and are gone with the guard in a later round (B3)", () => {
    const t = bugProject();
    const { ledger } = t;
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2", lane: "fix" }, "orchestrator");
    expect(section(ledger)).toMatch(/The owner's answer is a bug report\. Draft the fix first/);
    askPieces(ledger);
    expect(section(ledger)).toMatch(/The owner's answer is a bug report\. Draft the fix first/);
    accept(t, "t1");
    ledger.updateTask("t1", { status: "done" });
    proposeGoal(ledger, { name: "v0.3", text: "y", servesPurpose: "it does" }, "orchestrator");
    proposeTask(ledger, { task: "n1", title: "Add PDF export", goal: "v0.3" }, "orchestrator");
    expect(section(ledger)).not.toMatch(/bug report\. Draft the fix first/);
    expect(guardLines(ledger)).toEqual([]);
    expect(section(ledger)).not.toMatch(FALLBACK);
  });
});
