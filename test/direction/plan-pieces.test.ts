import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { dropGoal, getGoal, listGoals } from "../../src/direction/goals.js";
import { applyPieces, askPieces, getPiece, goalPieceId, LISTED_MAX, listPieces, MAX_OPEN_PIECES, PIECE_BATCH, pieceLane, pieceTag, planView, proposeGoal, proposeTask, savePiece, taskPieceId } from "../../src/direction/plan-pieces.js";
import { servesOf } from "../../src/direction/record.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { writeFileSync } from "node:fs";
import { git, testEnv } from "../helpers.js";
import { tempDir, tempRepo, testLedger, testProject } from "../helpers.js";

const AGENT = { ORCHID_ROLE: "orchestrator" };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function project() {
  const root = tempDir();
  const ledger = testLedger(path.join(root, "orchid.db"));
  return { ledger, paths: { orchidDir: path.join(root, ".orchid"), root, roadmap: "ROADMAP.md" } };
}

const question = (ledger: Ledger, id: string) => ledger.getQuestion(getPiece(ledger, id)!.change ?? getPiece(ledger, id)!.question!)!;
const answer = (ledger: Ledger, id: string, text: string) => ledger.answerQuestion(question(ledger, id).id, text, OWNER);

describe("a goal's question lists its tasks, and Accept takes exactly those (#286 D1)", () => {
  it("lists the drafted tasks on the goal's card; Accept adds exactly them as planned work, each serving the goal", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "Faster builds", text: "CI under five minutes" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "Cache dependencies", goal: "Faster builds" }, "orchestrator");
    proposeTask(ledger, { task: "T2", title: "Split the test job", goal: "Faster builds" }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.id)).toEqual([goalPieceId("Faster builds")]);
    const q = question(ledger, goalPieceId("Faster builds"));
    expect(q.text).toContain("Accept makes it a release goal and adds these 2 tasks as planned work for it:\n- T1 \"Cache dependencies\"\n- T2 \"Split the test job\"");
    expect(q.text).toContain("Each can still be changed or dropped on its own afterwards; a task drafted or reworded after this question is asked on its own.");
    answer(ledger, goalPieceId("Faster builds"), "Accept");
    const [o] = applyPieces(ledger, paths, OWNER, "approvals");
    expect(o).toMatchObject({ outcome: "accepted", tasks: ["T1", "T2"] });
    for (const id of ["T1", "T2"]) {
      expect(ledger.getTask(id)).toMatchObject({ status: "planned", milestone: "Faster builds" });
      expect(servesOf(ledger, id)).toEqual({ kind: "goal", ref: "Faster builds" });
      expect(existsSync(path.join(paths.orchidDir, "plans", `${id}.md`))).toBe(true);
    }
    expect(ledger.listEvents({ kind: "piece.accepted" }).map((e) => e.payload.with_goal ?? null)).toEqual([null, "Faster builds", "Faster builds"]);
    // One question for the goal and its tasks.
    expect(ledger.listQuestions()).toHaveLength(1);
  });

  it("a task title is one line of at most 100 characters, so the goal's card lists every title in full", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    expect(() => proposeTask(ledger, { task: "T1", title: "x".repeat(101), goal: "G" }, "orchestrator")).toThrow(
      "The title is 101 characters; keep it to 100 or fewer, and put the detail in --text.",
    );
    expect(getPiece(ledger, taskPieceId("T1"))).toBeUndefined();
    const long = `Cache\n  dependencies   ${"y".repeat(70)}`;
    proposeTask(ledger, { task: "T2", title: long, goal: "G" }, "orchestrator");
    const title = `Cache dependencies ${"y".repeat(70)}`;
    expect(getPiece(ledger, taskPieceId("T2"))!.name).toBe(title);
    proposeTask(ledger, { task: "T3", title: "z".repeat(100), goal: "G" }, "orchestrator");
    askPieces(ledger);
    const text = question(ledger, goalPieceId("G")).text;
    expect(text).toContain(`- T2 "${title}"\n- T3 "${"z".repeat(100)}"`);
  });

  it("the card's list is frozen when it is asked: a task drafted, retitled or moved while it is open is not added, and is asked on its own", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    proposeGoal(ledger, { name: "H" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "First", goal: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T2", title: "Second", goal: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T3", title: "Third", goal: "G" }, "orchestrator");
    askPieces(ledger);
    const before = question(ledger, "goal/g");
    // While the card is open: T4 is drafted, T2 is retitled, T3 moves to another goal.
    proposeTask(ledger, { task: "T4", title: "Fourth", goal: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T2", title: "Second, but bigger", goal: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T3", title: "Third", goal: "H" }, "orchestrator");
    const after = question(ledger, "goal/g");
    // The card is exactly the list frozen when it was asked.
    expect(after.id).toBe(before.id);
    expect(after.text).toBe(before.text);
    expect(after.text).not.toContain("T4");
    expect(getPiece(ledger, "goal/g")!.listed).toEqual([
      { task: "T1", title: "First" },
      { task: "T2", title: "Second" },
      { task: "T3", title: "Third" },
    ]);
    expect(ledger.listEvents({ kind: "piece.relisted" })).toEqual([]);
    answer(ledger, "goal/g", "Accept");
    const [o] = applyPieces(ledger, paths, OWNER, "approvals");
    expect(o).toMatchObject({ outcome: "accepted", tasks: ["T1"] });
    expect(ledger.getTask("T1")!.status).toBe("planned");
    expect(ledger.getTask("T2")).toBeUndefined();
    expect(ledger.getTask("T3")).toBeUndefined();
    expect(ledger.getTask("T4")).toBeUndefined();
    // Each listed task skipped at accept says why.
    const skipped = ledger.listEvents({ kind: "piece.skipped" }).map((e) => [e.payload.id, e.payload.reason]);
    expect(skipped).toEqual([
      [taskPieceId("T2"), 'it was retitled "Second, but bigger" after the question was asked'],
      [taskPieceId("T3"), 'it moved to the goal "H" after the question was asked'],
    ]);
    // T2 and T4 are asked on their own now that G is accepted (T3 waits for H).
    expect(askPieces(ledger).map((p) => p.id)).toEqual([taskPieceId("T2"), taskPieceId("T4")]);
    expect(question(ledger, taskPieceId("T2")).text).toContain('"Second, but bigger"');
  });

  it("the card says how many further drafts are asked on their own beyond the ones it lists", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    for (let i = 1; i <= LISTED_MAX + 3; i++) proposeTask(ledger, { task: `T${i}`, title: `Task ${i}`, goal: "G" }, "orchestrator");
    askPieces(ledger);
    const q = question(ledger, "goal/g");
    expect(q.text).toContain(`adds these ${LISTED_MAX} tasks`);
    expect(q.text).toContain("3 more drafted tasks will be asked on their own once the goal is accepted.");
    expect(q.text).not.toContain(`- T${LISTED_MAX + 1} `);
  });

  it("accepts only what was listed: a task reworded after the card was answered is asked on its own, as is a later one", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "First", goal: "G" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, "goal/g", "Accept");
    // After the owner answered, the drafter changes T1's title and adds T2: neither was on the card they accepted.
    savePiece(ledger, { ...getPiece(ledger, taskPieceId("T1"))!, name: "First, but bigger" });
    proposeTask(ledger, { task: "T2", title: "Second", goal: "G" }, "orchestrator");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(ledger.getTask("T1")).toBeUndefined();
    expect(ledger.getTask("T2")).toBeUndefined();
    expect(askPieces(ledger).map((p) => p.id).sort()).toEqual([taskPieceId("T1"), taskPieceId("T2")]);
  });

  it("after Change, the goal is accepted in the owner's words and its tasks are asked one by one", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "First", goal: "G" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, "goal/g", "Change");
    applyPieces(ledger, paths, OWNER, "approvals");
    answer(ledger, "goal/g", "Quick G: in words of my own");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getGoal(ledger, "Quick G")).toBeDefined();
    expect(ledger.getTask("T1")).toBeUndefined();
    expect(askPieces(ledger).map((p) => p.id)).toEqual([taskPieceId("T1")]);
  });

  it("Drop on the goal drops its listed tasks with it", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "First", goal: "G" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, "goal/g", "Drop");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getPiece(ledger, taskPieceId("T1"))!.status).toBe("dropped");
    expect(ledger.listTasks()).toEqual([]);
  });
});

