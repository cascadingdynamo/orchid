import { describe, expect, it } from "vitest";
import { recordBug } from "../../src/bugs/bugs.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { DISCORD_DIRECT } from "../../src/hooks/handlers.js";
import { normalizeQuestion, pollAnswer, widgetFor } from "../../src/ledger/questions.js";
import { noteBuilt } from "../../src/streams/local-land.js";
import { tempRepo, testProject, testEnv } from "../helpers.js";

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };

async function setup() {
  const repo = tempRepo();
  const project = testProject(repo);
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  const bot = new ControlBot(client, { ownerId: OWNER, project, pollMs: 0 });
  await bot.start();
  return { repo, project, client, bot, ledger: project.ledger };
}

const opts = (n: number) => Array.from({ length: n }, (_, i) => `Option ${i + 1}`);

describe("question types", () => {
  it("map to exactly one control each", () => {
    expect(widgetFor({ kind: "confirm", options: [] })).toBe("buttons");
    expect(widgetFor({ kind: "choose", options: opts(4) })).toBe("buttons");
    expect(widgetFor({ kind: "choose", options: opts(5) })).toBe("select");
    expect(widgetFor({ kind: "text", options: [] })).toBe("form");
    expect(widgetFor({ kind: "poll", options: opts(3) })).toBe("poll");
  });

  it("refuse combinations that don't fit the type", () => {
    const now = Date.parse("2026-12-04T00:00:00Z");
    expect(normalizeQuestion({ text: "Go?", recommend: "approve", why: "w" }, now).kind).toBe("confirm");
    expect(normalizeQuestion({ text: "Which?", options: ["a", "b"], recommend: "a", why: "w" }, now).kind).toBe("choose");
    expect(() => normalizeQuestion({ text: "Go?", kind: "confirm", options: ["a", "b"] }, now)).toThrow(/takes no options/);
    expect(() => normalizeQuestion({ text: "Which?", kind: "choose", options: opts(26) }, now)).toThrow(/1 to 25/);
    // No silent defaults: nothing is ever picked for the owner.
    expect(() => normalizeQuestion({ text: "Rank?", kind: "poll", options: opts(3), default_answer: "Option 1" }, now)).toThrow(/no default/);
    expect(() => normalizeQuestion({ text: "Which?", options: ["a", "b"], expires_hours: 2 }, now)).toThrow(/for polls only/);
    const poll = normalizeQuestion({ text: "Next?", kind: "poll", options: opts(3), expires_hours: 2, recommend: "Option 1", why: "w" }, now);
    expect(poll).toMatchObject({ default_answer: null, expires_at: "2026-12-04T02:00:00.000Z", multi: false });
    expect(pollAnswer({ ...poll, multi: false }, [0, 0, 0])).toBeUndefined();
    expect(pollAnswer({ ...poll, multi: false }, [0, 0, 2])).toBe("Option 3");
    expect(pollAnswer({ ...poll, multi: true }, [1, 0, 2])).toBe("Option 1, Option 3");
  });

  it("show five or more choices as a dropdown, and take the owner's pick", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "Which stream next?", options: opts(6), recommend: "Option 5", why: "Test reason." });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    // The recommended option comes first, with ⭐; the reason names it, since a dropdown hides it.
    expect(msg.select).toEqual({ id: `q:${q.id}:select`, placeholder: "Choose…", options: ["⭐ Option 5", "Option 1", "Option 2", "Option 3", "Option 4", "Option 6"] });
    expect(msg.content).toContain("⭐ Recommended: **Option 5**. Test reason.");
    await t.client.choose(msg.id, ["⭐ Option 5"], "someone-else");
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    await t.client.choose(msg.id, ["⭐ Option 5"], OWNER);
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Option 5" });
  });

  it("open a form for a typed answer", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "How should the board read?", kind: "text" });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    expect(msg.buttons!.map((b) => b.label)).toEqual(["Answer", "Answer later", "Note"]);
    await t.client.press(msg.id, `q:${q.id}:form`, OWNER);
    expect(t.client.forms[0]).toMatchObject({ id: `q:${q.id}:form`, title: `Question #${q.id}` });
    await t.client.submitForm(`q:${q.id}:form`, "  Short lines, task names first. ", OWNER);
    expect(t.ledger.getQuestion(q.id)!.answer).toBe("Short lines, task names first.");
  });

  it("post a poll that the owner's vote settles; with no votes it picks nothing and stays open", async () => {
    const t = await setup();
    const voted = t.ledger.askQuestion({ text: "Colour?", kind: "poll", options: ["Red", "Blue"], expires_hours: 24, recommend: "Red", why: "Test reason." });
    const quiet = t.ledger.askQuestion({ text: "Order?", kind: "poll", options: ["A", "B", "C"], expires_hours: 1, recommend: "A", why: "Test reason." });
    await t.bot.sync();
    const polls = t.client.inChannel("inbox").filter((m) => m.poll);
    expect(polls.map((m) => [m.poll!.answers, m.poll!.hours])).toEqual([
      [["Red", "Blue"], 24],
      [["A", "B", "C"], 1],
    ]);
    await t.client.vote(polls[0]!.id, 0, OWNER);
    expect(t.ledger.getQuestion(voted.id)).toMatchObject({ status: "answered", answer: "Red" });
    expect(polls[0]!.poll!.ended).toBe(true);
    // Past the deadline with no votes: nothing is picked; the card offers the options as buttons.
    t.ledger.db.prepare("UPDATE questions SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), quiet.id);
    await t.bot.sync();
    expect(t.ledger.getQuestion(quiet.id)).toMatchObject({ status: "open", answer: null });
    const card = t.client.sent.find((m) => m.id === t.ledger.getQuestion(quiet.id)!.discord_message_id)!;
    expect(card.content).toContain("nothing was picked");
    expect(card.buttons!.map((b) => b.label)).toEqual(["⭐ A", "B", "C", "Answer later", "Note"]);
    await t.bot.sync(); // closing again does nothing
    expect(t.ledger.listEvents({ kind: "question.poll_closed" })).toHaveLength(2);
    await t.client.press(card.id, `q:${quiet.id}:o1`, OWNER);
    expect(t.ledger.getQuestion(quiet.id)).toMatchObject({ status: "answered", answer: "B" });
    expect(card.content).toMatch(/✅ B$/);
  });

  it("take question types from the CLI and refuse a bad one", async () => {
    const t = await setup();
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, { cwd: t.repo, env: testEnv(), out: (x) => out.push(x), err: (x) => err.push(x) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    expect((await run(["question", "ask", "Which way?", "--type", "poll", "--options", "a,b", "--expires", "3", "--recommend", "a", "--why", "Test reason."])).out).toBe("1");
    expect(t.ledger.getQuestion(1)).toMatchObject({ kind: "poll", default_answer: null });
    expect((await run(["question", "ask", "Which colour?", "--type", "poll", "--options", "a,b", "--default", "b"])).err).toMatch(/no default/);
    const bad = await run(["question", "ask", "Ship it?", "--type", "confirm", "--options", "yes,no"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/A confirm question takes no options/);
  });
});

describe("reaction shortcuts and forum tags", () => {
  it("✅ on 'waits to be merged' approves merging the commit it names, 🔁 on 'Blocked' makes the task ready", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "math", lane: "feature", owned_paths: ["src/math/"], branch: "feat/math" });
    t.ledger.addTask({ id: "M1", title: "Add sum.js", status: "running", stream_id: "math" });
    t.ledger.addTask({ id: "M2", title: "Add product.js", status: "running" });
    await t.bot.sync();
    noteBuilt(t.ledger, "math", "abc1234def", "M1");
    t.ledger.updateTask("M1", { status: "done" });
    t.ledger.updateTask("M2", { status: "blocked" });
    await t.bot.sync();
    const orch = t.client.inChannel("orchestrator");
    const merge = orch.find((m) => m.content.includes("waits to be merged"))!;
    const blocked = orch.find((m) => m.content.startsWith("Blocked:"))!;
    expect(merge.reactions).toEqual(["✅"]);
    expect(blocked.reactions).toEqual(["🔁"]);
    expect(t.client.posts.find((p) => p.title === "math")!.tagIds).toEqual(["tag-ready to merge", "tag-feature"]);

    await t.client.react(merge.id, "🔁", OWNER); // the wrong emoji does nothing
    await t.client.react(merge.id, "✅", "someone-else"); // only the owner
    expect(t.ledger.listEvents({ kind: "stream.merge_approved" })).toHaveLength(0);
    await t.client.react(merge.id, "✅", OWNER);
    expect(t.ledger.listEvents({ kind: "stream.merge_approved" })[0]!.payload).toMatchObject({ stream: "math", sha: "abc1234def" });
    expect(t.client.inChannel("orchestrator").find((m) => m.id === merge.id)!.content).toContain("✅ Approved. Orchid merges it into main.");
    await t.client.react(blocked.id, "🔁", OWNER);
    expect(t.ledger.getTask("M2")!.status).toBe("ready");
  });

  it("refuses an agent's own calls to Discord", () => {
    expect(DISCORD_DIRECT.test("curl -X POST https://discord.com/api/v10/channels/1/messages")).toBe(true);
    expect(DISCORD_DIRECT.test("curl $DISCORD_WEBHOOK_URL -d x")).toBe(true);
    expect(DISCORD_DIRECT.test('curl "${DISCORD_WEBHOOK}" -d x')).toBe(true);
    expect(DISCORD_DIRECT.test("curl https://discordapp.com/api/webhooks/1/abc")).toBe(true);
    expect(DISCORD_DIRECT.test("npm test")).toBe(false);
  });
});

