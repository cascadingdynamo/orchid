import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OWNER as OWNER_ACTOR, worktreesRoot } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { nextWork } from "../../src/streams/next.js";
import { ALLOW, requestApproval, type ApprovalAsk } from "../../src/authority/approval.js";
import { useApproval } from "../../src/authority/undo.js";
import { failedAttempts } from "../../src/streams/heal.js";
import { doingText } from "../../src/streams/worker-status.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { spawnProblem } from "../../src/supervisor/spawn.js";
import { git, tempRepo, testEnv, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";

async function waitFor(cond: () => boolean | undefined, what: string, ms = 5000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

type Script = (s: FakeSession, agent: string) => void | Promise<void>;

/** Orchid with Discord, one open stream with T1 ready. The orchestrator does what Orchid's messages say: `orchid next`, then a worker for it. */
async function world(worker: Script, config: OrchidConfig = DEFAULT_CONFIG) {
  const repo = tempRepo();
  const project = testProject(repo);
  const { ledger } = project;
  const place = path.join(worktreesRoot(repo), "s1");
  git(repo, "worktree", "add", "-q", "-b", "orchid/s1", place);
  ledger.addStream({ id: "s1", display_name: "Parser", branch: "orchid/s1" });
  ledger.addTask({ id: "T1", title: "Parse it", status: "ready", stream_id: "s1" });
  let n = 0;
  const startNext = async () => {
    const next = nextWork(ledger, config, project.paths.dir, repo);
    if (next.action !== "continue") return;
    const id = `w${++n}`;
    ledger.registerAgent({ id, role: "worker", task_id: next.task.id, stream_id: "s1", worktree_path: place, status: "queued" });
    expect(spawnProblem({ project, config }, id, "test", "agent start", "orchid:implementer")).toBeUndefined();
    await current.startWorker({ agent: id, type: "orchid:implementer", prompt: "Do it." });
  };
  const runner = new FakeSessionRunner((m, s) => {
    const agent = s.options.env.ORCHID_AGENT_ID ?? ledger.listAgents().find((a) => a.session_id === s.options.sessionId)?.id;
    if (s.options.env.ORCHID_ROLE === "worker") return worker(s, agent!);
    if (m.includes("start a new one with `orchid next`")) return startNext();
    // The owner asks for work in #orchestrator: the orchestrator starts it and says so.
    if (m.includes("Start the parser.")) return startNext().then(() => s.emit({ type: "text", text: "Started the parser: w1 is on it." }));
    // An answer about something else, a crash right after the start, and a slow turn of Orchid's own that starts one (#635 review 2).
    if (m.includes("How is it going?")) return startNext().then(() => s.emit({ type: "text", text: "Nothing new on the parser." }));
    if (m.includes("Start and crash.")) return startNext().then(() => s.crash());
    if (m.includes("Orchid: slow turn")) return slowTurn.then(() => startNext());
    if (m.includes("Hello.")) return void s.emit({ type: "text", text: "Hi." });
  });
  const supervisor = testSupervisor({ project, config, runner, idleCheckMs: 10, pluginDir: path.resolve("plugin") });
  // The supervisor the orchestrator's `orchid next` reaches: the one running now, after a restart too.
  let current = supervisor;
  /** The owner stops Orchid (the bot, then the supervisor) and starts it again: the new supervisor, idle. */
  const restart = async (whileStopped?: () => void) => {
    await bot.stop();
    await current.stop();
    whileStopped?.();
    current = testSupervisor({ project, config, runner, idleCheckMs: 10, pluginDir: path.resolve("plugin") });
    await current.start();
    return current;
  };
  const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
  const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, notifier: new MemoryNotifier(), pollMs: 0 });
  await bot.start();
  await supervisor.start();
  await waitFor(() => !supervisor.status().turnActive, "idle");
  const boards = () => client.inChannel("orchestrator").filter((m) => m.content.startsWith("**Orchid board**"));
  const board = async () => {
    await bot.sync();
    expect(boards()).toHaveLength(1);
    return boards()[0]!.content;
  };
  return { repo, project, ledger, runner, supervisor, client, bot, board, startNext, restart, config, place };
}