describe("the plan, piece by piece (#97)", () => {
  it("asks each goal as its own Accept / Change / Drop question with Accept recommended, and sets nothing until answered", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "Faster builds", text: "CI under five minutes" }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.id)).toEqual([goalPieceId("Faster builds")]);
    const q = question(ledger, goalPieceId("Faster builds"));
    expect(q).toMatchObject({ kind: "choose", options: ["Accept", "Change", "Drop"], recommended: "Accept", agent_id: pieceTag("goal/faster builds") });
    expect(q.text).toMatch(/^Accept the goal "Faster builds": CI under five minutes\?/);
    expect(q.recommend_why).toBe("Drafted as a step toward the project's purpose.");
    expect(listGoals(ledger)).toEqual([]);
    expect(applyPieces(ledger, project().paths, OWNER, "approvals")).toEqual([]);
    expect(getPiece(ledger, goalPieceId("Faster builds"))!.status).toBe("asked");
  });

  it("a task drafted after its goal was answered is asked only once the goal is accepted; Accept on it adds it planned, serving the goal, in its milestone", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "Faster builds" }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.id)).toEqual([goalPieceId("Faster builds")]);
    answer(ledger, goalPieceId("Faster builds"), "Accept");
    // Drafted after the answer: the answered card is not touched, and the task waits for the goal to apply.
    proposeTask(ledger, { task: "T1", title: "Cache dependencies", goal: "Faster builds" }, "orchestrator");
    expect(ledger.listQuestions()).toHaveLength(1);
    expect(askPieces(ledger)).toEqual([]);
    expect(applyPieces(ledger, paths, OWNER, "approvals").map((o) => o.outcome)).toEqual(["accepted"]);
    expect(getGoal(ledger, "Faster builds")).toMatchObject({ name: "Faster builds", set_by: "approvals" });
    // The accepted goal and its piece state are written together.
    expect(getPiece(ledger, goalPieceId("Faster builds"))!.status).toBe("accepted");
    expect(ledger.getTask("T1")).toBeUndefined();
    const [t] = askPieces(ledger);
    expect(question(ledger, t!.id).text).toMatch(/^Accept the task T1 "Cache dependencies" for the goal "Faster builds"\?/);
    answer(ledger, taskPieceId("T1"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(ledger.getTask("T1")).toMatchObject({ status: "planned", milestone: "Faster builds", title: "Cache dependencies" });
    expect(servesOf(ledger, "T1")).toEqual({ kind: "goal", ref: "Faster builds" });
    expect(existsSync(path.join(paths.orchidDir, "plans", "T1.md"))).toBe(true);
  });

  it("drops a goal and its task drafts; nothing under it is ever asked or added", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "Plugins" }, "orchestrator");
    proposeTask(ledger, { task: "P1", title: "Plugin loader", goal: "Plugins" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, goalPieceId("Plugins"), "Drop");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getPiece(ledger, goalPieceId("Plugins"))!.status).toBe("dropped");
    expect(getPiece(ledger, taskPieceId("P1"))!.status).toBe("dropped");
    expect(askPieces(ledger)).toEqual([]);
    expect(listGoals(ledger)).toEqual([]);
    expect(ledger.listTasks()).toEqual([]);
    expect(() => proposeTask(ledger, { task: "P2", title: "More", goal: "Plugins" }, "orchestrator")).toThrow(/dropped the goal "Plugins"/);
    expect(() => proposeGoal(ledger, { name: "Plugins" }, "orchestrator")).toThrow(/dropped the goal "Plugins"/);
  });

  it("Change asks for the owner's wording with the draft recommended, and accepts it as it stands", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "Faster builds", text: "CI under five minutes" }, "orchestrator");
    proposeTask(ledger, { task: "T1", title: "Cache dependencies", goal: "Faster builds" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, goalPieceId("Faster builds"), "Change");
    expect(applyPieces(ledger, paths, OWNER, "approvals").map((o) => o.outcome)).toEqual(["change-asked"]);
    const change = question(ledger, goalPieceId("Faster builds"));
    expect(change).toMatchObject({ kind: "text", recommended: "Faster builds: CI under five minutes", agent_id: "piece:goal/faster builds:change" });
    expect(listGoals(ledger)).toEqual([]);
    ledger.answerQuestion(change.id, "Quick CI: every check in three minutes", OWNER);
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(listGoals(ledger).map((g) => [g.name, g.text])).toEqual([["Quick CI", "every check in three minutes"]]);
    // The renamed goal keeps its task draft.
    expect(getPiece(ledger, taskPieceId("T1"))!.goal).toBe("Quick CI");
    expect(askPieces(ledger).map((p) => p.id)).toEqual([taskPieceId("T1")]);
    // A task's change is its title, accepted as it stands.
    answer(ledger, taskPieceId("T1"), "Change");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(question(ledger, taskPieceId("T1"))).toMatchObject({ kind: "text", recommended: "Cache dependencies" });
    answer(ledger, taskPieceId("T1"), "Cache npm and pip downloads");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(ledger.getTask("T1")).toMatchObject({ title: "Cache npm and pip downloads", status: "planned", milestone: "Quick CI" });
  });

  it(`keeps at most ${PIECE_BATCH} piece questions open, goals first, then tasks goal by goal`, () => {
    const { ledger, paths } = project();
    for (const g of ["A", "B"]) proposeGoal(ledger, { name: g }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.id)).toEqual(["goal/a", "goal/b"]);
    answer(ledger, "goal/a", "Accept");
    answer(ledger, "goal/b", "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    // Drafted after the goals were accepted: each is asked on its own.
    for (const [t, g] of [["B1", "B"], ["A1", "A"], ["B2", "B"], ["A2", "A"], ["A3", "A"], ["B3", "B"]] as const) proposeTask(ledger, { task: t, title: `Task ${t}`, goal: g }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.task)).toEqual(["A1", "A2", "A3", "B1", "B2"]);
    expect(ledger.listQuestions("open")).toHaveLength(PIECE_BATCH);
    answer(ledger, "task/A1", "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(askPieces(ledger).map((p) => p.task)).toEqual(["B3"]);
    // One answer, one piece: only A1 became a task.
    expect(ledger.listTasks().map((t) => t.id)).toEqual(["A1"]);
  });

  it("ignores an answer that is not the owner's, and re-asks a piece whose question was cancelled", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "G" }, "orchestrator");
    askPieces(ledger);
    const q = question(ledger, "goal/g");
    ledger.db.prepare("UPDATE questions SET status = 'answered', answer = 'Accept', answered_by = 'worker' WHERE id = ?").run(q.id);
    expect(applyPieces(ledger, paths, OWNER, "approvals")).toEqual([]);
    expect(listGoals(ledger)).toEqual([]);
    ledger.db.prepare("UPDATE questions SET status = 'cancelled' WHERE id = ?").run(q.id);
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getPiece(ledger, "goal/g")!.status).toBe("draft");
    expect(askPieces(ledger)[0]!.question).not.toBe(q.id);
  });

  it("orchid plan: an agent drafts pieces and the owner is asked; a task names a proposed goal", async () => {
    const repo = tempRepo();
    const g = await orchid(repo, ["plan", "propose-goal", "Faster builds", "--text", "CI under five minutes", "--why", "Your answer asked for quicker CI."], AGENT);
    expect(g.out).toMatch(/^Drafted the goal "Faster builds"\. Asked the owner to accept, change or drop it \(question #\d+\)\.$/);
    const t = await orchid(repo, ["plan", "propose-task", "T1", "Cache dependencies", "--goal", "Faster builds"], AGENT);
    // Drafted after the goal's card was asked: the card is frozen, so T1 waits for the goal and is asked on its own.
    expect(t.out).toMatch(/^Drafted the task T1 "Cache dependencies" for the goal "Faster builds"\. It is asked once the goal "Faster builds" is accepted and fewer than 5 plan questions are open\.$/);
    const bad = await orchid(repo, ["plan", "propose-task", "T2", "Other", "--goal", "Nope"], AGENT);
    expect(bad.err).toMatch(/No goal "Nope" is proposed or set/);
    expect((await orchid(repo, ["plan"])).out).toMatch(/^Goal "Faster builds": CI under five minutes \[asked, question #\d+\]\n {2}T1 "Cache dependencies" \[draft\]$/);
    const p = testProject(repo);
    expect(p.ledger.listQuestions("open")[0]!.recommend_why).toBe("Your answer asked for quicker CI.");
    expect(listPieces(p.ledger)).toHaveLength(2);
    expect(listGoals(p.ledger)).toEqual([]);
    expect(p.ledger.listTasks()).toEqual([]);
    expect(planView(p.ledger)).toContain("[draft]");
    const goalQ = p.ledger.listQuestions("open")[0]!.id;
    p.close();
    expect((await orchid(repo, ["question", "answer", String(goalQ), "Accept"])).code).toBe(0);
    const applied = await orchid(repo, ["plan", "apply"]);
    expect(applied.out).toMatch(/^Goal "Faster builds": accepted\./);
    expect(applied.out).not.toContain("with T1");
  });

  it("the daemon's approvals pass applies the intent and piece answers, traces an accepted piece once, and asks the next", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { askIntent, foundInRepo } = await import("../../src/direction/intent.js");
    const repo = tempRepo();
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), log: () => {} });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      askIntent(ledger, "app", foundInRepo(repo));
      ledger.answerQuestion(ledger.listQuestions().find((q) => q.agent_id === "intent:release")!.id, "Faster builds", OWNER);
      proposeGoal(ledger, { name: "Faster builds" }, "orchestrator");
      proposeGoal(ledger, { name: "Plugins" }, "orchestrator");
      proposeTask(ledger, { task: "T1", title: "Cache dependencies", goal: "Faster builds" }, "orchestrator");
      askPieces(ledger);
      answer(ledger, "goal/faster builds", "Accept");
      answer(ledger, "goal/plugins", "Drop");
      daemon.approvals();
      expect(listGoals(ledger).map((g) => g.name)).toEqual(["Faster builds"]);
      // T1 was listed on the goal's card, so the goal's yes accepted it too (#286 D1).
      expect(getPiece(ledger, "task/T1")!.status).toBe("accepted");
      const lines = ledger.listEvents({ kind: "actor.trace" }).filter((e) => e.actor === "approvals").map((e) => String(e.payload.line));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^approvals: Kept your answer about the next release for the plan \(#\d+\)\.$/);
      expect(lines[1]).toMatch(/^approvals: Set the goal "Faster builds" with its listed task T1 as planned work, on your yes to #\d+ at <t:\d+:t>\.$/);
      expect(ledger.listEvents({ limit: 1000 }).filter((e) => e.actor === "owner" && e.kind.startsWith("piece"))).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("a goal-less project nobody asked is not asked by the daemon: its open roadmap sections are the owner's intent (#211, #285)", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Parser\n\nParse.\n");
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), log: () => {} });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      daemon.approvals();
      daemon.approvals();
      expect(ledger.listQuestions()).toEqual([]);
    } finally {
      await daemon.stop();
    }
    // The orchestrator drafts pieces from those sections, waits for no answer, and each piece is the owner's check.
    const prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("## The first plan");
    expect(prompt).not.toMatch(/Wait for the owner's answers/);
    expect(prompt).toMatch(/The open sections of ROADMAP\.md \(or TODO\.md\) stand for the owner's intent/);
    expect(prompt).toMatch(/none is coming/);
    expect(prompt).toMatch(/each piece question is the owner's check/);
  });

  it("the first plan waits only for intent questions that are open, never for ones cancelled or never asked (#211)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, foundInRepo } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const root = paths.root;
    expect(firstPlanSection(ledger, "orchid", undefined).join("\n")).not.toMatch(/Wait for/);
    const asked = askIntent(ledger, "app", foundInRepo(root)).asked;
    expect(firstPlanSection(ledger, "orchid", undefined).join("\n")).toMatch(/Wait for the owner's answers/);
    for (const q of asked) ledger.cancelQuestion(q.id);
    const text = firstPlanSection(ledger, "orchid", undefined).join("\n");
    expect(text).not.toMatch(/Wait for/);
    expect(text).toMatch(/stand for the owner's intent/);
  });

  it("an intent answer the owner gave but Orchid has not applied yet is still coming: wait for it, never 'none is coming' (#211)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [{ file: "ROADMAP.md", heading: "Parser" }], milestones: [], purpose: undefined }).asked;
    for (const q of asked) ledger.answerQuestion(q.id, q.agent_id === "intent:release" ? "Fix the crash on export" : "x", OWNER);
    const text = firstPlanSection(ledger, "orchid", 1).join("\n");
    expect(text).not.toMatch(/none is coming/);
    expect(text).toMatch(/Wait for the owner's answers \(questions #\d+, #\d+, #\d+\) before drafting/);
    expect(text).toMatch(/Orchid applies the answers shortly/);
    // Once applied, the prompt drafts from it.
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    const applied = firstPlanSection(ledger, "orchid", 1).join("\n");
    expect(applied).not.toMatch(/Wait for/);
    expect(applied).toContain("- The owner's answer about the next release: Fix the crash on export");
  });

  it("with no answer about the next release, none coming and no open roadmap section, drafts nothing and waits for the owner's request (#285)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { ledger } = project();
    const text = firstPlanSection(ledger, "orchid", 0).join("\n");
    expect(text).toMatch(/Draft nothing/);
    expect(text).toMatch(/wait for the owner's request/);
    expect(text).not.toMatch(/plan propose-goal/);
    expect(text).not.toMatch(/stand for the owner's intent/);
    expect(firstPlanSection(ledger, "orchid", 2).join("\n")).toMatch(/stand for the owner's intent/);
  });

  it("a bug-report answer with task pieces drafted but none in the fix lane says so in the prompt (#241)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
    ledger.answerQuestion(asked.find((q) => q.agent_id === "intent:release")!.id, "Fix the crash on export and add dark mode", OWNER);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    const NONE = /No task piece drafted so far goes to the fix lane/;
    expect(firstPlanSection(ledger, "orchid", 0).join("\n")).not.toMatch(NONE);
    proposeGoal(ledger, { name: "v0.2" }, "orchestrator");
    proposeTask(ledger, { task: "D1", title: "Dark mode", goal: "v0.2" }, "orchestrator");
    const text = firstPlanSection(ledger, "orchid", 0).join("\n");
    expect(text).toMatch(NONE);
    expect(text).toMatch(/D1 is not asked yet: if it is the fix, propose it again under the same id with `--lane fix`\./);
    proposeTask(ledger, { task: "X1", title: "Export no longer crashes", goal: "v0.2", lane: "fix" }, "orchestrator");
    expect(firstPlanSection(ledger, "orchid", 0).join("\n")).not.toMatch(NONE);
  });

  it("a drafted task whose own title gives it the fix lane counts as the fix: no nudge toward a second fix piece (round 3)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
    ledger.answerQuestion(asked.find((q) => q.agent_id === "intent:release")!.id, "Fix the crash on export", OWNER);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    proposeGoal(ledger, { name: "v0.2", text: "x", servesPurpose: "it does" }, "orchestrator");
    proposeTask(ledger, { task: "t1", title: "Add dark mode", goal: "v0.2" }, "orchestrator");
    expect(firstPlanSection(ledger, "orchid", 1).join("\n")).toMatch(/No task piece drafted so far/);
    proposeTask(ledger, { task: "t2", title: "Fix the crash on export", goal: "v0.2" }, "orchestrator");
    expect(pieceLane(getPiece(ledger, taskPieceId("t2"))!)).toBe("fix");
    expect(firstPlanSection(ledger, "orchid", 1).join("\n")).not.toMatch(/No task piece drafted so far/);
  });

  it("a fix piece already asked but in the feature lane: wait for the owner's answer, never draft it again (round 3)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
    ledger.answerQuestion(asked.find((q) => q.agent_id === "intent:release")!.id, "Fix the crash on export", OWNER);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    proposeGoal(ledger, { name: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, goalPieceId("v0.2"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    proposeTask(ledger, { task: "R1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    expect(getPiece(ledger, taskPieceId("R1"))!.status).toBe("asked");
    const text = firstPlanSection(ledger, "orchid", 1).join("\n");
    expect(text).toMatch(/No task piece drafted so far goes to the fix lane \(R1\)/);
    expect(text).toMatch(/R1 is already asked: if it is the fix, draft nothing for it and wait for the owner's answer\./);
    expect(text).not.toMatch(/propose it again/);
  });

  it("a task piece's lane comes from its title alone, as for every other task: its text only mentioning bugs leaves it a feature (round 3)", () => {
    const pieces: [string, string][] = [
      ["Add Sentry", "Report crashes to Sentry so we can fix crashes when they happen."],
      ["Crash reporter", "Users' reports help us fix bugs in production."],
      ["Plugin store", "A store for plugins. Out of scope: fixing bugs in third-party plugins."],
      ["Dark mode", "Add a dark theme. This does not fix the bug in the light theme."],
      ["Bug bounty page", "A page that explains the bug bounty."],
      ["Changelog", "List what each release adds and which bugs it fixes."],
      ["Triage bot", "Labels issues; maintainers then fix the bugs."],
    ];
    // Whole pieces, text included: the text is there and is not read.
    const piece = (name: string, text: string | null, lane?: string) => ({ id: name, kind: "task" as const, name, text, lane, status: "draft" as const, by: "o", at: "", n: 1 });
    for (const [name, text] of pieces) expect(pieceLane(piece(name, text)), name).toBe("feature");
    expect(pieceLane(piece("Fix the crash on export", null))).toBe("fix");
    expect(pieceLane(piece("Add Sentry", "Report crashes", "fix"))).toBe("fix");
  });

  it("an intent question the owner answered blank is not awaited: planning goes on without it (round 3)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent, awaitedIntents } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [{ file: "ROADMAP.md", heading: "Parser" }], milestones: [], purpose: undefined }).asked;
    const release = asked.find((q) => q.agent_id === "intent:release")!;
    ledger.answerQuestion(release.id, "   ", OWNER);
    for (let i = 0; i < 3; i++) applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    expect(awaitedIntents(ledger).map((q) => q.id)).not.toContain(release.id);
    const text = firstPlanSection(ledger, "orchid", 2).join("\n");
    expect(text).not.toMatch(/Wait for/);
    expect(text).toMatch(/stand for the owner's intent/);
  });

  it("while drafting, an out-of-scope answer given but not applied yet shows in one line (round 3)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [{ file: "ROADMAP.md", heading: "Parser" }], milestones: [], purpose: undefined }).asked;
    ledger.answerQuestion(asked.find((q) => q.agent_id === "intent:release")!.id, "Fix the crash on export", OWNER);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    const oos = asked.find((q) => q.agent_id === "intent:out-of-scope")!;
    expect(firstPlanSection(ledger, "orchid", 0).join("\n")).not.toMatch(/Out of scope/);
    ledger.answerQuestion(oos.id, "No plugin store", OWNER);
    const lines = firstPlanSection(ledger, "orchid", 0).filter((l) => /Out of scope/.test(l));
    expect(lines).toEqual([`- Out of scope: answered (question #${oos.id}), Orchid applies it shortly, and it shows here then.`]);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    expect(firstPlanSection(ledger, "orchid", 0).filter((l) => /Out of scope/.test(l))).toEqual(["- Out of scope (plan no work for it): No plugin store"]);
  });

  it("keeps the owner's examples for accepted tasks without drafting again or assigning them to later work (#495)", async () => {
    const { firstPlanSection } = await import("../../src/orchestrator/prompt.js");
    const { askIntent, applyIntent } = await import("../../src/direction/intent.js");
    const { paths, ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
    const release = asked.find(q => q.agent_id === "intent:release")!;
    ledger.answerQuestion(release.id, "Greet the user.\nWith no name print Hello, world!", OWNER);
    applyIntent(ledger, path.join(paths.root, "ROADMAP.md"), OWNER, "approvals");
    const accept = (name: string, task: string) => {
      proposeGoal(ledger, { name }, "orchestrator");
      proposeTask(ledger, { task, title: "One command", goal: name, why: "Maybe Hello there!" }, "orchestrator");
      askPieces(ledger);
      if (task === "T1") {
        answer(ledger, goalPieceId(name), "Change");
        applyPieces(ledger, paths, OWNER, "approvals");
        answer(ledger, goalPieceId(name), "Greeting: Print Bonjour! instead.");
        applyPieces(ledger, paths, OWNER, "approvals");
        askPieces(ledger);
        answer(ledger, taskPieceId(task), "Accept");
      } else answer(ledger, goalPieceId(name), "Accept");
      applyPieces(ledger, paths, OWNER, "approvals");
    };
    accept("Greeting", "T1");
    accept("Later", "T2");
    const text = firstPlanSection(ledger, "orchid", 0).join("\n");
    expect(text).toContain("T1: One command");
    expect(text).toContain("Greeting: Print Bonjour! instead.");
    expect(text).toContain("take precedence");
    expect(text).toContain(`#${release.id}`);
    expect(text).toContain("> Greet the user.\n> With no name print Hello, world!");
    expect(text).not.toMatch(/T2|propose-goal|propose-task|Hello there!/);
    dropGoal(ledger, "Greeting", { owner: true, actor: "owner" });
    expect(firstPlanSection(ledger, "orchid", 0)).toEqual([]);
  });

  it("a goal the owner dropped with goal drop frees its name: it can be proposed again as a new piece (#211)", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "Faster builds" }, "orchestrator");
    askPieces(ledger);
    const first = getPiece(ledger, goalPieceId("Faster builds"))!;
    answer(ledger, goalPieceId("Faster builds"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getGoal(ledger, "Faster builds")).toBeDefined();
    expect(() => proposeGoal(ledger, { name: "Faster builds" }, "orchestrator")).toThrow(/already a release goal/);
    dropGoal(ledger, "Faster builds", { owner: true, actor: "owner" });
    // Its name is free again, but no task goes under it until the owner accepts it again.
    expect(() => proposeTask(ledger, { task: "T9", title: "Cache", goal: "Faster builds" }, "orchestrator")).toThrow(/^The owner dropped the goal "Faster builds" after accepting it; no task goes under it until it is accepted again: propose it again only if the owner asks for it\.$/);
    proposeGoal(ledger, { name: "Faster builds" }, "orchestrator");
    proposeGoal(ledger, { name: "Plugins" }, "orchestrator");
    const again = getPiece(ledger, goalPieceId("Faster builds"))!;
    expect(again.status).toBe("draft");
    expect(again.question).toBeUndefined();
    expect(again.n).toBeGreaterThan(first.n);
    expect(again.n).toBeLessThan(getPiece(ledger, goalPieceId("Plugins"))!.n);
    expect(askPieces(ledger).map((p) => p.id)).toEqual([goalPieceId("Faster builds"), goalPieceId("Plugins")]);
    answer(ledger, goalPieceId("Faster builds"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    expect(getGoal(ledger, "Faster builds")).toBeDefined();
    proposeTask(ledger, { task: "T9", title: "Cache", goal: "Faster builds" }, "orchestrator");
  });

  it("with no release goal, the orchestrator drafts pieces from the owner's answers, never roadmap tasks", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Parser\n\nParse.\n\n## Export\n\nExport.\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "roadmap");
    expect((await orchid(repo, ["adopt"])).code).toBe(0);
    let prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("## The first plan");
    expect(prompt).toMatch(/Wait for the owner's answers \(questions #1, #2, #3\) before drafting/);
    expect(prompt).not.toContain("## Roadmap sections without a task");
    expect(prompt).not.toContain("First read the roadmap and add every section");
    const next = await orchid(repo, ["next"], AGENT);
    expect(next.out).toMatch(/^No release goals yet\. These sections of .*ROADMAP\.md are input to the first plan, not tasks:\n- Parser\n- Export\nPropose what fits/);

    expect((await orchid(repo, ["question", "answer", "2", "A parser first"])).code).toBe(0);
    expect((await orchid(repo, ["plan", "apply"])).out).toBe("Applied your answer about the next release (#2).");
    prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("- The owner's answer about the next release: A parser first");
    expect(prompt).toContain('Draft the plan as pieces from these answers: each release goal first, then the tasks under each:\n- `orchid plan propose-goal "<name>"');
    expect(prompt).toContain("Never act on an answer to a piece question yourself, and never add the plan with task add.");

    // Once the owner accepted a goal and no piece is open, the section goes and roadmap gaps are listed as before.
    await orchid(repo, ["plan", "propose-goal", "Parser"], AGENT);
    expect((await orchid(repo, ["question", "answer", "4", "Accept"])).code).toBe(0);
    await orchid(repo, ["plan", "apply"]);
    prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).not.toContain("## The first plan");
    expect(prompt).toContain("## Roadmap sections without a task");
  });

  it("refuses a piece whose wording would ask the owner to run a command, before saving any draft", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "CI" }, "orchestrator");
    expect(() => proposeTask(ledger, { task: "T1", title: "Run git hooks in CI", goal: "CI" }, "orchestrator")).toThrow(/asks the owner to run a command \(git hooks in CI/);
    expect(() => proposeGoal(ledger, { name: "Speed", text: "push with --force when stuck" }, "orchestrator")).toThrow(/--force/);
    expect(getPiece(ledger, taskPieceId("T1"))).toBeUndefined();
    expect(getPiece(ledger, goalPieceId("Speed"))).toBeUndefined();
    expect(listPieces(ledger).map((p) => p.id)).toEqual(["goal/ci"]);
  });

  it("a piece that cannot be asked is marked failed with its reason, logged once, and the rest are still asked", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "A" }, "orchestrator");
    proposeGoal(ledger, { name: "B" }, "orchestrator");
    // A draft saved before the check existed, or edited in the ledger, with wording the question refuses.
    const bad = getPiece(ledger, "goal/a")!;
    savePiece(ledger, { ...bad, text: "run `orchid stream merge web` first" });
    expect(askPieces(ledger).map((p) => p.id)).toEqual(["goal/b"]);
    expect(getPiece(ledger, "goal/a")).toMatchObject({ status: "failed" });
    expect(getPiece(ledger, "goal/a")!.reason).toMatch(/asks the owner to run a command/);
    expect(askPieces(ledger)).toEqual([]);
    expect(ledger.listEvents({ kind: "piece.failed" })).toHaveLength(1);
    expect(planView(ledger)).toMatch(/Goal "A": run .* \[failed: Refused: the question asks the owner to run a command/);
    // Proposing it again with new wording replaces the failed draft.
    proposeGoal(ledger, { name: "A", text: "merge the web stream" }, "orchestrator");
    expect(askPieces(ledger).map((p) => p.id)).toEqual(["goal/a"]);
  });

  it("reads yes, y and ok as Accept, and re-asks any other answer that is not a button", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "A" }, "orchestrator");
    proposeGoal(ledger, { name: "B" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, "goal/a", "yes");
    const first = question(ledger, "goal/b").id;
    answer(ledger, "goal/b", "maybe later");
    expect(applyPieces(ledger, paths, OWNER, "approvals").map((o) => [o.piece.id, o.outcome])).toEqual([["goal/a", "accepted"], ["goal/b", "unclear"]]);
    expect(listGoals(ledger).map((g) => g.name)).toEqual(["A"]);
    expect(getPiece(ledger, "goal/b")!.status).toBe("draft");
    const again = askPieces(ledger);
    expect(again.map((p) => p.id)).toEqual(["goal/b"]);
    expect(again[0]!.question).not.toBe(first);
    expect(question(ledger, "goal/b").text).toMatch(/^Your answer "maybe later" is not Accept, Change or Drop\. Accept the goal "B"\?/);
  });

  it(`caps the open pieces at ${MAX_OPEN_PIECES}`, () => {
    const { ledger } = project();
    for (let i = 0; i < MAX_OPEN_PIECES; i++) proposeGoal(ledger, { name: `G${i}` }, "orchestrator");
    expect(() => proposeGoal(ledger, { name: "One more" }, "orchestrator")).toThrow(`${MAX_OPEN_PIECES} plan pieces already wait for the owner. Wait for their answers before drafting more.`);
  });

  it("only the orchestrator or the owner drafts pieces; only the owner's plan apply applies, as the approvals actor (#495)", async () => {
    const repo = tempRepo();
    const w = await orchid(repo, ["plan", "propose-goal", "G"], { ORCHID_ROLE: "worker" });
    expect(w.code).toBe(1);
    expect(w.err).toMatch(/Only the orchestrator drafts plan pieces/);
    expect((await orchid(repo, ["plan", "propose-goal", "G"], AGENT)).code).toBe(0);
    await orchid(repo, ["question", "answer", "1", "Accept"]);
    const agent = await orchid(repo, ["plan", "apply"], AGENT);
    expect(agent.code).toBe(0);
    expect(agent.out).toBe("Nothing applied: only Orchid itself, or the owner in their own terminal with Orchid stopped, applies the owner's answers. Orchid applies them itself when it next runs.");
    const before = testProject(repo);
    expect(getGoal(before.ledger, "G")).toBeUndefined();
    before.close();
    const owner = await orchid(repo, ["plan", "apply"]);
    expect(owner.out).toBe('Goal "G": accepted.');
    const p = testProject(repo);
    expect(getGoal(p.ledger, "G")).toMatchObject({ set_by: "approvals" });
  });
});

