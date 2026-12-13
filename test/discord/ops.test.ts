import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { STREAM_STATUSES, TASK_STATUSES } from "../../src/ledger/schema.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";

import { tempRepo, testProject } from "../helpers.js";
import { approvedProposals } from "../../src/release/propose.js";
import { ownerHold } from "../../src/streams/land.js";
import { OwnerQueue } from "../../src/discord/owner-queue.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };
const url = (channel: string, message: string) => `https://discord.com/channels/g-fake/${channel}/${message}`;

async function waitFor(cond: () => boolean, what = "condition", ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Options {
  supervised?: boolean;
  config?: Record<string, unknown>;
  /** How often the supervisor passes on what the owner decided; default: never within a test. */
  idleCheckMs?: number;
  runOwnerCommand?: (argv: string[]) => Promise<{ code: number; output: string }>;
}

async function setup(o: Options = {}) {
  const repo = tempRepo();
  if (o.config) writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(o.config));
  const project = testProject(repo);
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  let release: (() => void) | undefined;
  const gates: Promise<void>[] = [];
  const hold = () => {
    gates.push(new Promise<void>((r) => (release = r)));
  };
  const runner = new FakeSessionRunner(async (m, s) => {
    const last = m.split("\n").at(-1)!;
    if (m.includes("orchid checkpoint")) project.ledger.addCheckpoint({ note: "cp" });
    if (last.includes("hold") && gates.length) await gates.shift();
    if (last.includes("ask me")) project.ledger.askQuestion({ text: "Which colour for the board?", options: ["Red", "Blue"], recommend: "Red", why: "Test reason." });
    if (last.startsWith("fix:")) s.emit({ type: "text", text: `[edit-last] corrected: ${last.slice(4).trim()}` });
    else s.emit({ type: "text", text: `heard: ${last.slice(0, 60)}` });
  });
  const supervisor = o.supervised ? testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, idleCheckMs: o.idleCheckMs ?? 10_000 }) : undefined;
  const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0, typingMs: 5, runOwnerCommand: o.runOwnerCommand });
  await bot.start();
  if (supervisor) {
    await supervisor.start();
    await waitFor(() => !supervisor.status().turnActive, "first turn");
  }
  return { repo, project, client, runner, supervisor, bot, ledger: project.ledger, hold, release: () => release?.() };
}

/** How often the orchestrator was told something with `words`. */
const told = (t: Awaited<ReturnType<typeof setup>>, words: string) => t.runner.current!.received.filter((m) => m.includes(words)).length;

const reactionsOn = (t: Awaited<ReturnType<typeof setup>>, id: string) => t.client.reactionsOn.get(id) ?? [];

describe("acknowledging the owner", () => {
  it("reacts 👀 at once, shows typing, answers as a reply, then swaps to ✅", async () => {
    const t = await setup({ supervised: true });
    const id = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "what are you on?" });
    expect(reactionsOn(t, id)).toContain("👀");
    await waitFor(() => reactionsOn(t, id).includes("✅"), "✅");
    expect(reactionsOn(t, id)).toEqual(["✅"]);
    const answer = t.client.inChannel("orchestrator").find((m) => m.content.startsWith("heard: what are you on?"))!;
    expect(answer.replyTo).toBe(id);
    expect(t.client.typing).toContain("c-orch");
    await t.supervisor!.stop();
  });

  it("says in one line when a message waits behind a turn", async () => {
    const t = await setup({ supervised: true });
    t.hold();
    const first = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "hold on, think about it" });
    const second = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "and this too" });
    const queued = t.client.inChannel("orchestrator").filter((m) => m.content.startsWith("Queued:"));
    expect(queued.map((m) => [m.content, m.replyTo])).toEqual([["Queued: the orchestrator is mid-turn; it reads this next.", second]]);
    t.release();
    await waitFor(() => reactionsOn(t, second).includes("✅"), "second answered");
    expect(reactionsOn(t, first)).toEqual(["✅"]);
    await t.supervisor!.stop();
  });

  it("links the questions a turn asked, and each card links back to the answer", async () => {
    const t = await setup({ supervised: true });
    const id = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "ask me about the board" });
    await waitFor(() => reactionsOn(t, id).includes("✅"), "✅");
    const q = t.ledger.listQuestions()[0]!;
    const answer = t.client.inChannel("orchestrator").find((m) => m.replyTo === id)!;
    expect(answer.content).toContain(`Waiting on you: [#${q.id}](<${url("c-inbox", q.discord_message_id!)}>)`);
    const card = t.client.sent.find((m) => m.id === q.discord_message_id)!;
    expect(card.content).toContain(`[raised here](<${url("c-orch", answer.id)}>)`);
    await t.supervisor!.stop();
  });

  it("corrects its last answer in place with [edit-last]", async () => {
    const t = await setup({ supervised: true });
    const a = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "status?" });
    await waitFor(() => reactionsOn(t, a).includes("✅"), "first");
    const answer = t.client.inChannel("orchestrator").find((m) => m.replyTo === a)!;
    const b = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "fix: two streams, not three" });
    await waitFor(() => reactionsOn(t, b).includes("✅"), "second");
    expect(answer.content).toBe("corrected: two streams, not three");
    expect(t.client.inChannel("orchestrator").filter((m) => m.replyTo === b)).toEqual([]);
    await t.supervisor!.stop();
  });
});

