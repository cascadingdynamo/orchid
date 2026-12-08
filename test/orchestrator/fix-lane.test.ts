import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { applyIntent, askIntent } from "../../src/direction/intent.js";
import { applyPieces, askPieces, getPiece, goalPieceId, listPieces, proposeGoal, proposeTask, savePiece, taskPieceId } from "../../src/direction/plan-pieces.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { FIX_LANE_TABLE, type FixLaneState } from "../../src/orchestrator/fix-lane.js";
import { firstPlanSection } from "../../src/orchestrator/prompt.js";
import { tempRepo, testProject } from "../helpers.js";
import { enterIdle, ROADMAP_DONE } from "../../src/actors/index.js";

/** A project whose owner answered the next-release question with a bug report, and whose goal v0.2 is accepted. */
function bugProject() {
  const root = tempRepo();
  const ledger = testProject(root).ledger;
  const paths = { orchidDir: path.join(root, ".orchid"), root, roadmap: "ROADMAP.md" };
  const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
  for (const q of asked) ledger.answerQuestion(q.id, q.agent_id === "intent:release" ? "Fix the crash on export" : "nothing yet", OWNER);
  applyIntent(ledger, path.join(root, "ROADMAP.md"), "approvals");
  proposeGoal(ledger, { name: "v0.2", text: "x", servesPurpose: "it does" }, "orchestrator");
  askPieces(ledger);
  answerPiece(ledger, goalPieceId("v0.2"), "Accept");
  applyPieces(ledger, paths, "approvals");
  return { ledger, paths, root };
}

function answerPiece(ledger: Ledger, id: string, text: string) {
  const p = getPiece(ledger, id)!;
  ledger.answerQuestion(p.change ?? p.question!, text, OWNER);
}

