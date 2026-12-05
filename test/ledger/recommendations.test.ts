import { describe, expect, it } from "vitest";
import { OWNER as OWNER_ACTOR } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { normalizeQuestion, recommendationLine, recommendationRates, tookRecommendation } from "../../src/ledger/questions.js";
import { buildBoard } from "../../src/streams/board.js";
import { loadConfig } from "../../src/config.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };
const NOW = Date.parse("2026-12-05T00:00:00Z");

function setup() {
  const repo = tempRepo();
  const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd: repo, env: { PATH: process.env.PATH }, out: (x) => out.push(x), err: (x) => err.push(x) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { repo, project, ledger: project.ledger, run };
}

describe("recommended answers", () => {
  it("are required, with a one-line reason, for every kind with fixed answers", () => {
    for (const q of [
      { text: "Ship it?" },
      { text: "Which?", options: ["a", "b"] },
      { text: "Rank?", kind: "poll" as const, options: ["a", "b"] },
      { text: "Web is over the cap.", kind: "action" as const, run: "stream open web --force" },
    ]) {
      expect(() => normalizeQuestion(q, NOW)).toThrow(/needs your recommendation: --recommend <.*> --why "<one line>"/);
      expect(() => normalizeQuestion({ ...q, recommend: q.options?.[0] ?? "approve" }, NOW)).toThrow(/--recommend .* --why/);
    }
    expect(normalizeQuestion({ text: "How should it read?", kind: "text" }, NOW).recommended).toBeNull();
    expect(() => normalizeQuestion({ text: "Which?", options: ["a", "b"], recommend: "c", why: "w" }, NOW)).toThrow(/must be one of: a \/ b/);
    expect(() => normalizeQuestion({ text: "Go?", recommend: "maybe", why: "w" }, NOW)).toThrow(/approve\|reject/);
    expect(() => normalizeQuestion({ text: "Go?", recommend: "yes", why: "x".repeat(201) }, NOW)).toThrow(/one line/);
    expect(normalizeQuestion({ text: "Go?", recommend: "reject", why: "Too risky.\nIt breaks main." }, NOW)).toMatchObject({ recommended: "Rejected", recommend_why: "Too risky. It breaks main." });
    expect(normalizeQuestion({ text: "Which?", options: ["Alpha", "Beta"], recommend: "beta", why: "w" }, NOW).recommended).toBe("Beta");
    expect(normalizeQuestion({ text: "Open?", kind: "action", run: "stream open web --force", recommend: "run", why: "w" }, NOW).recommended).toBe("Run");
    // Still no silent defaults: a recommendation is shown, never picked.
    expect(() => normalizeQuestion({ text: "Rank?", kind: "poll", options: ["a", "b"], recommend: "a", why: "w", default_answer: "a" }, NOW)).toThrow(/no default/);
  });

  it("are refused from the CLI without the flags, naming them", async () => {
    const t = setup();
    const bad = await t.run(["question", "ask", "Ship the parser?"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/--recommend <approve\|reject> --why/);
    const ok = await t.run(["question", "ask", "Ship the parser?", "--recommend", "approve", "--why", "Checks are green."]);
    expect(ok.out).toBe("1");
    expect(t.ledger.getQuestion(1)).toMatchObject({ recommended: "Approved", recommend_why: "Checks are green.", status: "open" });
  });

  it("record whether the owner's answer took the recommendation, also after a change", () => {
    const t = setup();
    const q = t.ledger.askQuestion({ text: "Which DB?", options: ["sqlite", "postgres"], recommend: "sqlite", why: "No server to run." });
    expect(t.ledger.getQuestion(q.id)!.recommend_taken).toBeNull();
    t.ledger.answerQuestion(q.id, "postgres", OWNER_ACTOR);
    expect(t.ledger.getQuestion(q.id)!.recommend_taken).toBe(false);
    t.ledger.changeAnswer(q.id, "sqlite", 60_000, OWNER_ACTOR);
    expect(t.ledger.getQuestion(q.id)!.recommend_taken).toBe(true);
    const c = t.ledger.askQuestion({ text: "Merge it?", recommend: "approve", why: "Green." });
    t.ledger.answerQuestion(c.id, "yes", OWNER_ACTOR);
    expect(t.ledger.getQuestion(c.id)!.recommend_taken).toBe(true);
    const free = t.ledger.askQuestion({ text: "Anything else?", kind: "text" });
    t.ledger.answerQuestion(free.id, "No", OWNER_ACTOR);
    expect(t.ledger.getQuestion(free.id)!.recommend_taken).toBeNull();
    expect(t.ledger.listEvents({ kind: "question.answered" })[0]!.payload).toMatchObject({ recommended: "sqlite", took: false });
  });

  it("match answers per kind", () => {
    expect(tookRecommendation({ kind: "action", multi: false, recommended: "Run" }, "Done: opened web")).toBe(true);
    expect(tookRecommendation({ kind: "action", multi: false, recommended: "Run" }, "Declined")).toBe(false);
    expect(tookRecommendation({ kind: "confirm", multi: false, recommended: "Rejected" }, "Rejected")).toBe(true);
    expect(tookRecommendation({ kind: "poll", multi: true, recommended: "B" }, "A, B")).toBe(true);
    expect(tookRecommendation({ kind: "choose", multi: false, recommended: null }, "A")).toBeNull();
  });

  it("show an agreement rate per kind on the board", () => {
    const qs = [
      ...Array.from({ length: 19 }, () => ({ kind: "confirm" as const, status: "answered", recommend_taken: true })),
      { kind: "confirm" as const, status: "answered", recommend_taken: false },
      { kind: "choose" as const, status: "answered", recommend_taken: true },
      { kind: "choose" as const, status: "open", recommend_taken: null },
      { kind: "text" as const, status: "answered", recommend_taken: null },
    ];
    expect(recommendationRates(qs)).toEqual([
      { kind: "confirm", taken: 19, answered: 20 },
      { kind: "choose", taken: 1, answered: 1 },
    ]);
    expect(recommendationLine(qs)).toBe("⭐ Recommendations taken: confirm 95% (19/20) · choose 100% (1/1)");
    expect(recommendationLine([])).toBeUndefined();
    const t = setup();
    const q = t.ledger.askQuestion({ text: "Merge it?", recommend: "approve", why: "Green." });
    t.ledger.answerQuestion(q.id, "Approved", OWNER_ACTOR);
    expect(buildBoard(t.ledger, loadConfig(t.repo)).recommendations).toEqual([{ kind: "confirm", taken: 1, answered: 1 }]);
  });
});

describe("recommended answers in #inbox", () => {
  it("come first with ⭐, the reason sits under the question, and nothing is picked for the owner", async () => {
    const t = setup();
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER, project: t.project, pollMs: 0 });
    await bot.start();
    const q = t.ledger.askQuestion({ text: "Merge parser now?", recommend: "reject", why: "Its PR still has a failing check." });
    await bot.sync();
    await bot.sync();
    const card = client.inChannel("inbox").find((m) => m.id === t.ledger.getQuestion(q.id)!.discord_message_id)!;
    expect(card.buttons!.map((b) => b.label)).toEqual(["⭐ Reject", "Approve", "Answer later", "Note"]);
    expect(card.content.split("\n").slice(1, 3)).toEqual(["Merge parser now?", "⭐ Its PR still has a failing check."]);
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    await client.press(card.id, `q:${q.id}:approve`, OWNER);
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Approved", recommend_taken: false });
    const after = client.sent.find((m) => m.id === card.id)!;
    expect(after.content).not.toContain("⭐");
    expect(bot.boardText()).toContain("⭐ Recommendations taken: confirm 0% (0/1)");
    await bot.stop();
  });
});