describe("owner edits", () => {
  it("replaces a queued message's text before the orchestrator reads it", async () => {
    const t = await setup({ supervised: true });
    t.hold();
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "hold this turn" });
    const id = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "use red" });
    await t.client.editIncoming({ id, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "use blue" });
    await t.client.editIncoming({ id, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "use blue" }); // a preview arriving
    t.release();
    await waitFor(() => reactionsOn(t, id).includes("✅"), "answered");
    const received = t.runner.current!.received.join("\n");
    expect(received).toContain("use blue");
    expect(received).not.toContain("use red");
    await t.supervisor!.stop();
  });

  it("follows an edit after a restart, from what the ledger kept", async () => {
    const t = await setup({ supervised: true });
    const id = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "plan the parser" });
    await waitFor(() => reactionsOn(t, id).includes("✅"), "answered");
    await t.bot.stop();
    // A new process: a fresh bot and client over the same ledger.
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER, project: t.project, supervisor: t.supervisor, pollMs: 0, typingMs: 5 });
    await bot.start();
    await client.editIncoming({ id, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "plan the lexer" });
    await waitFor(() => (client.reactionsOn.get(id) ?? []).includes("✅"), "revised");
    expect(t.runner.current!.received.at(-1)).toContain("The owner edited their last message (you already answered it): plan the lexer");
    await t.supervisor!.stop();
  });

  it("keeps queued messages across a restart, delivered once, still editable", async () => {
    const t = await setup({ supervised: true });
    t.hold();
    const a = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "hold this turn" });
    const b = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "use red" });
    await t.supervisor!.stop();
    await t.bot.stop();
    // A new process: a fresh supervisor, bot and client over the same ledger.
    const restart = async () => {
      const client = new FakeChatClient(CHANNELS, ["tasks"]);
      const supervisor = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner: t.runner, checkpointTimeoutMs: 500, idleCheckMs: 10_000 });
      const bot = new ControlBot(client, { ownerId: OWNER, project: t.project, supervisor, pollMs: 0, typingMs: 5 });
      await bot.start();
      return { client, supervisor, bot };
    };
    const r = await restart();
    expect(r.client.inChannel("orchestrator").filter((m) => m.content.startsWith("Picked up after a restart"))).toHaveLength(1);
    expect(r.client.inChannel("orchestrator").filter((m) => m.content.startsWith("Queued:"))).toEqual([]);
    await r.client.editIncoming({ id: b, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "use blue" });
    await r.supervisor.start();
    await waitFor(() => (r.client.reactionsOn.get(b) ?? []).includes("✅"), "b answered");
    await waitFor(() => (r.client.reactionsOn.get(a) ?? []).includes("✅"), "a answered");
    const received = t.runner.current!.received;
    expect(received.filter((m) => m.includes("hold this turn"))).toHaveLength(1);
    expect(received.filter((m) => m.includes("use blue"))).toHaveLength(1);
    expect(received.join("\n")).not.toContain("use red");
    await r.supervisor.stop();
    await r.bot.stop();
    // Nothing waits now: the next start says nothing about it.
    const again = await restart();
    expect(again.client.inChannel("orchestrator").filter((m) => m.content.startsWith("Picked up after a restart"))).toEqual([]);
    await again.bot.stop();
  });

  it("keeps the saved queue while the restart notice is posted, so a stop then loses nothing", async () => {
    const t = await setup({ supervised: true });
    t.hold();
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "hold this turn" });
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "use red" });
    await t.supervisor!.stop();
    await t.bot.stop();
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    let open!: () => void;
    client.sendGate = { match: /^Picked up after a restart/, until: new Promise<void>((r) => (open = r)) };
    const supervisor = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner: t.runner, checkpointTimeoutMs: 500, idleCheckMs: 10_000 });
    const bot = new ControlBot(client, { ownerId: OWNER, project: t.project, supervisor, pollMs: 0, typingMs: 5 });
    const started = bot.start();
    await waitFor(() => client.sent.length > 0 && !!t.ledger.getSetting("discord.waitingMessage"), "start under way");
    await new Promise((r) => setTimeout(r, 50));
    // The notice is still on its way: both messages are still saved.
    expect(new OwnerQueue(t.ledger).list().map((m) => m.original)).toEqual(["hold this turn", "use red"]);
    open();
    await started;
    expect(new OwnerQueue(t.ledger).list().map((m) => m.original)).toEqual(["hold this turn", "use red"]);
    await bot.stop();
  });

  it("has the newest answered message's reply revised in place", async () => {
    const t = await setup({ supervised: true });
    const id = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "plan the parser" });
    await waitFor(() => reactionsOn(t, id).includes("✅"), "answered");
    const answer = t.client.inChannel("orchestrator").find((m) => m.replyTo === id)!;
    await t.client.editIncoming({ id, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "plan the lexer" });
    expect(reactionsOn(t, id)).toEqual(["👀"]);
    await waitFor(() => reactionsOn(t, id).includes("✅"), "revised");
    expect(t.runner.current!.received.at(-1)).toContain("The owner edited their last message (you already answered it): plan the lexer");
    expect(answer.content).toMatch(/^Updated for your edit:\nheard: /);
    expect(t.client.inChannel("orchestrator").filter((m) => m.replyTo === id)).toHaveLength(1);
    await t.supervisor!.stop();
  });

  it("relays an edit of an older message as a correction with a new answer", async () => {
    const t = await setup({ supervised: true });
    const old = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "first thing" });
    await waitFor(() => reactionsOn(t, old).includes("✅"), "first");
    const next = await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "second thing" });
    await waitFor(() => reactionsOn(t, next).includes("✅"), "second");
    const firstAnswer = t.client.inChannel("orchestrator").find((m) => m.replyTo === old)!;
    const before = firstAnswer.content;
    await t.client.editIncoming({ id: old, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "first thing, but smaller" });
    await waitFor(() => t.client.inChannel("orchestrator").filter((m) => m.replyTo === old).length === 2, "new answer");
    expect(t.runner.current!.received.at(-1)).toContain("The owner corrected an earlier message: first thing, but smaller");
    expect(firstAnswer.content).toBe(before);
    await t.supervisor!.stop();
  });
});