/** Bring piece R1 ("Repair export", in the fix lane when `fix`) to a state through the real flow. */
function pieceIn(state: FixLaneState, fix: boolean) {
  const t = bugProject();
  const { ledger, paths } = t;
  proposeTask(ledger, { task: "R1", title: "Repair export", goal: "v0.2", ...(fix ? { lane: "fix" } : {}) }, "orchestrator");
  if (state === "failed") savePiece(ledger, { ...getPiece(ledger, taskPieceId("R1"))!, status: "failed", reason: "the question was refused" });
  if (state !== "draft" && state !== "failed") askPieces(ledger);
  if (state === "accepted" || state === "under way") {
    answerPiece(ledger, taskPieceId("R1"), "Accept");
    applyPieces(ledger, paths, "approvals");
  }
  if (state === "under way") ledger.updateTask("R1", { status: "running" });
  if (state === "dropped") {
    answerPiece(ledger, taskPieceId("R1"), "Drop");
    applyPieces(ledger, paths, "approvals");
  }
  // Another piece still open, so the first plan is still in the prompt.
  proposeTask(ledger, { task: "Q1", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
  expect(getPiece(ledger, taskPieceId("R1"))!.status).toBe(state === "under way" ? "accepted" : state);
  return t;
}

async function orchid(cwd: string, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ORCHID_ROLE: "orchestrator" }, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const section = (ledger: Ledger) => firstPlanSection(ledger, "orchid", 1).join("\n");
const FALLBACK = /draft the fix with `--lane fix`/;
const HEADER = /No task piece drafted so far goes to the fix lane/;

describe("the fix-lane guard is one decision from piece state and lane (#241, round 4)", () => {
  it("the table gives every state and lane exactly one action", () => {
    const states: FixLaneState[] = ["draft", "failed", "asked", "accepted", "under way", "dropped"];
    expect(Object.keys(FIX_LANE_TABLE).sort()).toEqual([...states].sort());
    for (const s of states) {
      expect(Object.keys(FIX_LANE_TABLE[s]).sort(), s).toEqual(["fix", "other"]);
      // Never ask twice: an asked or accepted piece is never proposed again as a draft, and never redrafted.
      if (s === "asked") expect(FIX_LANE_TABLE[s].other).toBe("wait");
      if (s === "accepted") expect(FIX_LANE_TABLE[s].other).toBe("set lane");
    }
  });

  // Each cell: what the prompt says about R1, and whether it falls back to drafting a new fix.
  const cells: { state: FixLaneState; fix: boolean; says: RegExp | null; fallback: boolean }[] = [
    { state: "draft", fix: true, says: null, fallback: false },
    { state: "draft", fix: false, says: /R1, Q1 are not asked yet: if the fix is among them, propose it again under the same id with `--lane fix`\./, fallback: true },
    { state: "failed", fix: true, says: /R1 is the fix, but its question could not be asked \(the question was refused\): propose it again under the same id with `--lane fix`, reworded\./, fallback: false },
    { state: "failed", fix: false, says: /R1, Q1 are not asked yet: if the fix is among them, propose it again under the same id with `--lane fix`\./, fallback: true },
    { state: "asked", fix: true, says: null, fallback: false },
    { state: "asked", fix: false, says: /R1 is already asked: if it is the fix, draft nothing for it and wait for the owner's answer\./, fallback: true },
    { state: "accepted", fix: true, says: null, fallback: false },
    {
      state: "accepted",
      fix: false,
      says: /R1 is accepted and not started: if it is the fix, give it the fix lane with `orchid plan propose-task R1 "Repair export" --goal "v0\.2" --lane fix`; the owner is not asked again\./,
      fallback: true,
    },
    { state: "under way", fix: true, says: null, fallback: false },
    { state: "under way", fix: false, says: /R1 is already under way: if it is the fix, draft nothing for it\./, fallback: true },
    { state: "dropped", fix: true, says: null, fallback: true },
    { state: "dropped", fix: false, says: null, fallback: true },
  ];

  for (const c of cells) {
    it(`${c.state}, ${c.fix ? "fix lane" : "feature lane"}`, () => {
      const { ledger } = pieceIn(c.state, c.fix);
      const text = section(ledger);
      if (c.says) expect(text).toMatch(c.says);
      else expect(text).not.toMatch(/R1 (is|are)|R1, /);
      expect(text, "falls back to drafting a new fix").toMatch(c.fallback ? FALLBACK : /^(?![\s\S]*draft the fix with)/);
      // A wait, never a reword: Change is not a route to the lane.
      expect(text).not.toMatch(/Change lets/);
      // An asked or accepted piece is never proposed again as a draft would be.
      if (c.state === "asked" || c.state === "accepted" || c.state === "under way") expect(text).not.toMatch(/R1[^.]*not asked yet/);
    });
  }

  it("asked, then accepted in the feature lane with another piece still open: no second fix, and the route sets the lane without asking again", async () => {
    const { ledger, root } = bugProject();
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    expect(section(ledger)).toMatch(/t1 is already asked: if it is the fix, draft nothing for it and wait for the owner's answer\./);
    answerPiece(ledger, taskPieceId("t1"), "Accept");
    applyPieces(ledger, { orchidDir: path.join(root, ".orchid"), root, roadmap: "ROADMAP.md" }, "approvals");
    proposeTask(ledger, { task: "t2", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
    expect(ledger.getTask("t1")!.lane).toBe("feature");
    const text = section(ledger);
    expect(text).toMatch(HEADER);
    expect(text).toMatch(/t1 is accepted and not started: if it is the fix, give it the fix lane with `orchid plan propose-task t1 "Repair export" --goal "v0\.2" --lane fix`/);
    expect(text).toMatch(/t2 is not asked yet: if it is the fix, propose it again/);
    expect(text).toMatch(/If none of them is the fix, draft the fix with `--lane fix`/);

    // Following the route: the task takes the fix lane, nothing new is asked, and the guard goes quiet.
    // Under the roadmap-done Idle, a stream opened --lane fix on the feature task is refused: the task's lane decides.
    enterIdle(ledger, ROADMAP_DONE);
    expect((await orchid(root, ["stream", "open", "export", "--lane", "fix", "--task", "t1"])).err).toMatch(/^Refused: the roadmap is done/);
    const questions = ledger.listQuestions().length;
    const relane = await orchid(root, ["plan", "propose-task", "t1", "Repair export", "--goal", "v0.2", "--lane", "fix"]);
    expect(relane).toMatchObject({ code: 0, err: "" });
    expect(relane.out).toMatch(/t1 "Repair export" now goes to the fix lane; the owner accepted it already and is not asked again\./);
    expect(ledger.getTask("t1")!.lane).toBe("fix");
    expect(getPiece(ledger, taskPieceId("t1"))).toMatchObject({ status: "accepted", lane: "fix" });
    expect(ledger.listQuestions().length).toBe(questions);
    expect(listPieces(ledger).filter((p) => p.status === "asked")).toEqual([]);
    expect(section(ledger)).not.toMatch(HEADER);
    expect(section(ledger)).not.toMatch(FALLBACK);
    // And now the fix opens under the roadmap-done Idle.
    const opened = await orchid(root, ["stream", "open", "export", "--lane", "fix", "--task", "t1"]);
    expect(opened).toMatchObject({ code: 0, out: "export: open" });
  });

  it("with several pieces in one state, says 'among them'; with one, 'if it is the fix'", () => {
    const { ledger } = bugProject();
    proposeTask(ledger, { task: "a", title: "Repair export", goal: "v0.2" }, "orchestrator");
    expect(section(ledger)).toMatch(/a is not asked yet: if it is the fix,/);
    expect(section(ledger)).toMatch(/If a is not the fix, draft the fix/);
    proposeTask(ledger, { task: "b", title: "Polish copy", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    expect(section(ledger)).toMatch(/a, b are already asked: if the fix is among them, draft nothing for it/);
  });
});

describe("the fix-lane guard once no piece is open", () => {
  it("stays while an accepted feature task has not started, and goes once its lane is set or it starts", () => {
    const { ledger, paths } = bugProject();
    proposeTask(ledger, { task: "t1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    proposeTask(ledger, { task: "t2", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answerPiece(ledger, taskPieceId("t1"), "Accept");
    answerPiece(ledger, taskPieceId("t2"), "Accept");
    applyPieces(ledger, paths, "approvals");
    const text = section(ledger);
    expect(text).toMatch(/t1, t2 are accepted and not started: if the fix is among them, give it the fix lane with `orchid plan propose-task <id> "<title>" --goal "<goal>" --lane fix` with its accepted title and goal/);
    // Nothing else of the first plan: it is settled.
    expect(text).not.toMatch(/Draft the plan as pieces/);
    ledger.updateTask("t2", { status: "running" });
    expect(section(ledger)).toMatch(/t1 is accepted and not started: if it is the fix/);
    ledger.updateTask("t1", { status: "running" });
    expect(section(ledger)).toBe("");
  });
});