const forever = () => new Promise<void>(() => {});
let endSlowTurn!: () => void;
let slowTurn = new Promise<void>((r) => (endSlowTurn = r));

describe("a worker that stops to wait for the owner (#615)", () => {
  it("asks, ends, the owner answers in Discord, and another worker finishes the task with no other message from the owner", async () => {
    const t = await world((s, agent) => {
      if (agent === "w1") {
        t.ledger.askQuestion({ text: "Which date format?", agent_id: "w1", kind: "choose", options: ["ISO", "US"], recommend: "ISO", why: "Test reason." });
        s.emit({ type: "text", text: "Waiting for the owner." });
      } else t.ledger.updateAgent(agent, { status: "done" }, agent);
    });
    await t.startNext();
    await waitFor(() => t.ledger.getAgent("w1")!.status === "done", "w1's end");
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "wait", reason: expect.stringContaining("T1 waits for the owner's answer to question #1") });
    // The question's card is the one notice: no "Paused" line beside it.
    expect(await t.board()).toContain("  - `w1` (T1): waiting for your answer to question [#1](");
    expect(t.client.inChannel("orchestrator").some((m) => m.content.includes("Paused:"))).toBe(false);

    const card = t.client.inChannel("inbox").find((m) => m.id === t.ledger.getQuestion(1)!.discord_message_id)!;
    await t.client.press(card.id, "q:1:o0", OWNER);
    await waitFor(() => t.ledger.getTask("T1")!.status === "verifying", "T1 finished by a second worker");
    expect(t.ledger.getAgent("w2")).toMatchObject({ status: "done", worktree_path: t.place });
  });

  it("holds a task its worker reported blocked: no attempt spent, told once, offered again only once made ready", async () => {
    const t = await world((s, agent) => void t.ledger.updateAgent(agent, { status: "blocked", last_summary: "no API key" }, agent));
    await t.startNext();
    const told = () => t.runner.sessions[0]!.received.filter((m) => m.includes("w1 (orchid:implementer, task T1) ended: T1 is blocked"));
    await waitFor(() => told().length === 1, "the orchestrator told");
    await new Promise((r) => setTimeout(r, 100));
    expect(told()).toHaveLength(1);
    expect(t.ledger.listAgents().map((a) => a.id)).toEqual(["w1"]);
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "wait", reason: expect.stringContaining("T1 is blocked: once what stopped it is gone, `orchid task update T1 --status ready`") });
    t.ledger.updateTask("T1", { status: "ready" });
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "continue", task: { id: "T1" } });
  });

  it("redacts a blocked worker's URL before shortening its summary for Discord", async () => {
    const last_summary = "https://" + "a".repeat(144) + ":sensitivevalue@host/repo";
    const t = await world((s, agent) => void t.ledger.updateAgent(agent, { status: "blocked", last_summary }, agent));
    await t.startNext();
    await waitFor(() => t.ledger.getTask("T1")!.status === "blocked", "T1 blocked");
    const board = await t.board();
    expect(board).toContain(":[redact");
    expect(board).not.toContain("sensiti");
  });

  it("shows a blocked task nobody acted on, on the board and in Waiting on you, in the worker's words, inert", async () => {
    const t = await world((s, agent) => void t.ledger.updateAgent(agent, { status: "blocked", last_summary: "needs an `API` key" }, agent));
    await t.startNext();
    await waitFor(() => t.ledger.getTask("T1")!.status === "blocked", "T1 blocked");
    expect(await t.board()).toContain("`w1` (T1): stopped: it is blocked: `needs an 'API' key`");
    const waiting = t.client.inChannel("inbox").find((m) => m.content.startsWith("**Waiting on you**"))!.content;
    expect(waiting).not.toContain("Nothing needs you");
    expect(waiting).toContain("**Parse it** (T1) is blocked: `needs an 'API' key`.");
  });

  it("a blocked task the orchestrator asks the owner about goes on once they answer, with no other message", async () => {
    const t = await world((s, agent) => void (agent === "w1" ? t.ledger.updateAgent(agent, { status: "blocked", last_summary: "needs an API key" }, agent) : t.ledger.updateAgent(agent, { status: "done" }, agent)));
    await t.startNext();
    await waitFor(() => t.runner.sessions[0]!.received.some((m) => m.includes("--about task:T1")), "the orchestrator told how to ask");
    const err: string[] = [];
    const code = await runCli(["question", "ask", "Is the API key in place now?", "--type", "choose", "--options", "Yes,Not yet", "--about", "task:T1", "--recommend", "Yes", "--why", "T1 needs it."], { cwd: t.repo, env: testEnv({ ORCHID_ROLE: "orchestrator" }), out: () => {}, err: (e) => err.push(e) });
    expect(code, err.join("\n")).toBe(0);
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "wait", reason: expect.stringContaining("T1 waits for the owner's answer to question #1") });
    expect(await t.board()).toContain("`w1` (T1): waiting for your answer to question [#1](");
    const card = t.client.inChannel("inbox").find((m) => m.id === t.ledger.getQuestion(1)!.discord_message_id)!;
    await t.client.press(card.id, "q:1:o0", OWNER);
    await waitFor(() => t.ledger.getTask("T1")!.status === "verifying", "T1 finished by a second worker");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
  });

  it("counts an answer that came just before the worker ended: no failed attempt, and the task goes on", async () => {
    const t = await world((_s, agent) => {
      if (agent !== "w1") return forever();
      t.ledger.askQuestion({ text: "Which date format?", agent_id: agent, recommend: "approve", why: "Test reason." });
      t.ledger.answerQuestion(1, "Approved", OWNER_ACTOR);
    });
    await t.startNext();
    await waitFor(() => t.ledger.getAgent("w2")?.status === "running", "a second worker");
    expect(t.ledger.getAgent("w1")!.status).toBe("done");
  });

  it("tells the orchestrator once of a silent worker, closes nothing and spends no retry; abandoned ends it", async () => {
    const t = await world(forever, { ...DEFAULT_CONFIG, stallMinutes: 0.001 });
    await t.startNext();
    const first = t.runner.sessions.at(-1)!;
    const told = () => t.runner.sessions[0]!.received.filter((m) => m.includes("w1 has started nothing new"));
    await waitFor(() => told().length === 1, "told of the silence");
    await new Promise((r) => setTimeout(r, 100));
    expect(told()).toHaveLength(1);
    expect(first.closed).toBe(false);
    expect(t.ledger.getAgent("w1")!.status).toBe("running");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    // No second worker in its folder while its session is open, whatever its row says.
    t.ledger.registerAgent({ id: "x", role: "worker", worktree_path: t.place, status: "queued" });
    await expect(t.supervisor.startWorker({ agent: "x", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/w1 is running in .*`orchid agent update w1 --status abandoned` ends it/);
    // A worker may not end another; the orchestrator may.
    const err: string[] = [];
    const code = await runCli(["agent", "update", "w1", "--status", "abandoned"], { cwd: t.repo, env: testEnv({ ORCHID_ROLE: "worker", ORCHID_ACTOR: "x" }), out: () => {}, err: (e) => err.push(e) });
    expect(code, err.join("\n")).not.toBe(0);
    expect(t.ledger.getAgent("w1")!.status).toBe("running");
    t.ledger.updateAgent("w1", { status: "abandoned" }, "orchestrator");
    await waitFor(() => first.closed, "its session closed");
    await waitFor(() => t.ledger.getTask("T1")!.status === "paused", "T1 given back");
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "continue", task: { id: "T1" } });
  });

  it("a quiet reviewer whose question waits for the owner is not called silent, though it looked at more since; answered, it is (#708, #710)", async () => {
    const t = await world((_s, agent) => {
      t.ledger.askQuestion({ text: "May I use the staging key?", agent_id: agent, recommend: "approve", why: "Test reason." });
      t.ledger.setSetting(`heartbeat:${agent}`, new Date(Date.now() + 5).toISOString());
      return forever();
    }, { ...DEFAULT_CONFIG, stallMinutes: 0.001 });
    t.ledger.registerAgent({ id: "r1", role: "worker", kind: "reviewer", task_id: "T1", stream_id: "s1", worktree_path: t.place, status: "queued" });
    await t.supervisor.startWorker({ agent: "r1", type: "orchid:reviewer", prompt: "Review it." });
    const told = () => t.runner.sessions[0]!.received.filter((m) => m.includes("r1 has started nothing new"));
    await new Promise((r) => setTimeout(r, 300));
    expect(told()).toEqual([]);
    t.ledger.answerQuestion(1, "Approved", OWNER_ACTOR);
    await waitFor(() => told().length === 1, "told of the silence");
  });

  it("a restart while a worker runs, or between its question and the answer: the task goes on, no attempt spent", async () => {
    const t = await world((_s, agent) => {
      if (agent === "w1") t.ledger.askQuestion({ text: "Which date format?", agent_id: "w1", recommend: "approve", why: "Test reason." });
      return forever();
    });
    await t.startNext();
    const again = await t.restart();
    expect(t.ledger.getAgent("w1")!.status).toBe("abandoned");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "wait", reason: expect.stringContaining("T1 waits for the owner's answer to question #1") });
    t.ledger.answerQuestion(1, "Approved", OWNER_ACTOR);
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "continue", task: { id: "T1" }, resumed: true });
    await again.stop();
  });

  it("a restart with no question open: the task is offered at once", async () => {
    const t = await world(forever);
    await t.startNext();
    const again = await t.restart();
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "continue", task: { id: "T1" } });
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    await again.stop();
  });

  it("an ended worker's unused approval stands for its replacement once, for exactly that command, task and folder", async () => {
    const t = await world(forever);
    t.ledger.addTask({ id: "T2", title: "Other", status: "ready", stream_id: "s1" });
    await t.startNext();
    const ask = (agent: string, command = "rm -rf build", cwd = t.place): ApprovalAsk => ({ kind: "destructive", command, cwd, agent, what: "deletes build", risk: "deletes files", recommend: ALLOW, why: "Test reason." });
    const asked = () => t.ledger.listQuestions().filter((q) => q.agent_id?.startsWith("approval:")).length;
    const first = requestApproval(t.ledger, ask("w1")).question;
    await t.supervisor.workers.stop("w1");
    t.ledger.updateAgent("w1", { status: "done" });
    t.ledger.answerQuestion(first.id, ALLOW, OWNER_ACTOR);
    const start = async (id: string, task: string) => {
      t.ledger.updateTask(task, { status: "running" });
      t.ledger.registerAgent({ id, role: "worker", task_id: task, stream_id: "s1", worktree_path: t.place, status: "queued" });
      await t.supervisor.startWorker({ agent: id, type: "orchid:implementer", prompt: "x" });
    };
    await start("w2", "T1");
    // Not for another command or another folder.
    expect(requestApproval(t.ledger, ask("w2", "rm -rf dist")).status).toBe("pending");
    expect(requestApproval(t.ledger, ask("w2", "rm -rf build", "/elsewhere")).status).toBe("pending");
    expect(asked()).toBe(3);
    expect(requestApproval(t.ledger, ask("w2"))).toMatchObject({ status: "approved", question: { id: first.id } });
    expect(useApproval(t.ledger, t.repo, first.id, { ...ask("w2"), place: t.place }, "supervisor")).toBeUndefined();
    // Once: used, it is asked again.
    expect(requestApproval(t.ledger, ask("w2")).status).toBe("pending");
    expect(asked()).toBe(4);
    // Another task's worker in the same folder never takes it.
    const second = requestApproval(t.ledger, ask("w2", "make clean")).question;
    await t.supervisor.workers.stop("w2");
    t.ledger.updateAgent("w2", { status: "done" });
    t.ledger.answerQuestion(second.id, ALLOW, OWNER_ACTOR);
    await start("w3", "T2");
    expect(requestApproval(t.ledger, ask("w3", "make clean")).question.id).not.toBe(second.id);
  });

  it("an Allow given while Orchid was stopped reaches the replacement after the restart: it is told the exact line, which runs once (#617)", async () => {
    const t = await world(forever);
    await t.startNext();
    const command = "git restore -- package-lock.json && git status --short";
    const ask = (agent: string, line = command): ApprovalAsk => ({ kind: "destructive", command: line, cwd: t.place, agent, stream: "s1", what: "git restore package-lock.json: throws away uncommitted changes there", risk: "throws away uncommitted work", lost: ["package-lock.json (uncommitted changes)"], recommend: ALLOW, why: "Test reason." });
    const q = requestApproval(t.ledger, ask("w1")).question;
    // The owner stops Orchid, answers in the terminal and starts it again; the orchestrator is told to
    // start the task's replacement, as in the smoke run, and does.
    const again = await t.restart(() => t.ledger.answerQuestion(q.id, ALLOW, OWNER_ACTOR));
    const worker = (id: string) => t.runner.sessions.find((s) => s.options.env.ORCHID_AGENT_ID === id);
    await waitFor(() => worker("w2") !== undefined, "the replacement starts");
    const told = worker("w2")!.options.systemPromptAppend ?? "";
    expect(told).toContain(`The owner allowed this command for your task before you started`);
    expect(told).toContain(`\n${command}\n`);
    // Its own line asks again; the exact line runs, once.
    expect(requestApproval(t.ledger, ask("w2", "git checkout -- package-lock.json")).status).toBe("pending");
    expect(requestApproval(t.ledger, ask("w2"))).toMatchObject({ status: "approved", question: { id: q.id } });
    expect(useApproval(t.ledger, t.repo, q.id, { ...ask("w2"), place: t.place }, "supervisor")).toBeUndefined();
    expect(requestApproval(t.ledger, ask("w2")).status).toBe("pending");
    // Used, it is told to no later worker.
    await again.workers.stop("w2");
    t.ledger.updateAgent("w2", { status: "done" });
    t.ledger.updateTask("T1", { status: "ready" });
    await t.startNext();
    expect(worker("w3")!.options.systemPromptAppend).not.toContain("The owner allowed this command");
    await again.stop();
  });

  it("tells a worker that answers are not sent to it", async () => {
    const t = await world(forever);
    await t.startNext();
    expect(t.runner.sessions.at(-1)!.options.systemPromptAppend).toContain("the answer is not sent to you");
  });
});