describe("Waiting on you", () => {
  it("keeps one pinned message, edited in place, with the action, what it unblocks and a jump link", async () => {
    const t = await setup();
    const waiting = () => t.client.inChannel("inbox").filter((m) => m.content.startsWith("**Waiting on you**"));
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.content).toBe("**Waiting on you** · 0\nNothing needs you right now. Orchid keeps working.");
    expect(t.client.pinned).toContain(waiting()[0]!.id);
    // No orchestrator runs here: the owner's state is Idle, which the presence words "Nothing to do" (src/owner/snapshot.ts, #539).
    expect(t.client.statuses.at(-1)).toBe("Nothing to do");
    t.ledger.addTask({ id: "T7", title: "Add sum.js" });
    const q = t.ledger.askQuestion({ text: "Approve the plan for T7?", agent_id: "plan:T7", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const card = t.ledger.getQuestion(q.id)!.discord_message_id!;
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.content).toContain(`1. Approve or reject: Approve the plan for T7? ([#${q.id}](<${url("c-inbox", card)}>), <t:`);
    expect(waiting()[0]!.content).toContain("Unblocks **Add sum.js** (T7).");
    expect(t.client.statuses.at(-1)).toBe("1 waiting on you");
    // A reminder edits the message and pings once, not an alert, and not twice.
    t.ledger.logEvent("question.reminded", { id: q.id, minutes: 30 });
    await t.bot.sync();
    t.ledger.logEvent("question.reminded", { id: q.id, minutes: 30 });
    await t.bot.sync();
    expect(waiting()[0]!.content).toContain("1. ⏰ Approve or reject");
    const pings = t.client.inChannel("inbox").filter((m) => m.content.startsWith(`<@${OWNER}>`));
    expect(pings).toHaveLength(1);
    expect(t.client.inChannel("alerts")).toEqual([]);
    await t.client.press(card, `q:${q.id}:approve`, OWNER);
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.content).toContain("Nothing needs you right now.");
    expect(t.client.statuses.at(-1)).toBe("Nothing to do");
  });
});

