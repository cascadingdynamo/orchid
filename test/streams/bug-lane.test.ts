import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { applyIntent, askIntent, foundInRepo } from "../../src/direction/intent.js";
import { applyPieces, askPieces, getPiece, goalPieceId, listPieces, proposeGoal, proposeTask, taskPieceId } from "../../src/direction/plan-pieces.js";
import { FakeIssueSource, syncIssues } from "../../src/github/issues.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { isBugReport, laneFor } from "../../src/streams/lane.js";
import { nextWork } from "../../src/streams/next.js";
import { git, tempDir, tempRepo, testLedger, testProject } from "../helpers.js";

/**
 * #241: a task whose intent or source is a bug report goes to the fix lane, in every place that
 * makes tasks, so usage pacing's "fix lane only" lets the owner's bug fix start.
 */

const AGENT = { ORCHID_ROLE: "orchestrator" };
const BUG_INTENT = "SPEC.md is a bug report. Fix the bug it describes, with a test, and commit your work.";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, gh = new FakeIssueSource()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), issues: gh, echoRuns: false }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const answerPiece = (ledger: Ledger, id: string, text: string) => ledger.answerQuestion(getPiece(ledger, id)!.question!, text, OWNER);

/** The weekly limit at 88% with 4.2 days left: default pacing opens the fix lane only (the #107 pilot). */
function pacedAt88(ledger: Ledger): void {
  ledger.setSetting("usage.last", JSON.stringify({ status: "allowed", utilization: 0.88, window: "seven_day", resetsAt: Date.now() + 4.2 * 86_400_000 }));
}

