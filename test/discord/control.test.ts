import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { DISCORD_OWNER_LABEL, watching } from "../../src/authority/applied.js";
import { ControlBot } from "../../src/discord/control.js";
import { recordDecline, recordRunning, recordSelection } from "../../src/models/record.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier, NtfyNotifier } from "../../src/discord/notify.js";
import { splitMessage } from "../../src/discord/chat.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";

import { git, tempRepo, testProject } from "../helpers.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };

async function waitFor(cond: () => boolean, what = "condition", ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup(options: { supervised?: boolean; forum?: boolean } = {}) {
  const repo = tempRepo();
  const project = testProject(repo);
  const client = new FakeChatClient(CHANNELS, options.forum === false ? [] : ["tasks"]);
  // Without a forum, the server also lacks Community mode, so Orchid cannot make one.
  if (options.forum === false) client.noCommunity = true;
  const notifier = new MemoryNotifier();
  const runner = new FakeSessionRunner((m, s) => {
    if (m.includes("orchid checkpoint")) project.ledger.addCheckpoint({ note: "cp" });
    else s.emit({ type: "text", text: `heard: ${m.split("\n").at(-1)!.slice(0, 40)}` });
  });
  const supervisor = options.supervised
    ? testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, idleCheckMs: 10 })
    : undefined;
  const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, notifier, pollMs: 0 });
  await bot.start();
  if (supervisor) await supervisor.start();
  return { repo, project, client, notifier, runner, supervisor, bot, ledger: project.ledger };
}