describe("an accepted task piece's lane", () => {
  function accepted(title = "Repair export") {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, goalPieceId("v0.2"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    proposeTask(ledger, { task: "R1", title, goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, taskPieceId("R1"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    return { ledger, paths };
  }

  it("an accepted task's lane is fixed: proposing it again is refused, with or without --lane, and nothing changes", () => {
    const { ledger } = accepted();
    const questions = ledger.listQuestions().length;
    for (const lane of [undefined, "fix", "maintenance"]) {
      expect(() => proposeTask(ledger, { task: "R1", title: "Repair export", goal: "v0.2", ...(lane ? { lane } : {}) }, "orchestrator")).toThrow("There is already a task R1.");
    }
    expect(ledger.getTask("R1")!.lane).toBe("feature");
    expect(getPiece(ledger, taskPieceId("R1"))).toMatchObject({ status: "accepted" });
    expect(getPiece(ledger, taskPieceId("R1"))!.lane).toBeUndefined();
    expect(ledger.listQuestions().length).toBe(questions);
    expect(ledger.listEvents({ kind: "piece.lane_set" })).toEqual([]);
  });

  it("refuses a lane that is neither built in nor configured, naming the lanes it takes", () => {
    const { ledger } = project();
    proposeGoal(ledger, { name: "v0.2" }, "orchestrator");
    expect(() => proposeTask(ledger, { task: "R2", title: "Repair export", goal: "v0.2", lane: "bogus" }, "orchestrator")).toThrow('There is no lane "bogus". Use fix, feature or maintenance.');
    expect(getPiece(ledger, taskPieceId("R2"))).toBeUndefined();
    expect(proposeTask(ledger, { task: "R2", title: "Repair export", goal: "v0.2", lane: "docs", lanes: { docs: { min: 0 } } }, "orchestrator").lane).toBe("docs");
    expect(proposeTask(ledger, { task: "R3", title: "Tidy", goal: "v0.2", lane: " maintenance " }, "orchestrator").lane).toBe("maintenance");
  });

  it("a plan file that can't be drafted after the accept leaves the piece accepted, not back to draft", () => {
    const { ledger, paths } = project();
    proposeGoal(ledger, { name: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, goalPieceId("v0.2"), "Accept");
    applyPieces(ledger, paths, OWNER, "approvals");
    proposeTask(ledger, { task: "R1", title: "Repair export", goal: "v0.2" }, "orchestrator");
    askPieces(ledger);
    answer(ledger, taskPieceId("R1"), "Accept");
    // No .orchid folder to draft into: drafting the plan throws.
    const out = applyPieces(ledger, { ...paths, orchidDir: undefined as unknown as string }, OWNER, "approvals");
    expect(out.map((o) => o.outcome)).toEqual(["accepted"]);
    expect(getPiece(ledger, taskPieceId("R1"))!.status).toBe("accepted");
    expect(ledger.getTask("R1")).toBeDefined();
    expect(ledger.listEvents({ kind: "plan.draft_failed" }).map((e) => e.payload.task)).toEqual(["R1"]);
  });
});