describe("the weekly review", () => {
  it("creates a server event with the week's report", async () => {
    const t = await setup();
    t.ledger.setSetting("discord.bugReportAt", new Date(Date.now() - 8 * 86_400_000).toISOString());
    await t.bot.sync();
    expect(t.client.events).toHaveLength(1);
    expect(t.client.events[0]).toMatchObject({ name: "Orchid weekly review", location: "#orchestrator" });
    expect(Date.parse(t.client.events[0]!.start)).toBeGreaterThan(Date.now());
  });

  it("keeps the usage and gate lines in the event however long the bug report is, and posts run numbers but no command or log path, which can name the home folder", async () => {
    const t = await setup();
    for (const [i, word] of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].entries()) {
      const commit_sha = String(i).repeat(40);
      for (const code of [1, 0]) {
        const run = t.ledger.startRun({ kind: "test", command: "npm test", cwd: t.repo, commit_sha, clean: true });
        t.ledger.db.prepare("UPDATE runs SET log_path = ? WHERE id = ?").run(`/work/.orchid/runs/${run.id}.log`, run.id);
        t.ledger.finishRun(run.id, code, 1);
        if (code) recordBug(t.ledger, DEFAULT_CONFIG, { text: `AssertionError: ${word} ${"x".repeat(80)}`, kind: "test", source: "orchid-run", run_id: run.id, commit_sha, flaky: true });
      }
    }
    // One whose failed log had no error line, so no bug names it.
    for (const code of [1, 0]) {
      const run = t.ledger.startRun({ kind: "lint", command: "HOME_DIR=/Users/someone sh /srv/work/quiet.sh", cwd: t.repo, commit_sha: "f".repeat(40), clean: true });
      t.ledger.finishRun(run.id, code, 1);
      if (!code) t.ledger.logEvent("run.mixed", { run: run.id });
    }
    t.ledger.setSetting("discord.bugReportAt", new Date(Date.now() - 8 * 86_400_000).toISOString());
    await t.bot.sync();
    const said = t.client.events[0]!.description;
    expect(said).toContain("Usage: ");
    expect(said).toMatch(/Quiet guards to review [^\n]*\.\n/);
    expect(said).toContain("cause unknown");
    expect(said).not.toContain(".log");
    const posted = t.client.sent.filter((m) => m.channelId === CHANNELS.activity).map((m) => m.content).join("\n");
    expect(posted).toContain("run #1 failed and run #2 passed on the same commit");
    expect(posted).not.toContain(".log");
    expect(posted).toContain("- `orchid run lint`: 1 failure(s); run #13 failed and run #14 passed on the same commit");
    for (const text of [said, posted]) expect(text).not.toMatch(/quiet\.sh|\/Users\/|\/srv\//);
  });
});