describe("one card per decision", () => {
  it("edits the existing card when a question is restated", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "Merge parser now?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const before = t.client.inChannel("inbox").length;
    t.ledger.askQuestion({ text: `Question #${q.id}: merge the parser now that CI is green?`, recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    expect(t.client.inChannel("inbox")).toHaveLength(before);
    expect(t.client.sent.find((m) => m.id === t.ledger.getQuestion(q.id)!.discord_message_id)!.content).toContain("merge the parser now that CI is green?");
  });
});

describe("owner actions", () => {
  it("runs the command as the owner from a button, and keeps the card open when it fails", async () => {
    const runs: string[][] = [];
    let code = 1;
    const t = await setup({ supervised: true, idleCheckMs: 10, runOwnerCommand: async (argv) => (runs.push(argv), { code, output: code ? "Refused: no stream slot" : "web: open" }) });
    const q = t.ledger.askQuestion({ text: "Web is over the cap; opening it lets T7 start.", kind: "action", run: "stream open web --force", recommend: "run", why: "Test reason." });
    await t.bot.sync();
    const card = t.client.sent.find((m) => m.id === t.ledger.getQuestion(q.id)!.discord_message_id)!;
    expect(card.buttons!.map((b) => b.label)).toEqual(["⭐ Open web over the cap", "Decline", "Answer later", "Note"]);
    expect(card.content).not.toMatch(/run `orchid|in a terminal/i);
    await t.client.press(card.id, `q:${q.id}:run`, "stranger");
    expect(runs).toEqual([]);
    await t.client.press(card.id, `q:${q.id}:run`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    expect(card.content).toContain("⚠️ Last try failed: Refused: no stream slot");
    expect(t.client.replies.at(-1)!.text).toMatch(/^It did not run: Refused: no stream slot\./);
    await waitFor(() => told(t, "it failed: Refused: no stream slot") === 1, "the orchestrator to hear why it failed");
    code = 0;
    await t.client.press(card.id, `q:${q.id}:run`, OWNER);
    expect(runs).toEqual([["stream", "open", "web", "--force"], ["stream", "open", "web", "--force"]]);
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Done: web: open" });
    expect(card.content).toMatch(/✅ Done: web: open$/);
    expect(card.content).not.toContain("Last try failed");
    await waitFor(() => told(t, "Done: web: open") === 1, "the orchestrator to hear the result");
    await new Promise((r) => setTimeout(r, 60));
    expect(told(t, "Done: web: open")).toBe(1);
    expect(told(t, "it failed")).toBe(1);
    await t.supervisor!.stop();
  });
});

describe("owner actions run once", () => {
  it("refuses a second press while the command runs, and never runs a done action again: a change goes the undo way", async () => {
    const runs: string[][] = [];
    let finish: (() => void) | undefined;
    const t = await setup({
      supervised: true,
      idleCheckMs: 10,
      runOwnerCommand: async (argv) => {
        runs.push(argv);
        await new Promise<void>((r) => (finish = r));
        return { code: 0, output: "web: open" };
      },
    });
    const q = t.ledger.askQuestion({ text: "Web is over the cap; opening it lets T7 start.", kind: "action", run: "stream open web --force", recommend: "run", why: "Test reason." });
    await t.bot.sync();
    const card = t.ledger.getQuestion(q.id)!.discord_message_id!;
    const first = t.client.press(card, `q:${q.id}:run`, OWNER);
    await waitFor(() => runs.length === 1, "first run");
    await t.client.press(card, `q:${q.id}:run`, OWNER);
    expect(t.client.replies.at(-1)!.text).toMatch(/already running/);
    finish!();
    await first;
    expect(runs).toHaveLength(1);
    expect(t.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Done: web: open" });
    await waitFor(() => told(t, "Done: web: open") === 1, "the orchestrator to hear the result");
    // Change answer inside the window: the run button does not run it again.
    await t.client.press(card, `q:${q.id}:change`, OWNER);
    await t.client.press(card, `q:${q.id}:run`, OWNER);
    expect(runs).toHaveLength(1);
    expect(t.client.replies.at(-1)!.text).toMatch(/already ran/);
    // Declining instead is a changed answer, which the orchestrator undoes.
    await t.client.press(card, `q:${q.id}:decline`, OWNER);
    await waitFor(() => told(t, "changed their answer") === 1, "undo request");
    await new Promise((r) => setTimeout(r, 60));
    expect(told(t, "answered question #"), "the result told once").toBe(1);
    await t.supervisor!.stop();
  });
});

describe("changing an answer and adding a note", () => {
  it("offers Change answer inside the window and removes it after", async () => {
    const t = await setup();
    const q = t.ledger.askQuestion({ text: "Which DB?", options: ["sqlite", "postgres"], recommend: "sqlite", why: "Test reason." });
    await t.bot.sync();
    const card = t.client.sent.find((m) => m.id === t.ledger.getQuestion(q.id)!.discord_message_id)!;
    await t.client.press(card.id, `q:${q.id}:o0`, OWNER);
    expect(card.buttons!.map((b) => b.label)).toEqual(["Change answer", "Note"]);
    await t.client.press(card.id, `q:${q.id}:change`, OWNER);
    expect(card.buttons!.map((b) => b.label)).toEqual(["⭐ sqlite", "postgres", "Answer later", "Note"]);
    await t.client.press(card.id, `q:${q.id}:o1`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.answer).toBe("postgres");
    expect(card.content).toMatch(/✅ postgres$/);
    // Six minutes later: no Change answer; Note stays until ten.
    t.ledger.db.prepare("UPDATE questions SET answered_at = ? WHERE id = ?").run(new Date(Date.now() - 6 * 60_000).toISOString(), q.id);
    await t.bot.sync();
    expect(card.buttons!.map((b) => b.label)).toEqual(["Note"]);
    await t.client.press(card.id, `q:${q.id}:change`, OWNER);
    expect(t.client.replies.at(-1)!.text).toMatch(/answered too long ago to change.*#orchestrator/);
    expect(t.ledger.getQuestion(q.id)!.answer).toBe("postgres");
    t.ledger.db.prepare("UPDATE questions SET answered_at = ? WHERE id = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), q.id);
    await t.bot.sync();
    expect(card.buttons).toEqual([]);
  });

  it("sends a change after the answer was acted on to the orchestrator to undo the git way", async () => {
    const t = await setup({ supervised: true, idleCheckMs: 10 });
    const q = t.ledger.askQuestion({ text: "Merge parser?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const card = t.ledger.getQuestion(q.id)!.discord_message_id!;
    await t.client.press(card, `q:${q.id}:approve`, OWNER);
    await waitFor(() => told(t, `answered question #${q.id}`) === 1, "the answer relayed");
    await t.client.press(card, `q:${q.id}:change`, OWNER);
    await t.client.press(card, `q:${q.id}:reject`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.answer).toBe("Rejected");
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("changed their answer")), "relay");
    expect(t.runner.current!.received.find((m) => m.includes("changed their answer"))).toMatch(/from "Approved" to "Rejected".*revert PR/s);
    const msg = t.client.sent.find((m) => m.id === card)!;
    expect(msg.content).toContain("↪️ Changed from **Approved** after it was acted on");
    await waitFor(() => t.client.inChannel("inbox").some((m) => m.replyTo === card), "answer under the card");
    await t.supervisor!.stop();
  });

  it("marks an answer acted on when the release loop uses it, so a change becomes an undo request", async () => {
    const t = await setup({ supervised: true });
    const q = t.ledger.askQuestion({ agent_id: "release:M1", kind: "confirm", text: "Milestone M1 is complete. Release v1.2.0?", recommend: "approve", why: "Test reason." });
    t.ledger.setSetting("release.proposals", JSON.stringify([{ milestone: "M1", status: "asked", question: q.id, version: "1.2.0", at: new Date().toISOString() }]));
    await t.bot.sync();
    const card = t.ledger.getQuestion(q.id)!.discord_message_id!;
    await t.client.press(card, `q:${q.id}:approve`, OWNER);
    expect(t.ledger.getQuestion(q.id)!.acted_at).toBeNull();
    expect(approvedProposals(t.ledger).map((p) => p.milestone)).toEqual(["M1"]);
    expect(t.ledger.getQuestion(q.id)!.acted_at).not.toBeNull();
    await t.client.press(card, `q:${q.id}:change`, OWNER);
    await t.client.press(card, `q:${q.id}:reject`, OWNER);
    expect(t.ledger.listEvents({ kind: "question.answer_changed" }).at(-1)!.payload).toMatchObject({ from: "Approved", to: "Rejected", outcome: "relay" });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("changed their answer")), "undo request");
    expect(t.runner.current!.received.find((m) => m.includes("changed their answer"))).toMatch(/a published release is marked superseded/);
    await t.supervisor!.stop();
  });

  it("marks the owner's yes acted on when auto-land merges high-risk work, so a change becomes an undo request", async () => {
    const t = await setup({ supervised: true });
    t.ledger.addTask({ id: "T1", title: "Rewrite the parser", risk: "high" });
    const risky = [t.ledger.getTask("T1")!];
    const pr = { number: 7, url: "https://github.com/me/app/pull/7", headSha: "abc123", base: "main" };
    const asked = ownerHold(t.ledger, DEFAULT_CONFIG, "web", pr, risky);
    expect(asked.hold).toMatch(/waits for the owner's yes/);
    await t.bot.sync();
    const card = t.ledger.getQuestion(asked.question!)!.discord_message_id!;
    await t.client.press(card, `q:${asked.question}:approve`, OWNER);
    expect(t.ledger.getQuestion(asked.question!)!.acted_at).toBeNull();
    expect(ownerHold(t.ledger, DEFAULT_CONFIG, "web", pr, risky)).toEqual({});
    expect(t.ledger.getQuestion(asked.question!)!.acted_at).not.toBeNull();
    await t.client.press(card, `q:${asked.question}:change`, OWNER);
    await t.client.press(card, `q:${asked.question}:reject`, OWNER);
    expect(t.ledger.listEvents({ kind: "question.answer_changed" }).at(-1)!.payload).toMatchObject({ from: "Approved", to: "Rejected", outcome: "relay" });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("changed their answer")), "undo request");
    expect(t.runner.current!.received.find((m) => m.includes("changed their answer"))).toMatch(/a merged PR gets a revert PR/);
    await t.supervisor!.stop();
  });

  it("attaches notes from the form and from the card's thread while the window is open, and relays later ones as new messages", async () => {
    const t = await setup({ supervised: true });
    const q = t.ledger.askQuestion({ text: "Ship the parser?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    const card = t.ledger.getQuestion(q.id)!.discord_message_id!;
    await t.client.press(card, `q:${q.id}:note`, OWNER);
    expect(t.client.forms.at(-1)).toMatchObject({ id: `q:${q.id}:note` });
    await t.client.submitForm(`q:${q.id}:note`, "Only after the docs land.", OWNER);
    const inThread = await t.client.deliver({ authorId: OWNER, channelId: card, content: "And tag it beta." });
    expect(t.ledger.getQuestion(q.id)!.notes).toEqual(["Only after the docs land.", "And tag it beta."]);
    expect(reactionsOn(t, inThread)).toEqual(["✅"]);
    expect(t.client.sent.find((m) => m.id === card)!.content).toContain("📝 And tag it beta.");
    await t.client.press(card, `q:${q.id}:approve`, OWNER);
    t.ledger.db.prepare("UPDATE questions SET answered_at = ? WHERE id = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), q.id);
    const late = await t.client.deliver({ authorId: OWNER, channelId: card, content: "Also ping me when it ships." });
    expect(t.ledger.getQuestion(q.id)!.notes).toHaveLength(2);
    await waitFor(() => reactionsOn(t, late).includes("✅"), "relayed");
    expect(t.runner.current!.received.join("\n")).toContain("Also ping me when it ships.");
    await t.supervisor!.stop();
  });
});

describe("Discord errors", () => {
  it("forgets the Waiting on you message only when Discord says it is gone (10008)", async () => {
    const t = await setup();
    const waiting = () => t.client.inChannel("inbox").filter((m) => m.content.startsWith("**Waiting on you**"));
    const id = t.ledger.getSetting("discord.waitingMessage")!;
    t.client.apiErrors.set(id, { status: 503, message: "Service Unavailable" });
    t.ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    expect(t.ledger.getSetting("discord.waitingMessage")).toBe(id);
    t.client.apiErrors.delete(id);
    await t.bot.sync();
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.content).toContain("Ship it?");
    t.client.apiErrors.set(id, { code: 10008, status: 404, message: "Unknown Message" });
    t.ledger.askQuestion({ text: "And the docs?", recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    expect(t.ledger.getSetting("discord.waitingMessage")).toBeUndefined();
    await t.bot.sync();
    expect(waiting()).toHaveLength(2);
    expect(t.ledger.getSetting("discord.waitingMessage")).toBe(waiting()[1]!.id);
  });

  it("stops tagging a deleted post and backs off from an archived or forbidden one", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "T1", title: "Lexer", status: "planned" });
    t.ledger.addTask({ id: "T2", title: "Parser", status: "planned" });
    t.ledger.addTask({ id: "T3", title: "Docs", status: "planned" });
    await t.bot.sync();
    const thread = (id: string) => t.ledger.getSetting(`forum:${id}`)!;
    t.client.apiErrors.set(thread("T1"), { code: 10003, status: 404, message: "Unknown Channel" });
    t.client.apiErrors.set(thread("T2"), { code: 50083, status: 400, message: "Thread is archived" });
    t.client.apiErrors.set(thread("T3"), { code: 50013, status: 403, message: "Missing Permissions" });
    for (const id of ["T1", "T2", "T3"]) t.ledger.updateTask(id, { status: "ready" });
    t.client.tagCalls.length = 0;
    for (let i = 0; i < 5; i++) await t.bot.sync();
    for (const id of ["T1", "T2", "T3"]) expect(t.client.tagCalls.filter((x) => x === thread(id)), id).toHaveLength(1);
  });
});

