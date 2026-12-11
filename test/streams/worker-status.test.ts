import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER as OWNER_ACTOR, worktreesRoot } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { nextWork } from "../../src/streams/next.js";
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
    await supervisor.startWorker({ agent: id, type: "orchid:implementer", prompt: "Do it." });
  };
  const runner = new FakeSessionRunner((m, s) => {
    const agent = s.options.env.ORCHID_AGENT_ID ?? ledger.listAgents().find((a) => a.session_id === s.options.sessionId)?.id;
    if (s.options.env.ORCHID_ROLE === "worker") return worker(s, agent!);
    if (m.includes("start a new one with `orchid next`")) return startNext();
  });
  const supervisor = testSupervisor({ project, config, runner, idleCheckMs: 10, pluginDir: path.resolve("plugin") });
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
  return { repo, project, ledger, runner, supervisor, client, bot, board, startNext, config, place };
}

const forever = () => new Promise<void>(() => {});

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

  it("offers the task again when the worker ended as blocked, and tells the orchestrator so", async () => {
    const t = await world((s, agent) => void t.ledger.updateAgent(agent, { status: "blocked", last_summary: "no API key" }, agent));
    await t.startNext();
    await waitFor(() => t.runner.sessions[0]!.received.some((m) => m.includes("w1 (orchid:implementer, task T1) ended before T1 was done. `orchid next` offers T1 again.")), "the orchestrator told");
    expect(nextWork(t.ledger, t.config, t.project.paths.dir, t.repo)).toMatchObject({ action: "continue", task: { id: "T1" }, resumed: true });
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

  it("closes a stalled worker's session, and never runs two in one folder", async () => {
    const t = await world(forever);
    await t.startNext();
    const first = t.runner.sessions.at(-1)!;
    // An agent whose session is still open holds its folder, whatever its row says.
    t.ledger.updateAgent("w1", { status: "done" });
    t.ledger.registerAgent({ id: "x", role: "worker", worktree_path: t.place, status: "queued" });
    await expect(t.supervisor.startWorker({ agent: "x", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/w1 is running in/);
    expect(first.closed).toBe(false);
    t.ledger.updateAgent("w1", { status: "stalled" });
    await waitFor(() => first.closed, "the stalled session closed");
  });

  it("tells a worker that answers are not sent to it", async () => {
    const t = await world(forever);
    await t.startNext();
    expect(t.runner.sessions.at(-1)!.options.systemPromptAppend).toContain("the answer is not sent to you");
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
    expect(await t.board()).toMatch(/\n {2}- `w1` \(T1\): working, starting, <t:\d+:R>\n/);
    tool(t, "Edit", { file_path: path.join(t.place, "src", "sum.js") });
    // What it does alone edits the board only now and then; a change of state shows at once.
    expect(await t.board()).toContain("working, starting");
    t.bot["boardSettled"] = undefined;
    expect(await t.board()).toMatch(/`w1` \(T1\): working, editing `sum\.js`, <t:\d+:R>/);

    t.ledger.askQuestion({ text: "Which format?", agent_id: "w1", recommend: "approve", why: "Test reason." });
    expect(await t.board()).toMatch(/`w1` \(T1\): waiting for your answer to question \[?#1.*, last active <t:\d+:R>/);
    await new Promise((r) => setTimeout(r, 5));
    tool(t, "Bash", { command: "npm test" });
    expect(await t.board()).toMatch(/`w1` \(T1\): working, running `npm test`/);
    t.ledger.updateAgent("w1", { status: "stalled" });
    expect(await t.board()).toMatch(/`w1` \(T1\): stopped: it did nothing for too long, last active <t:\d+:R>/);
  });

  it("says when Orchid is idle with approved work waiting, and not while a worker runs", async () => {
    const t = await world(forever);
    expect(await t.board()).toContain("**Orchid is idle, and approved work waits**: **Parse it** (T1).");
    await t.startNext();
    expect(await t.board()).not.toContain("Orchid is idle");
  });

  it("keeps the one board after an edit that failed for another reason than its deletion", async () => {
    const t = await world(forever);
    await t.board();
    const edit = t.client.editMessage.bind(t.client);
    t.client.editMessage = async () => {
      throw new Error("rate limited");
    };
    await t.startNext();
    await t.bot.sync();
    t.client.editMessage = edit;
    expect(await t.board()).toContain("`w1` (T1): working");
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
    expect(await status(true)).toContain("`w1` (T1): working, starting, just now.");
    expect(await status(true)).not.toContain("Could not check sessions");
    // Left marked running by an Orchid that died.
    expect(await status(false)).toContain("`w1` (T1): stopped: Orchid is not running, last active just now.");
  });
});