describe("ControlBot", () => {
  it("registers the slash commands and says hello in #inbox", async () => {
    const t = await setup();
    expect(t.client.commands.map((c) => c.name)).toEqual(["status", "agents", "pause", "resume", "idle", "clear", "answer", "next", "skills", "streams", "usage", "priority"]);
    expect(t.client.inChannel("inbox")[0]!.content).toBe("Orchid is online. /orchid status for a summary.");
  });

  it("finishes a sync under way before it stops, so the ledger can close safely", async () => {
    const t = await setup();
    t.ledger.askQuestion({ text: "Anything?", recommend: "approve", why: "Test reason." });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const send = t.client.sendWithButtons.bind(t.client);
    t.client.sendWithButtons = async (...args) => {
      await gate;
      return send(...args);
    };
    const syncing = t.bot.sync();
    const stopping = t.bot.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false); // waits for the sync
    release();
    await stopping;
    await syncing;
    t.project.close();
    await t.bot.sync(); // a timer firing after stop does nothing
  });

  it("posts questions to #inbox with buttons and records the answer from a press", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "Merge the lexer?", agent_id: "orch-1", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    expect(msg.content).toContain("Question #1");
    expect(msg.buttons!.map((b) => b.label)).toEqual(["⭐ Approve", "Reject", "Answer later", "Note"]);
    expect(t.ledger.getQuestion(q.id)!.discord_message_id).toBe(msg.id);

    await t.client.press(msg.id, `q:${q.id}:later`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");

    await t.client.press(msg.id, `q:${q.id}:approve`, OWNER);
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Approved" });
    expect(msg.content).toMatch(/\n\n✅ Approved$/);
    // The card's badge is the confirmation: no reply after a press that worked.
    expect(t.client.replies).toEqual([]);
    expect(msg.buttons!.map((b) => b.label)).toEqual(["Change answer", "Note"]);
  });

  it("uses the question's own options as buttons", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "Which DB?", options: ["sqlite", "postgres"], recommend: "sqlite", why: "Test reason." });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    expect(msg.buttons!.map((b) => b.label)).toEqual(["⭐ sqlite", "postgres", "Answer later", "Note"]);
    await t.client.press(msg.id, `q:${q.id}:o1`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.answer).toBe("postgres");
  });

  it("ignores presses, commands and chat from anyone but the owner", async () => {
    const t = await setup({ supervised: true });
    const q = t.ledger.askQuestion({ text: "Deploy?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    await t.client.press(msg.id, `q:${q.id}:approve`, "stranger");
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    expect(await t.client.command("clear", "stranger")).toEqual(["Orchid only takes commands from its owner."]);
    await t.client.deliver({ authorId: "stranger", channelId: "c-orch", content: "rm -rf everything" });
    await new Promise((r) => setTimeout(r, 20));
    expect(t.runner.current!.received.join("\n")).not.toContain("rm -rf");
    await t.supervisor!.stop();
  });

  it("answers with /answer and passes the answer to the orchestrator", async () => {
    const t = await setup({ supervised: true });
    t.ledger.askQuestion({ text: "Use tabs?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const card = t.ledger.getQuestion(1)!.discord_message_id;
    expect(await t.client.command("answer", OWNER, { id: 1, text: "Spaces, two of them" })).toEqual([`✅ [#1](<https://discord.com/channels/g-fake/c-inbox/${card}>)`]);
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("Spaces, two of them")), "answer relayed");
    // Inside the change window, /answer again changes the answer.
    await t.client.command("answer", OWNER, { id: 1, text: "Tabs after all" });
    expect(t.ledger.getQuestion(1)!.answer).toBe("Tabs after all");
    await t.supervisor!.stop();
  });

  it("shows the usage-limit wait in /status and says /resume is only a try", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    let resumed = 0;
    const supervisor = {
      state: "limited" as const,
      status: () => ({
        state: "limited" as const,
        context: null,
        compactions: 0,
        queuedMessages: 0,
        limit: { resumeAt: "2026-12-04T21:02:00.000Z", window: "five_hour", pausedTasks: ["T1"] },
      }),
      on: () => {},
      sendFromHuman: () => {},
      heardAnswer: () => false,
      requestClear: () => {},
      pause: async () => {},
      resume: async () => {
        resumed++;
      },
    };
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0 });
    await bot.start();
    const [status] = await client.command("status", OWNER);
    expect(status).toContain("waiting for the usage limit");
    expect(status).toContain(`<t:${Date.parse("2026-12-04T21:02:00Z") / 1000}:f>`);
    expect(status).toContain("Paused tasks: T1");
    const [reply] = await client.command("resume", OWNER);
    expect(reply).toContain("Trying now");
    expect(resumed).toBe(1);
  });

  it("a config that stops loading is named in /status, and announces no merge that may not be the owner's (#432)", async () => {
    const t = await setup();
    const config = (value: object) => writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify(value));
    let minutes = 0;
    const real = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + minutes * 61_000);
    try {
      const status = async (value: object) => {
        config(value);
        // The bot reads it again once a minute, and says it anew once something happened.
        minutes++;
        t.ledger.setSetting("test.minute", String(minutes));
        return (await t.client.command("status", OWNER))[0]!;
      };
      t.ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
      t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
      // Its PRs land the work, so nothing waits on the owner, whether the config loads or not.
      const github = { github: { repo: "o/r" }, maxStreams: 8 };
      const [good, broken, fixed] = [await status(github), await status({ ...github, contextThreshold: 5 }), await status({})];
      expect(good.split("\n")[0]).not.toContain("waiting");
      expect(broken.split("\n")[0]).toBe(good.split("\n")[0]);
      expect(broken).toContain("orchid.config.json: contextThreshold must be between 0 and 1, got 5.");
      expect(good).not.toContain("orchid.config.json");
      // The owner lands this one's streams, so a config that loads says the merge waits.
      expect(fixed.split("\n")[0]).not.toBe(good.split("\n")[0]);
      expect(fixed).not.toContain("orchid.config.json");
    } finally {
      clock.mockRestore();
    }
  });

  it("a config that stops loading keeps the owner's questions and the board coming, and the board says so (#432)", async () => {
    const t = await setup();
    const file = path.join(t.repo, "orchid.config.json");
    writeFileSync(file, JSON.stringify({ contextThreshold: 5 }));
    t.ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
    const q = t.ledger.askQuestion({ text: "Which port?", options: ["80", "8080"], recommend: "80", why: "x" });
    await t.bot.sync();
    expect(t.client.inChannel("inbox").at(-1)!.content).toContain("Which port?");
    expect(t.bot.boardText()).toContain("orchid.config.json: contextThreshold must be between 0 and 1, got 5.");
    expect(t.bot.streamsText()).toContain("orchid.config.json: contextThreshold must be between 0 and 1, got 5.");
    // The answer lands too.
    await t.client.command("answer", OWNER, { id: q.id, text: "80" });
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "80" });
    writeFileSync(file, "{}");
    expect(t.bot.boardText()).not.toContain("orchid.config.json");
  });

  it("offers a merge only once the config that says how streams land loads, and until then keeps the settings it last read (#432)", async () => {
    const t = await setup();
    const file = path.join(t.repo, "orchid.config.json");
    const offers = () => t.client.inChannel("orchestrator").filter((m) => m.content.includes("waits to be merged"));
    writeFileSync(file, JSON.stringify({ actors: { discordSync: false } }));
    await t.bot.sync();
    writeFileSync(file, JSON.stringify({ actors: { discordSync: false }, contextThreshold: 5 }));
    t.ledger.askQuestion({ text: "Which port?", options: ["80", "8080"], recommend: "80", why: "x" });
    await t.bot.sync();
    expect(t.client.inChannel("inbox").filter((m) => m.content.includes("Which port?"))).toEqual([]);
    writeFileSync(file, JSON.stringify({ merge: { requirePr: false } }));
    await t.bot.sync();
    git(t.repo, "branch", "feat/web");
    t.ledger.addStream({ id: "web", display_name: "Web", lane: "feature", branch: "feat/web" });
    t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
    writeFileSync(file, JSON.stringify({ merge: { requirePr: false }, contextThreshold: 5 }));
    await t.bot.sync();
    expect(offers()).toEqual([]);
    writeFileSync(file, JSON.stringify({ merge: { requirePr: false } }));
    await t.bot.sync();
    expect(offers()).toHaveLength(1);
    expect(offers()[0]!.content).not.toContain("found no CI");
  });

  it("shows API spend in /status for API billing only, and a budget stop in its own words (#142)", async () => {
    const project = testProject(tempRepo());
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    let api: { spent: number; budget: number } | null = { spent: 12.4, budget: 50 };
    let limit: { resumeAt: string; window: string | null; pausedTasks: string[]; kind?: "usage" | "budget" } | null = null;
    let state: "running" | "limited" = "running";
    const supervisor = {
      get state() {
        return state;
      },
      status: () => ({ state, context: null, compactions: 0, queuedMessages: 0, limit, api }),
      budgetReason: "Still $12.40 of $10 this month. Raise apiBudget.monthlyUsd in orchid.config.json, then send /orchid resume.",
      on: () => {},
      sendFromHuman: () => {},
      heardAnswer: () => false,
      requestClear: () => {},
      pause: async () => {},
      resume: async () => {},
    };
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0 });
    await bot.start();
    expect((await client.command("status", OWNER))[0]).toContain("API $12.40 of $50 this month.");
    api = null;
    expect((await client.command("status", OWNER))[0]).not.toContain("API");

    api = { spent: 12.4, budget: 10 };
    state = "limited";
    limit = { resumeAt: "2027-01-01T00:00:00.000Z", window: null, pausedTasks: [], kind: "budget" };
    const [status] = await client.command("status", OWNER);
    expect(status).toContain("stopped at the API budget");
    expect(status).not.toContain("usage limit");
    expect((await client.command("resume", OWNER))[0]).toBe(supervisor.budgetReason);
  });

  it("does not relay answers to the supervisor's own questions to the orchestrator", async () => {
    const t = await setup({ supervised: true });
    const q = t.ledger.askQuestion({ text: "Weekly limit: wait?", agent_id: "supervisor", options: ["Wait for the reset"], recommend: "Wait for the reset", why: "Test reason." });
    await t.bot.sync();
    const msg = t.client.inChannel("inbox").at(-1)!;
    await t.client.press(msg.id, `q:${q.id}:o0`, OWNER);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.runner.current!.received.join("\n")).not.toContain("Weekly limit");
    await t.supervisor!.stop();
  });

  it("relays #orchestrator chat both ways, but only the orchestrator's answer to the owner", async () => {
    const t = await setup({ supervised: true });
    await waitFor(() => !t.supervisor!.status().turnActive, "first turn");
    // The startup turn's text (narration) is not posted.
    expect(t.client.inChannel("orchestrator").some((m) => m.content.startsWith("heard:"))).toBe(false);
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "what are you on?" });
    await waitFor(() => t.client.inChannel("orchestrator").some((m) => m.content.includes("heard: what are you on?")), "reply");
    expect(t.runner.current!.received.at(-1)).toMatch(/^\[From the owner, on Discord\./);
    await t.supervisor!.stop();
  });

  it("notes the orchestrator's unproven fixed claim as built, not landed, before it is posted", async () => {
    const t = await setup({ supervised: true });
    t.ledger.addStream({ id: "lex", branch: "orchid/lex" });
    t.ledger.addTask({ id: "L1", title: "Lexer", status: "done", stream_id: "lex" });
    await waitFor(() => !t.supervisor!.status().turnActive, "first turn");
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "L1 is fixed." });
    await waitFor(() => t.client.inChannel("orchestrator").some((m) => m.content.startsWith("heard:")), "reply");
    const reply = t.client.inChannel("orchestrator").find((m) => m.content.startsWith("heard:"))!.content;
    expect(reply).toBe("heard: L1 is fixed (L1: built on `orchid/lex`, not landed yet).");
    await t.supervisor!.stop();
  });

  it("posts one notice per task event, naming the task and stream, and keeps one board edited in place", async () => {
    const t = await setup({});
    t.ledger.addStream({ id: "math", lane: "feature", owned_paths: ["src/math/"], branch: "feat/math" });
    t.ledger.addTask({ id: "M1", title: "Add sum.js", status: "ready", stream_id: "math" });
    await t.bot.sync();
    const board = () => t.client.inChannel("orchestrator").filter((m) => m.content.startsWith("**Orchid board**"));
    expect(board()).toHaveLength(1);
    expect(board()[0]!.content).toContain("- **math**: idle. 0 built of 1.");
    expect(t.client.pinned).toContain(board()[0]!.id);
    t.ledger.updateTask("M1", { status: "running" });
    await t.bot.sync();
    // One start line, no why line, pointing at the board for what the worker does (#635).
    expect(t.client.inChannel("orchestrator").map((m) => m.content).filter((c) => !c.startsWith("**Orchid board**"))).toEqual([`Started **Add sum.js** (M1) in math. [The board](<${t.client.messageUrl("c-orch", board()[0]!.id)}>) shows what its worker is doing.`]);
    expect(board()).toHaveLength(1);
    expect(board()[0]!.content).toContain("working on **Add sum.js** (M1)");
    t.ledger.updateTask("M1", { status: "done" });
    await t.bot.sync();
    const lines = t.client.inChannel("orchestrator").map((m) => m.content);
    // Its last task built, the stream's merge post is the one notice: no Built line beside it (#635).
    expect(lines.filter((l) => l.startsWith("Built:"))).toEqual([]);
    expect(lines.some((l) => /Stream \[math\]\(<https:\/\/discord\.com\/channels\/g-fake\/t\d+\/t\d+>\) has finished all its tasks and waits to be merged \(branch feat\/math\)\. Its slot is free\./.test(l))).toBe(true);
    expect(board()[0]!.content).toContain("Stream slots: 0 of");
    expect(board()[0]!.content).toContain("- **math**: built, waiting to merge.");
  });

  it("runs /status, /agents, /pause, /resume and /clear", async () => {
    const t = await setup({ supervised: true });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", status: "running", last_summary: "on it" });
    const [status] = await t.client.command("status", OWNER);
    expect(status).toContain("Orchestrator: **running**");
    expect(status).toContain("Agents: 1 running");
    expect((await t.client.command("agents", OWNER))[0]).toContain("`w1` running on T1: on it");

    await t.client.command("pause", OWNER);
    expect(t.supervisor!.state).toBe("paused");
    await t.client.command("resume", OWNER);
    expect(t.supervisor!.state).toBe("running");

    await waitFor(() => !t.supervisor!.status().turnActive, "idle");
    await t.client.command("clear", OWNER);
    await waitFor(() => t.runner.sessions.length === 2, "clear");
    await waitFor(() => t.client.inChannel("alerts").some((m) => m.content.startsWith("Context reset (manual)")), "reset alert");
    await t.supervisor!.stop();
  });

  it("keeps one forum post per task with status tags, and archives it when done", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "T1", title: "Lexer" });
    await t.bot.sync();
    expect(t.client.posts).toHaveLength(1);
    const post = t.client.posts[0]!;
    expect(post).toMatchObject({ title: "T1: Lexer", tagIds: ["tag-ready", "tag-feature"], archived: false });

    t.ledger.updateTask("T1", { status: "running" });
    await t.bot.sync();
    expect(post.tagIds).toEqual(["tag-running", "tag-feature"]);
    t.ledger.updateTask("T1", { status: "blocked" });
    await t.bot.sync();
    expect(post.tagIds).toEqual(["tag-blocked", "tag-feature"]);
    t.ledger.updateTask("T1", { status: "done" });
    await t.bot.sync();
    expect(post).toMatchObject({ tagIds: ["tag-built", "tag-feature"], archived: true });
    expect(t.client.posts).toHaveLength(1);
    // Done is built until the work is on the default branch; then the tag says landed.
    recordLanding(t.ledger, "T1", { commit: "abc1234567" });
    await t.bot.sync();
    expect(post.tagIds).toEqual(["tag-landed", "tag-feature"]);
  });

  it("routes agent changes: activity for routine, #inbox for blocked or stalled, #alerts for failures and orphans", async () => {
    const t = await setup();
    t.ledger.registerAgent({ role: "worker", id: "w1" });
    t.ledger.updateAgent("w1", { status: "running" });
    t.ledger.updateAgent("w1", { status: "blocked", last_summary: "needs an API key" });
    t.ledger.updateAgent("w1", { status: "stalled" });
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "tests red" });
    t.ledger.logEvent("worktree.orphan", { path: "/r/wt-x", branch: "feat/x" }, "reconcile");
    t.ledger.logEvent("authority.edit_restored", { file: "/r/ROADMAP.md", rel: "ROADMAP.md", kind: "purpose", tool: "Edit", agent: "w1", restored: "before the edit", saved: "/r/.orchid/restored/x-ROADMAP.md" }, "hook");
    await t.bot.sync();
    const text = (c: string) => t.client.inChannel(c).map((m) => m.content).join("\n");
    expect(text("activity")).toContain("w1 (worker) registered");
    expect(text("activity")).toContain("w1 started");
    expect(text("inbox")).toContain("w1 is blocked: needs an API key");
    expect(text("inbox")).toContain("w1 is stalled");
    expect(text("alerts")).toContain("w1 failed: tests red");
    expect(text("alerts")).toContain("Orphan worktree: /r/wt-x (feat/x)");
    expect(text("alerts")).toContain("An agent's Edit (w1) changed the purpose in ROADMAP.md at /r/ROADMAP.md. Orchid put the file back as it was before the edit");
  });

  it("posts an escalation once, as its question card: no #alerts post, feed line or thread status line repeats it (#285 F6)", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser", lane: "fix", branch: "fix/parser" });
    t.ledger.addTask({ id: "T1", title: "Parse", status: "running", stream_id: "parser" });
    t.ledger.addTask({ id: "T2", title: "Lex", status: "running", stream_id: "parser" });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    await t.bot.sync();
    const before = t.client.sent.length;
    // w1 fails past the budget: T1 is blocked and its heal card asks what next.
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "tests red" });
    t.ledger.updateTask("T1", { status: "blocked" });
    t.ledger.askQuestion({ text: "T1 (Parse) has failed 3 times. It is paused. What next?", agent_id: "heal:T1", subject: "heal:T1", options: ["Re-plan the task", "Drop it"], recommend: "Re-plan the task", why: "Test reason." });
    // T2 is blocked with no question about it: its feed line still says so.
    t.ledger.updateTask("T2", { status: "blocked" });
    await t.bot.sync();
    const after = t.client.sent.slice(before).map((m) => m.content);
    expect(after.filter((c) => c.includes("Question #"))).toHaveLength(1);
    expect(t.client.inChannel("alerts").map((m) => m.content).join("\n")).not.toContain("w1 failed");
    expect(after.some((c) => c.includes("Blocked: **Parse**"))).toBe(false);
    expect(after.some((c) => c.includes("Blocked: **Lex**"))).toBe(true);
    // The stream's thread keeps its record of w1's failure, but adds no second notice that T1 is blocked.
    const thread = t.client.posts.find((p) => p.title === "Parser" || p.title === "parser")!.messages;
    expect(thread.some((m) => m.includes("w1 failed"))).toBe(true);
    expect(thread.some((m) => m.startsWith("T1:") && /blocked/.test(m))).toBe(false);
    expect(thread.some((m) => m.startsWith("T2:") && /blocked/.test(m))).toBe(true);
  });

  it("does not repost old events after a restart", async () => {
    const t = await setup();
    t.ledger.registerAgent({ role: "worker", id: "w1" });
    await t.bot.sync();
    const before = t.client.sent.length;
    const bot2 = new ControlBot(t.client, { ownerId: OWNER, project: t.project, pollMs: 0 });
    await bot2.start();
    expect(t.client.sent.length).toBe(before + 1); // just the hello
  });

  it("falls back to push notifications for urgent messages when Discord is down", async () => {
    const t = await setup();
    t.client.failSends = true;
    t.ledger.registerAgent({ role: "worker", id: "w1" });
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "boom" });
    t.ledger.askQuestion({ text: "Still there?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    await t.bot.sync();
    expect(t.notifier.pushed.map((p) => p.message)).toEqual(["w1 failed: boom", "Still there?"]);
  });

  it("posts a halt again after a restart when Discord failed to deliver it, and stores it once delivered (#127)", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const run = async (failSends: boolean) => {
      const client = new FakeChatClient(CHANNELS, ["tasks"]);
      client.failSends = failSends;
      const supervisor = testSupervisor({ project, config, runner: new FakeSessionRunner(), idleCheckMs: 50, claudeVersion: () => "1.0.0" });
      const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0 });
      await bot.start();
      await supervisor.start();
      await new Promise((r) => setTimeout(r, 20));
      await supervisor.stop();
      await bot.stop();
      return client.inChannel("alerts").filter((m) => m.content.startsWith("Not starting the orchestrator"));
    };
    expect(await run(true)).toHaveLength(0); // the send failed
    expect(await run(false)).toHaveLength(1); // so the restart posts it
    expect(await run(false)).toHaveLength(0); // delivered: told once
  });

  it("counts a halt the push fallback delivered as told, so restarts do not push it again (#127)", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const notifier = new MemoryNotifier();
    for (let i = 0; i < 2; i++) {
      const client = new FakeChatClient(CHANNELS, ["tasks"]);
      client.failSends = true;
      const supervisor = testSupervisor({ project, config, runner: new FakeSessionRunner(), idleCheckMs: 50, claudeVersion: () => "1.0.0" });
      const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, notifier, pollMs: 0 });
      await bot.start();
      await supervisor.start();
      await supervisor.stop();
      await bot.stop();
    }
    expect(notifier.pushed.filter((p) => p.message.startsWith("Not starting the orchestrator"))).toHaveLength(1);
  });

  it("waits for an alert post under way before it stops, so the ledger can close safely (#127)", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const supervisor = testSupervisor({ project, config, runner: new FakeSessionRunner(), idleCheckMs: 50, claudeVersion: () => "1.0.0" });
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0 });
    await bot.start();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const send = client.send.bind(client);
    client.send = async (...args) => {
      await gate;
      return send(...args);
    };
    await supervisor.start();
    await supervisor.stop();
    const stopping = bot.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false); // waits for the alert post
    release();
    await stopping;
    expect(project.ledger.getSetting("halt.alerted")).toMatch(/^Not starting the orchestrator/);
    project.close();
  });

  it("stops anyway when an alert post never finishes, after a short wait (#127)", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const supervisor = testSupervisor({ project, config, runner: new FakeSessionRunner(), idleCheckMs: 50, claudeVersion: () => "1.0.0" });
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0, alertStopWaitMs: 50 });
    await bot.start();
    client.send = () => new Promise(() => {}); // a send that never returns
    await supervisor.start();
    await supervisor.stop();
    const started = Date.now();
    await bot.stop();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(project.ledger.getSetting("halt.alerted")).toBeFalsy(); // not told: it goes again next start
    project.close();
  });

  it("posts as the stream, keeps one forum thread per stream, and puts handoffs and runs in it", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser", owned_paths: ["src/parser/**"] });
    t.ledger.addTask({ id: "T1", title: "Tokens", stream_id: "parser" });
    const w = t.ledger.registerAgent({ role: "worker", task_id: "T1", stream_id: "parser" });
    t.ledger.updateAgent(w.id, { status: "running" });
    t.ledger.updateTask("T1", { status: "running" });
    const run = t.ledger.startRun({ task_id: "T1", kind: "test", command: "npm test", cwd: t.repo });
    t.ledger.finishRun(run.id, 1, 1000);
    t.ledger.updateAgent(w.id, { status: "done", last_summary: "Tokens done" });
    t.ledger.updateStream("parser", { status: "merged" });
    await t.bot.sync();

    expect(t.client.posts.map((p) => p.title)).toEqual(["Parser"]); // no post per task
    const thread = t.client.posts[0]!;
    expect(thread.messages[0]).toContain("Owns: src/parser/**");
    expect(thread.messages.slice(1)).toEqual([
      "T1 added: Tokens",
      `implementer ${w.id} started T1.`,
      "T1: running",
      "T1: test run #1 failed (exit 1).",
      `implementer ${w.id} finished T1: Tokens done`,
      "Stream is now merged.",
    ]);
    expect(thread.archived).toBe(true);
    const activity = t.client.inChannel("activity").filter((m) => m.as);
    expect(activity.map((m) => [m.as, m.content])).toEqual([
      ["Parser · implementer", `${w.id} registered for T1.`],
      ["Parser · implementer", `${w.id} started T1.`],
      ["Parser · implementer", `${w.id} finished T1: Tokens done`],
    ]);
  });

  it("puts inbox items in #inbox with Promote, Merge and Drop", async () => {
    const t = await setup({ supervised: true });
    t.ledger.addTask({ id: "T1", title: "Handle empty config files" });
    t.ledger.addTask({ id: "T2", title: "Empty config files crash", status: "inbox", parent: "T1" });
    t.ledger.logEvent("inbox.duplicate", { task: "T2", like: "T1" });
    t.ledger.addTask({ id: "T3", title: "Rename a variable", status: "inbox" });
    await t.bot.sync();
    const cards = t.client.inChannel("inbox").filter((m) => m.content.startsWith("**Inbox"));
    expect(cards.map((c) => c.buttons!.map((b) => b.label))).toEqual([
      ["Promote", "Merge into T1", "Drop"],
      ["Promote", "Drop"],
    ]);
    expect(cards[0]!.content).toContain("(follow-up to T1)");
    expect(cards[0]!.content).toContain("Looks like **T1**");

    await t.client.press(cards[0]!.id, "t:T2:merge", OWNER);
    expect(t.ledger.getTask("T2")!.status).toBe("dropped");
    expect(cards[0]!.content).toMatch(/↪️ Merged into T1$/);
    await t.client.press(cards[1]!.id, "t:T3:promote", "stranger");
    expect(t.ledger.getTask("T3")!.status).toBe("inbox");
    await t.client.press(cards[1]!.id, "t:T3:promote", OWNER);
    expect(t.ledger.getTask("T3")!.status).toBe("planned");
    const told = (words: string) => t.runner.current!.received.filter((m) => m.includes(words)).length;
    await waitFor(() => told("The owner merged task T2") === 1 && told("The owner promoted task T3") === 1, "the orchestrator to hear both");
    expect(cards[1]!.content).toMatch(/✅ Promoted$/);
    // Only the stranger got a reply; the owner's presses are confirmed by the cards' badges.
    expect(t.client.replies.map((r) => r.text)).toEqual(["Orchid only takes answers from its owner."]);
    await t.supervisor!.stop();
  });

  it("records an inbox click like a question answer: the owner's event, tied to the Discord interaction (#285 F7)", async () => {
    const t = await setup();
    watching(t.ledger.file, true);
    try {
      t.ledger.addTask({ id: "T3", title: "Rename a variable", status: "inbox" });
      t.ledger.addTask({ id: "T4", title: "Fix a typo", status: "inbox" });
      await t.bot.sync();
      const cards = t.client.inChannel("inbox").filter((m) => m.content.startsWith("**Inbox"));
      await t.client.press(cards[0]!.id, "t:T3:promote", OWNER);
      await t.client.press(cards[1]!.id, "t:T4:drop", OWNER);
      expect(t.ledger.listEvents({ kind: "task.promoted" })[0]).toMatchObject({ actor: DISCORD_OWNER_LABEL, payload: { task: "T3", via: "discord" } });
      expect(t.ledger.listEvents({ kind: "task.dropped" })[0]).toMatchObject({ actor: DISCORD_OWNER_LABEL });
      const applied = t.ledger.listEvents({ kind: "authority.owner_applied" }).map((e) => e.payload);
      expect(applied).toEqual(expect.arrayContaining([expect.objectContaining({ what: "inbox:T3:promote", via: "button" }), expect.objectContaining({ what: "inbox:T4:drop", via: "button" })]));
    } finally {
      watching(t.ledger.file, false);
    }
  });

  it("records one event per Discord post and per push (#285 F7)", async () => {
    const t = await setup();
    const posted = () => t.ledger.listEvents({ kind: "discord.posted", limit: 10_000 }).length;
    const before = posted();
    const sentBefore = t.client.sent.length;
    t.ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    expect(t.client.sent.length).toBeGreaterThan(sentBefore);
    expect(posted() - before).toBe(t.client.sent.length - sentBefore);
    expect(t.ledger.listEvents({ kind: "discord.posted", limit: 10_000 }).at(-1)!.payload).toMatchObject({ via: expect.any(String) });
    // Discord is down: urgent posts go out as pushes, one event each.
    t.client.failSends = true;
    t.ledger.registerAgent({ role: "worker", id: "w1" });
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "boom" });
    await t.bot.sync();
    expect(t.notifier.pushed.length).toBeGreaterThan(0);
    expect(t.ledger.listEvents({ kind: "push.sent" })).toHaveLength(t.notifier.pushed.length);
  });

  it("links a stream's PR and issues in its forum thread when GitHub sync finds them", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    await t.bot.sync();
    t.ledger.logEvent("stream.links", { stream: "parser", pr: { number: 40, url: "https://github.com/me/app/pull/40" }, issues: [{ task: "T1", number: 3, url: "https://github.com/me/app/issues/3" }] }, "github");
    await t.bot.sync();
    expect(t.client.posts[0]!.messages.at(-1)).toBe("On GitHub: PR [#40](<https://github.com/me/app/pull/40>) · issues [#3](<https://github.com/me/app/issues/3>) (T1).");
  });

  it("shows a working stream's model as a badge on the board, and notes a change of model once in its thread (#256)", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    t.ledger.addTask({ id: "T1", title: "Lex it", status: "running", stream_id: "parser" });
    await t.bot.sync();
    const board = () => t.client.inChannel("orchestrator").filter((m) => m.content.startsWith("**Orchid board**")).at(-1)!.content;
    expect(board()).toContain("- **Parser**: working on");
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    recordSelection(t.ledger, { session: "s1", role: "implementer", agent: "w1", task: "T1", stream: "parser" }, { model: "sonnet", tier: "standard", reason: "role default (implementer: standard)", why: "the implementer default" });
    recordRunning(t.ledger, "s1", "claude-sonnet-5", "the implementer default");
    await t.bot.sync();
    expect(board()).toContain("- **Parser** `Sonnet 5`: working on");
    const before = t.client.posts[0]!.messages.length;
    recordDecline(t.ledger, "s1", { from: "claude-sonnet-5", to: "claude-sonnet-4-8", category: "cyber" }, { tier: "standard" });
    recordRunning(t.ledger, "s1", "claude-sonnet-4-8", "the implementer default");
    await t.bot.sync();
    await t.bot.sync();
    const added = t.client.posts[0]!.messages.slice(before);
    expect(added).toEqual(["Now on Sonnet 4.8, was Sonnet 5: Sonnet 5 declined this work as security-sensitive."]);
  });

  it("a board too long for one Discord message ends with how much it leaves out; one that fits is whole (#710)", async () => {
    const t = await setup();
    const board = () => t.client.inChannel("orchestrator").filter((m) => m.content.startsWith("**Orchid board**")).at(-1)!.content;
    t.ledger.addStream({ id: "s0", display_name: "Checkout page 0" });
    await t.bot.sync();
    expect(board()).toMatch(/Checkout page 0\*\*: idle[^]*\n-# Updated <t:\d+:R>$/);
    expect(board()).not.toContain("more line");
    for (let n = 1; n < 60; n++) t.ledger.addStream({ id: `s${n}`, display_name: `Checkout page ${n}, with its forms` });
    await t.bot.sync();
    expect(board().length).toBeLessThanOrEqual(2000);
    const shown = board().match(/^- \*\*Checkout/gm)!.length;
    expect(board()).toMatch(/\n…and \d+ more lines: \/orchid streams lists every stream\.\n-# Updated <t:\d+:R>$/);
    expect(shown).toBeGreaterThan(20);
  });

  it("says how long a top-tier decline that went on with another model holds (#256 review)", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    t.ledger.addTask({ id: "T1", title: "Lex it", status: "running", stream_id: "parser" });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    await t.bot.sync();
    recordSelection(t.ledger, { session: "s1", role: "implementer", agent: "w1", task: "T1", stream: "parser" }, { model: "fable", fallbackModel: "opus", tier: "top", reason: "owner override (implementer: top)", why: "your implementer setting" });
    recordRunning(t.ledger, "s1", "fable", "your implementer setting");
    await t.bot.sync();
    const before = t.client.posts[0]!.messages.length;
    recordDecline(t.ledger, "s1", { from: "fable", to: "claude-opus-4-8", category: "cyber" }, { tier: "top", next: "opus" });
    await t.bot.sync();
    expect(t.client.posts[0]!.messages.slice(before)).toEqual(["Now on Opus 4.8, was Fable: Fable declined this work as security-sensitive. T1 runs on Opus for the next 7 days."]);
  });

  it("says once in the thread when a top-tier decline ended the turn (#256)", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    t.ledger.addTask({ id: "T1", title: "Lex it", status: "running", stream_id: "parser" });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    await t.bot.sync();
    recordSelection(t.ledger, { session: "s1", role: "implementer", agent: "w1", task: "T1", stream: "parser" }, { model: "fable", fallbackModel: "opus", tier: "top", reason: "owner override (implementer: top)", why: "your implementer setting" });
    recordDecline(t.ledger, "s1", { from: "fable", category: "cyber" }, { tier: "top", next: "opus" });
    await t.bot.sync();
    expect(t.client.posts[0]!.messages.at(-1)).toBe("Fable declined this work as security-sensitive, so its turn ended. T1 runs on Opus for the next 7 days.");
  });

  it("posts in a stream's thread under the stream's name, and falls back to the bot without webhooks", async () => {
    const t = await setup();
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    t.ledger.addTask({ id: "T1", title: "Tokens", stream_id: "parser" });
    await t.bot.sync();
    const thread = t.client.posts[0]!;
    expect(thread.authors).toEqual(["Parser", "Parser"]);
    expect(thread.messages[0]).toBe("Why this, why now: nothing recorded.\nStream Parser (feature lane)");
    t.client.failWebhooks = true;
    t.ledger.updateTask("T1", { status: "running" });
    await t.bot.sync();
    expect(thread.authors.at(-1)).toBeUndefined();
    expect(thread.messages.at(-1)).toBe("T1: running");
  });

  it("archives a task's own post once the task joins a stream, pointing at the stream's thread", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "D2", title: "Dates", status: "ready" });
    await t.bot.sync();
    const own = t.client.posts.find((p) => p.title === "D2: Dates")!;
    t.ledger.addStream({ id: "dates", display_name: "Dates" });
    t.ledger.updateTask("D2", { stream_id: "dates", status: "running" });
    await t.bot.sync();
    expect(own).toMatchObject({ archived: true, tagIds: [] });
    expect(own.messages.at(-1)).toBe("Moved to the Dates stream; its thread has the updates.");
  });

  it("answers /next, /streams and /priority", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "T1", title: "Tokens" });
    expect(await t.client.command("next", OWNER)).toEqual(["Open a feature stream for T1: Tokens."]);
    t.ledger.addStream({ id: "parser", display_name: "Parser" });
    expect((await t.client.command("streams", OWNER))[0]).toContain("Stream slots: 1 of 4.\n**Parser** open, feature: 0 built of 0");
    expect(await t.client.command("priority", OWNER, { task: "T1", value: 5 })).toEqual(["T1: priority 5."]);
  });

    it("works without a forum channel and says so", async () => {
    const t = await setup({ forum: false });
    expect(t.client.inChannel("alerts").map((m) => m.content).join("\n")).toMatch(/No forum channel named tasks/);
    t.ledger.addTask({ id: "T1", title: "x" });
    await t.bot.sync();
    expect(t.client.posts).toHaveLength(0);
  });
});

describe("NtfyNotifier", () => {
  it("posts the message with a title and high priority", async () => {
    const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
    const n = new NtfyNotifier("https://ntfy.example/topic", async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    });
    await n.push("Orchid: #alerts", "worker failed");
    expect(calls[0]).toMatchObject({ url: "https://ntfy.example/topic", init: { body: "worker failed", headers: { Title: "Orchid: #alerts", Priority: "4" } } });
    const failing = new NtfyNotifier("u", async () => ({ ok: false, status: 500 }));
    await expect(failing.push("t", "m")).rejects.toThrow(/500/);
  });
});

describe("splitMessage", () => {
  it("splits on line breaks under the limit", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} `.repeat(10)).join("\n");
    const chunks = splitMessage(text, 500);
    expect(chunks.every((c) => c.length <= 500)).toBe(true);
    expect(chunks.join("\n")).toBe(text);
  });
});

describe("orchid discord setup", () => {
  it("creates the channels the server lacks and says which it could not", async () => {
    const { runCli } = await import("../../src/cli/app.js");
    const repo = tempRepo();
    const client = new FakeChatClient({ inbox: "c-inbox" });
    client.noCommunity = true;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["discord", "setup"], { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), chat: client });
    expect(out).toContain("Already there: #inbox");
    expect(out).toContain("Created: Orchid (category), #orchestrator, #alerts, #activity");
    expect(out).toContain("Moved into Orchid: #inbox");
    expect(err.join("\n")).toContain("Could not set up tasks (forum): Forum channels need Community mode");
    expect(code).toBe(1);

    client.noCommunity = false;
    out.length = 0;
    expect(await runCli(["discord", "setup"], { cwd: repo, env: {}, out: (t) => out.push(t), err: () => {}, chat: client })).toBe(0);
    expect(out).toContain("Created: tasks (forum)");
  });
});