describe("one notice for a worker's start (#635)", () => {
  /** What reaches the owner's channels, the board aside: #activity and a stream's thread are its log. */
  const notices = (t: Awaited<ReturnType<typeof world>>) => t.client.sent.filter((m) => ["c-inbox", "c-orch", "c-alerts"].includes(m.channelId) && !m.content.startsWith("**Orchid board**")).map((m) => m.content);

  it("guard: a start the orchestrator makes alone has one notice, Orchid's, linking the board; /orchid status shows the worker and the board too", async () => {
    const t = await world(forever);
    await t.board();
    const before = notices(t).length;
    await t.startNext();
    await t.board();
    await t.bot.sync();
    const link = `[The board](<${t.client.messageUrl("c-orch", t.ledger.getSetting("discord.boardMessage")!)}>)`;
    expect(notices(t).slice(before)).toEqual([`Started **Parse it** (T1) in Parser. ${link} shows what its worker is doing.`]);
    const status = (await t.client.command("status", OWNER))[0]!;
    expect(status).toContain(`${link} shows each stream and what its worker is doing:\n- \`w1\` (T1): working, starting, since <t:`);
    // Workers last: a reply cut at 2000 characters keeps the questions line.
    expect(status.indexOf("open questions")).toBeLessThan(status.indexOf(link));
  });

  const started = `Started **Parse it** (T1) in Parser.`;
  const startLines = (t: Awaited<ReturnType<typeof world>>, before: number) => notices(t).slice(before).filter((c) => c.startsWith(started));
  /** Past the feed's read of the start, so a second line would have shown. */
  const settle = async (t: Awaited<ReturnType<typeof world>>) => {
    await t.bot.sync();
    await t.bot.sync();
  };

  it("guard: a start made while the orchestrator answers the owner has the answer and exactly one Started line", async () => {
    const t = await world(forever);
    await t.board();
    const before = notices(t).length;
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "Start the parser." });
    await waitFor(() => notices(t).includes("Started the parser: w1 is on it."), "the answer");
    await settle(t);
    expect(t.ledger.getTask("T1")!.status).toBe("running");
    expect(notices(t).slice(before)).toContain("Started the parser: w1 is on it.");
    expect(startLines(t, before)).toHaveLength(1);
  });

  it("guard: a start in an owner's turn whose answer is about something else has exactly one Started line", async () => {
    const t = await world(forever);
    await t.board();
    const before = notices(t).length;
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "How is it going?" });
    await waitFor(() => notices(t).includes("Nothing new on the parser."), "the answer");
    await settle(t);
    expect(startLines(t, before)).toHaveLength(1);
  });

  it("guard: a start in an owner's turn where the orchestrator then crashes has exactly one Started line", async () => {
    const t = await world(forever);
    await t.board();
    const before = notices(t).length;
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "Start and crash." });
    await waitFor(() => t.ledger.getTask("T1")!.status === "running", "the start");
    await waitFor(() => notices(t).some((c) => c.startsWith("Orchestrator crashed")), "the crash notice");
    await settle(t);
    expect(startLines(t, before)).toHaveLength(1);
  });

  it("guard: a start in the turn an owner's message waits behind has exactly one Started line", async () => {
    const t = await world(forever);
    await t.board();
    const before = notices(t).length;
    t.supervisor.sendFromHuman("Orchid: slow turn");
    await waitFor(() => t.supervisor.status().turnActive, "the slow turn");
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "Hello." });
    endSlowTurn();
    await waitFor(() => notices(t).includes("Hi."), "the answer");
    await settle(t);
    expect(t.ledger.getTask("T1")!.status).toBe("running");
    expect(startLines(t, before)).toHaveLength(1);
  });
});