describe("forum tags", () => {
  it("give every task and stream status a state tag and a kind tag, and 'needs you' with an open question", async () => {
    const t = await setup();
    for (const [i, status] of TASK_STATUSES.entries()) t.ledger.addTask({ id: `T${i}`, title: `Task ${status}`, status, lane: i % 2 ? "fix" : "feature" });
    for (const status of STREAM_STATUSES) t.ledger.addStream({ id: `s-${status}`, lane: "fix" });
    for (const status of STREAM_STATUSES) if (status !== "open") t.ledger.updateStream(`s-${status}`, { status });
    await t.bot.sync();
    for (const p of t.client.posts) {
      expect(p.tagIds.length, p.title).toBe(2);
      expect(p.tagIds.every((x) => x.startsWith("tag-")), p.title).toBe(true);
    }
    const ready = TASK_STATUSES.indexOf("ready");
    t.ledger.askQuestion({ text: "Approve the plan?", agent_id: `plan:T${ready}`, recommend: "approve", why: "Test reason." });
    await t.bot.sync();
    expect(t.client.posts.find((p) => p.title === `T${ready}: Task ready`)!.tagIds).toEqual(["tag-needs you", "tag-feature"]);
  });

  it("re-tags posts made before on start", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "T1", title: "Lexer", status: "planned" });
    await t.bot.sync();
    const post = t.client.posts[0]!;
    post.tagIds = []; // as the old mapping left it
    t.ledger.setSetting("forum:tag:T1", undefined);
    const again = new ControlBot(t.client, { ownerId: OWNER, project: t.project, pollMs: 0 });
    await again.start();
    expect(post.tagIds).toEqual(["tag-planned", "tag-feature"]);
  });
});