describe("a bug report is fix-lane work wherever a task is made (#241)", () => {
  it("reads a bug report from its wording, and nothing else as one", () => {
    for (const t of [BUG_INTENT, "Bug: tally counts a trailing newline as a word", "## Bug\n\nBug: wrong count", "Fix the crash when the file is empty", "fixes a regression in the parser", "Fix the counting bug"]) expect(isBugReport(t), t).toBe(true);
    for (const t of ["Add dark mode", "Debug view for streams", "Bug tracker integration", "Fix up the README wording", "Export to CSV"]) expect(isBugReport(t), t).toBe(false);
    expect(laneFor({ wording: ["Add dark mode"] })).toBe("feature");
    expect(laneFor({ wording: ["Fix the crash on start"] })).toBe("fix");
    expect(laneFor({ labels: ["Bug"] })).toBe("fix");
    expect(laneFor({ labels: ["security"] })).toBe("fix");
    expect(laneFor({ serves: { kind: "bug" } })).toBe("fix");
    // A lane someone chose stands.
    expect(laneFor({ lane: "feature", wording: ["Fix the crash on start"] })).toBe("feature");
  });

  it("task add: with no --lane, a bug report goes to the fix lane; --lane still decides", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, ["task", "add", "B1", "Fix the crash when the file is empty"])).code).toBe(0);
    expect((await orchid(repo, ["task", "add", "F1", "Add dark mode"])).code).toBe(0);
    expect((await orchid(repo, ["task", "add", "B2", "Fix the crash on exit", "--lane", "feature"])).code).toBe(0);
    expect((await orchid(repo, ["task", "add", "B3", "Bug: tally miscounts words"], AGENT)).code).toBe(0);
    const p = testProject(repo);
    expect(["B1", "F1", "B2", "B3"].map((id) => p.ledger.getTask(id)!.lane)).toEqual(["fix", "feature", "feature", "fix"]);
    p.close();
  });

  it("--lane takes only the built-in lanes and the configured ones, on task add, plan propose-task and stream open", async () => {
    const repo = tempRepo();
    const unknown = 'There is no lane "bogus". Use fix, feature or maintenance.';
    for (const argv of [
      ["task", "add", "X1", "Add dark mode", "--lane", "bogus"],
      ["stream", "open", "s1", "--lane", "bogus"],
    ]) {
      const r = await orchid(repo, argv);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.err, argv.join(" ")).toContain(unknown);
    }
    expect((await orchid(repo, ["plan", "propose-goal", "v0.2"], AGENT)).code).toBe(0);
    const piece = await orchid(repo, ["plan", "propose-task", "X2", "Add dark mode", "--goal", "v0.2", "--lane", "bogus"], AGENT);
    expect(piece).toMatchObject({ code: 1 });
    expect(piece.err).toContain(unknown);
    // A lane in orchid.config.json is taken, and named in the refusal.
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ lanes: { fix: { min: 1 }, feature: { min: 2 }, docs: { min: 0 } } }));
    expect((await orchid(repo, ["task", "add", "X3", "Write the guide", "--lane", "docs"])).code).toBe(0);
    expect((await orchid(repo, ["task", "add", "X4", "Tidy", "--lane", "maintenance"])).code).toBe(0);
    expect((await orchid(repo, ["task", "add", "X5", "Add dark mode", "--lane", "bogus"])).err).toContain('There is no lane "bogus". Use fix, feature, maintenance or docs.');
    const p = testProject(repo);
    expect([p.ledger.getTask("X1"), p.ledger.getTask("X5"), getPiece(p.ledger, taskPieceId("X2"))]).toEqual([undefined, undefined, undefined]);
    expect(p.ledger.getStream("s1")).toBeUndefined();
    expect(["X3", "X4"].map((id) => p.ledger.getTask(id)!.lane)).toEqual(["docs", "maintenance"]);
    p.close();
  });

  it("issue intake: an issue labelled bug becomes a fix task; lane:<x> still decides", async () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const gh = new FakeIssueSource();
    gh.add({ title: "Counts are wrong", labels: ["orchid", "bug"] });
    gh.add({ title: "Dark mode", labels: ["orchid", "enhancement"] });
    gh.add({ title: "Odd but wanted", labels: ["orchid", "bug", "lane:feature"] });
    await syncIssues(ledger, gh, "orchid");
    expect(ledger.listTasks().map((t) => [t.title, t.lane])).toEqual([
      ["Counts are wrong", "fix"],
      ["Dark mode", "feature"],
      ["Odd but wanted", "feature"],
    ]);
  });

  it("plan pieces: a task is a fix by its own wording or the drafter's --lane fix, never by its goal or the owner's answer alone", () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const ledger = p.ledger;
    const paths = { orchidDir: p.paths.dir, root: repo, roadmap: "ROADMAP.md" };
    askIntent(ledger, "tally", foundInRepo(repo));
    ledger.answerQuestion(ledger.listQuestions().find((q) => q.agent_id === "intent:release")!.id, BUG_INTENT, OWNER);
    applyIntent(ledger, path.join(repo, "ROADMAP.md"), "approvals");
    proposeGoal(ledger, { name: "Correct counts" }, "orchestrator");
    // The prompt tells the drafter to pass --lane fix on the fix task; the answer alone decides nothing.
    proposeTask(ledger, { task: "T1", title: "tally counts lines, words, characters correctly", goal: "Correct counts", lane: "fix" }, "orchestrator");
    proposeTask(ledger, { task: "T2", title: "A --json flag", goal: "Correct counts" }, "orchestrator");
    askPieces(ledger);
    answerPiece(ledger, goalPieceId("Correct counts"), "Accept");
    applyPieces(ledger, paths, "approvals");
    askPieces(ledger);
    answerPiece(ledger, taskPieceId("T1"), "Accept");
    answerPiece(ledger, taskPieceId("T2"), "Accept");
    applyPieces(ledger, paths, "approvals");
    expect(ledger.getTask("T1")!.lane).toBe("fix");
    expect(ledger.getTask("T2")!.lane).toBe("feature");
    expect(listPieces(ledger).filter((x) => x.status !== "accepted")).toEqual([]);
    p.close();

    // With no bug intent, a feature stays a feature, and a goal that reads as a bug fix decides nothing
    // for its tasks: a goal can hold a fix and features at once.
    const other = testProject(tempRepo());
    const otherPaths = { orchidDir: other.paths.dir, root: other.paths.root, roadmap: "ROADMAP.md" };
    proposeGoal(other.ledger, { name: "Plugins" }, "orchestrator");
    proposeGoal(other.ledger, { name: "Stability", text: "fix the crash on large files" }, "orchestrator");
    proposeTask(other.ledger, { task: "P1", title: "Plugin loader", goal: "Plugins" }, "orchestrator");
    proposeTask(other.ledger, { task: "S1", title: "Stream the file", goal: "Stability" }, "orchestrator");
    askPieces(other.ledger);
    answerPiece(other.ledger, goalPieceId("Plugins"), "Accept");
    answerPiece(other.ledger, goalPieceId("Stability"), "Accept");
    applyPieces(other.ledger, otherPaths, "approvals");
    askPieces(other.ledger);
    answerPiece(other.ledger, taskPieceId("P1"), "Accept");
    answerPiece(other.ledger, taskPieceId("S1"), "Accept");
    applyPieces(other.ledger, otherPaths, "approvals");
    expect([other.ledger.getTask("P1")!.lane, other.ledger.getTask("S1")!.lane]).toEqual(["feature", "feature"]);
    other.close();
  });

  it("a mixed answer (a bug fix and features) puts only the task drafted with --lane fix in the fix lane", async () => {
    const MIXED = "Fix the crash on export and add dark mode and a plugin store";
    const repo = tempRepo();
    const p = testProject(repo);
    const ledger = p.ledger;
    const paths = { orchidDir: p.paths.dir, root: repo, roadmap: "ROADMAP.md" };
    askIntent(ledger, "editor", foundInRepo(repo));
    ledger.answerQuestion(ledger.listQuestions().find((q) => q.agent_id === "intent:release")!.id, MIXED, OWNER);
    applyIntent(ledger, path.join(repo, "ROADMAP.md"), "approvals");
    p.close();
    // The prompt names the bug report and says to pass --lane fix on the fix task.
    const prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toMatch(/The owner's answer is a bug report/);
    expect(prompt).toMatch(/--lane fix/);
    expect(prompt).not.toMatch(/--lane feature/);
    const q = testProject(repo);
    proposeGoal(q.ledger, { name: "v0.2", servesPurpose: "x" }, "orchestrator");
    proposeTask(q.ledger, { task: "X1", title: "Export no longer crashes on long clips", goal: "v0.2", lane: "fix" }, "orchestrator");
    proposeTask(q.ledger, { task: "D1", title: "Dark mode", goal: "v0.2" }, "orchestrator");
    proposeTask(q.ledger, { task: "P1", title: "Plugin browser panel", goal: "v0.2" }, "orchestrator");
    askPieces(q.ledger);
    answerPiece(q.ledger, goalPieceId("v0.2"), "Accept");
    applyPieces(q.ledger, paths, "approvals");
    askPieces(q.ledger);
    for (const id of ["X1", "D1", "P1"]) answerPiece(q.ledger, taskPieceId(id), "Accept");
    applyPieces(q.ledger, paths, "approvals");
    expect(["X1", "D1", "P1"].map((id) => q.ledger.getTask(id)!.lane)).toEqual(["fix", "feature", "feature"]);
    q.close();
  });

  it("a goal whose text holds a fix and features puts only the task drafted with --lane fix in the fix lane", () => {
    const MIXED = "Fix the crash on export and add dark mode and a plugin store";
    const repo = tempRepo();
    const p = testProject(repo);
    const paths = { orchidDir: p.paths.dir, root: repo, roadmap: "ROADMAP.md" };
    proposeGoal(p.ledger, { name: "v0.2", text: MIXED }, "orchestrator");
    proposeTask(p.ledger, { task: "X1", title: "Export no longer crashes on long clips", goal: "v0.2", lane: "fix" }, "orchestrator");
    proposeTask(p.ledger, { task: "D1", title: "Dark mode", goal: "v0.2" }, "orchestrator");
    proposeTask(p.ledger, { task: "P1", title: "Plugin browser panel", goal: "v0.2" }, "orchestrator");
    askPieces(p.ledger);
    answerPiece(p.ledger, goalPieceId("v0.2"), "Accept");
    applyPieces(p.ledger, paths, "approvals");
    askPieces(p.ledger);
    for (const id of ["X1", "D1", "P1"]) answerPiece(p.ledger, taskPieceId(id), "Accept");
    applyPieces(p.ledger, paths, "approvals");
    expect(["X1", "D1", "P1"].map((id) => p.ledger.getTask(id)!.lane)).toEqual(["fix", "feature", "feature"]);
    p.close();
  });

  it("the #107 pilot: adopt, a bug-report intent at 88% under default pacing, starts a fix stream with nothing in front of it", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "SPEC.md"), "# Bug: tally counts a trailing newline as a word\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "spec");
    expect((await orchid(repo, ["adopt"])).code).toBe(0);
    expect((await orchid(repo, ["adopt", "--apply"])).code).toBe(0);
    let p = testProject(repo);
    // Adopt's own checks are no task and no gate: nothing is queued before the owner's request.
    expect(p.ledger.listTasks()).toEqual([]);
    const release = p.ledger.listQuestions("open").find((q) => q.agent_id === "intent:release")!;
    p.close();
    await orchid(repo, ["question", "answer", String(release.id), BUG_INTENT]);
    await orchid(repo, ["plan", "apply"]);
    // The orchestrator is told the request is a bug report, and drafts from it.
    const prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toMatch(/The owner's answer is a bug report/);
    // When nothing can start, the orchestrator says why and promises no worker (with #232).
    expect(prompt).toMatch(/Don't promise to start a worker then/);
    await orchid(repo, ["plan", "propose-goal", "Correct counts", "--serves-purpose", "counts people trust"], AGENT);
    await orchid(repo, ["plan", "propose-task", "T1", "tally counts lines, words, characters correctly", "--goal", "Correct counts", "--lane", "fix"], AGENT);
    p = testProject(repo);
    answerPiece(p.ledger, goalPieceId("Correct counts"), "Accept");
    p.close();
    await orchid(repo, ["plan", "apply"]);
    p = testProject(repo);
    answerPiece(p.ledger, taskPieceId("T1"), "Accept");
    p.close();
    await orchid(repo, ["plan", "apply"]);

    p = testProject(repo);
    const t1 = p.ledger.getTask("T1")!;
    expect(t1).toMatchObject({ lane: "fix", depends_on: [] });
    // Planned with its plan drafted; made ready (the plan step), with usage at 88% of the week.
    p.ledger.updateTask("T1", { status: "ready" });
    pacedAt88(p.ledger);
    const next = nextWork(p.ledger, loadConfig(repo), p.paths.dir, repo);
    expect(next).toMatchObject({ action: "open", lane: "fix", task: { id: "T1" } });
    p.close();
  });
});