describe("what each worker is doing (#600)", () => {
  const tool = (t: Awaited<ReturnType<typeof world>>, tool_name: string, tool_input: Record<string, unknown>) =>
    preToolUse({ hook_event_name: "PreToolUse", tool_name, tool_input, session_id: t.ledger.getAgent("w1")!.session_id! } as never, {
      project: t.project,
      config: t.config,
      env: {},
      cwd: t.place,
      caller: () => ({ kind: "worker", id: "w1", agent: "w1" }) as never,
    } as never);

  it("shows one line on the board, edited in place: working, waiting, stopped", async () => {
    const t = await world(forever);
    await t.startNext();
    expect(await t.board()).toMatch(/\n {2}- `w1` \(T1\): working, starting, since <t:\d+:R>\n/);
    tool(t, "Edit", { file_path: path.join(t.place, "src", "sum.js") });
    // What it does alone edits the board only now and then; a change of state shows at once.
    expect(await t.board()).toContain("working, starting");
    t.bot["boardSettled"] = undefined;
    expect(await t.board()).toMatch(/`w1` \(T1\): working, editing `sum\.js`, since <t:\d+:R>/);

    t.ledger.askQuestion({ text: "Which format?", agent_id: "w1", recommend: "approve", why: "Test reason." });
    expect(await t.board()).toMatch(/`w1` \(T1\): waiting for your answer to question \[?#1.*, last active <t:\d+:R>/);
    await new Promise((r) => setTimeout(r, 5));
    tool(t, "Bash", { command: "npm test" });
    expect(await t.board()).toMatch(/`w1` \(T1\): working, running `npm test`/);
    t.ledger.updateAgent("w1", { status: "stalled" });
    expect(await t.board()).toMatch(/`w1` \(T1\): stopped: it did nothing for too long, last active <t:\d+:R>/);
  });

  it("says Orchid is idle with approved work only after 30 s with nothing running, and not while it waits for the owner", async () => {
    const t = await world(forever);
    const later = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
    expect(await t.board()).not.toContain("Orchid is idle");
    later(31_000);
    expect(await t.board()).toContain("**Orchid is idle, and approved work waits**: **Parse it** (T1).");
    vi.restoreAllMocks();
    // The orchestrator asked the owner something: it waits for them, not idle.
    t.ledger.askQuestion({ text: "Which way?", agent_id: "orch-1", recommend: "approve", why: "Test reason." });
    expect(await t.board()).not.toContain("Orchid is idle");
    later(62_000);
    expect(await t.board()).not.toContain("Orchid is idle");
    vi.restoreAllMocks();
    t.ledger.cancelQuestion(1);
    await t.startNext();
    later(93_000);
    expect(await t.board()).not.toContain("Orchid is idle");
    vi.restoreAllMocks();
  });

  it("keeps the one board after an edit that failed for another reason than its deletion", async () => {
    const t = await world(forever);
    await t.board();
    const edit = t.client.editMessage.bind(t.client);
    t.client.editMessage = async () => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    };
    await t.startNext();
    await t.bot.sync();
    t.client.editMessage = edit;
    expect(await t.board()).toContain("`w1` (T1): working");
    // One this bot may no longer edit (the bot was replaced) is posted anew, once.
    t.client.editMessage = async () => {
      throw Object.assign(new Error("Cannot edit a message authored by another user"), { status: 403, code: 50005 });
    };
    t.ledger.updateTask("T1", { status: "paused" });
    await t.bot.sync();
    t.client.editMessage = edit;
    await t.bot.sync();
    const boards = t.client.inChannel("orchestrator").filter((m) => m.content.startsWith("**Orchid board**"));
    expect(boards).toHaveLength(2);
    expect(boards[1]!.content).toContain("paused");
  });

  it("never shows a command's arguments", () => {
    const say = (command: string) => doingText("Bash", { command });
    expect(say("cd /x/y && npm test")).toBe("running `npm test`");
    expect(say("/usr/bin/curl -H 'Authorization: hunter2' x")).toBe("running `curl`");
    expect(say("git hunter2-Secret")).toBe("running `git`");
    for (const c of ["TOKEN=hunter2 npm test", 'A="x hunter2" npm test', "$(echo hunter2)", ""]) expect(say(c)).toBe("running a command");
    expect(doingText("Edit", { file_path: "/x/`@everyone`.js" })).toBe("editing a file");
  });

  it("`orchid status` shows a healthy worker as working, not as one it could not check", async () => {
    const t = await world(forever);
    await t.startNext();
    const status = async (running: boolean) => {
      const out: string[] = [];
      await runCli(["status"], { cwd: t.repo, env: testEnv(), out: (x) => out.push(x), err: (x) => out.push(x), supervision: () => ({ running }) as never });
      return out.join("\n");
    };
    expect(await status(true)).toContain("`w1` (T1): working, starting, since just now.");
    expect(await status(true)).not.toContain("Could not check sessions");
    // Left marked running by an Orchid that died.
    expect(await status(false)).toContain("`w1` (T1): stopped: Orchid is not running, last active just now.");
    // One long call: the time is when it began, so 12 minutes into `npm test` it does not read as idle (#635).
    tool(t, "Bash", { command: "npm test" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 12 * 60_000);
    expect(await status(true)).toContain("`w1` (T1): working, running `npm test`, since 12 min ago.");
    vi.restoreAllMocks();
  });
});
