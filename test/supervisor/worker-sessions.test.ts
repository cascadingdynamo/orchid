import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { enterIdle } from "../../src/actors/index.js";
import { worktreesRoot } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { saveLoaded } from "../../src/skills/skills.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { monthOf } from "../../src/streams/spend.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { bashPath, git, SANDBOX_HOST, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";
import { AGENT_STATUS_HOLDS_SESSION, AGENT_STATUSES } from "../../src/ledger/schema.js";
import { LOST_REASON } from "../../src/supervisor/supervisor.js";
import { WORKER_STARTING } from "../../src/supervisor/workers.js";
import { HANDLERS } from "../../src/hooks/handlers.js";
import { noteUnread, reviewHold } from "../../src/streams/task-review.js";

const isWorker = (s: FakeSession) => s.options.env.ORCHID_ROLE === "worker";
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function setup(workerScript: (message: string, s: FakeSession) => void | Promise<void> = () => {}, config: OrchidConfig = DEFAULT_CONFIG, idleCheckMs = 60_000) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner((m, s) => (isWorker(s) ? workerScript(m, s) : undefined));
  const supervisor = testSupervisor({ project, config, runner, idleCheckMs, pluginDir: path.resolve("plugin"), approvalWaitMs: 50, approvalPollMs: 10 });
  const place = path.join(worktreesRoot(repo), "s1");
  mkdirSync(place, { recursive: true });
  project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
  await supervisor.start();
  await settle();
  const orchestrator = runner.current!;
  const workers = () => runner.sessions.filter(isWorker);
  return { repo, project, ledger: project.ledger, runner, supervisor, place, orchestrator, workers };
}

describe("workers in sessions of their own, under the supervisor (#106)", () => {
  it("lets the orchestrator start only untagged Explore and Plan subagents", async () => {
    const t = await setup();
    const ask = t.orchestrator.options.canUseTool!;
    const refused = await ask("Agent", { subagent_type: "orchid:implementer", prompt: "[orchid:w1] go" }, {});
    expect(refused).toMatchObject({ allow: false });
    expect((refused as { message: string }).message).toContain("orchid agent start <id> --type <type> --prompt -");
    // Anything else is refused too: a general-purpose or untyped spawn, and a reading type carrying a worker's tag.
    for (const input of [{ subagent_type: "general-purpose", prompt: "[orchid:w1] go" }, { prompt: "[orchid:w1] go" }, { subagent_type: "general-purpose", prompt: "go" }, { subagent_type: "Explore", description: "[orchid:w1]", prompt: "go" }]) {
      expect(await ask("Agent", input, {})).toMatchObject({ allow: false });
    }
    expect(t.ledger.getAgent("w1")!.status).toBe("queued");
    expect(await ask("Agent", { subagent_type: "Explore", prompt: "find the parser" }, {})).toEqual({ allow: true });
    expect(await ask("Agent", { subagent_type: "Plan", prompt: "plan it" }, {})).toEqual({ allow: true });
  });

  it("lets the orchestrator run `orchid agent start` with the brief in a quoted heredoc", async () => {
    const t = await setup();
    const command = "orchid agent start w1 --type orchid:implementer --prompt - <<'EOF'\nBuild the lexer. Read `NOTES.md` first; $HOME stays as written.\nEOF";
    expect(await t.orchestrator.options.canUseTool!("Bash", { command }, {})).toEqual({ allow: true });
  });

  it("tells the supervised orchestrator to start workers with orchid agent start, and a plain session to spawn them", () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const supervised = buildOrchestratorPrompt(project, DEFAULT_CONFIG, { workers: "sessions", discord: true });
    expect(supervised).toContain("orchid agent start <id> --type <type> --prompt - <<'EOF'");
    expect(supervised).not.toContain("[orchid:<id>]");
    const plain = buildOrchestratorPrompt(project, DEFAULT_CONFIG, { discord: true });
    expect(plain).toContain("[orchid:<id>]");
    expect(plain).not.toContain("orchid agent start");
  });

  it("judges a worker session's calls as that worker's", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    const ask = t.workers()[0]!.options.canUseTool!;
    expect(await ask("Agent", { subagent_type: "Explore", prompt: "x" }, {})).toMatchObject({ allow: false, message: expect.stringMatching(/Workers do not start subagents/) });
    expect(await ask("Task", { subagent_type: "orchid:implementer", prompt: "[orchid:w1] x" }, {})).toMatchObject({ allow: false });
    expect(await ask("Bash", { command: `echo hi > ${bashPath(path.join(t.repo, "outside.txt"))}` }, {})).toMatchObject({ allow: false, message: expect.stringMatching(/outside your worktree/) });
    expect(await ask("Bash", { command: `echo hi > ${bashPath(path.join(t.place, "inside.txt"))}` }, {})).toEqual({ allow: true });
  });

  it("sends a finished worker's result to the orchestrator, and counts its spend", async () => {
    const t = await setup((_m, s) => {
      s.emit({ type: "text", text: "Lexer built; tests pass on the branch." });
      s.cost = 0.25;
      s.endTurn(true);
    });
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(t.ledger.getAgent("w1")!.status).toBe("done");
    expect(t.orchestrator.received.at(-1)).toBe("Orchid: worker w1 (orchid:implementer) finished. Its last message:\n\nLexer built; tests pass on the branch.");
    expect(t.ledger.spent(monthOf(Date.now()), "subscription")).toBeCloseTo(0.25);
  });

  it("keeps a finished stream's merge back until a turn that worked has read the worker's result (#710)", async () => {
    let end!: () => void;
    const t = await setup(() => new Promise<void>((r) => (end = r)));
    t.ledger.addStream({ id: "web", display_name: "web", lane: "feature" });
    t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
    t.ledger.registerAgent({ id: "w2", role: "worker", task_id: "T1", stream_id: "web", worktree_path: t.place });
    const said = "the orchestrator has not read the result of T1 yet, and may start a review of it";
    const held = { task: "T1", reason: said, why: said };
    await t.supervisor.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." });
    // As `orchid task done` and `orchid agent update --status done` leave it, the session's last message still to come.
    noteUnread(t.ledger, "T1", t.workers()[0]!.options.sessionId);
    t.ledger.updateAgent("w2", { status: "done" });
    t.supervisor.sendFromHuman("How is it going?", true);
    await settle();
    expect(reviewHold(t.ledger, "web")).toEqual(held);
    // The turn that carries the result fails: the orchestrator has read nothing.
    t.runner.script = (_m, s) => s.endTurn(false, "overloaded");
    end();
    await settle();
    expect(t.orchestrator.received.at(-1)).toContain("worker w2");
    expect(reviewHold(t.ledger, "web")).toEqual(held);
    // The owner's next turn works, but the result is only now sent again, in a turn still under way.
    t.runner.script = (m) => (m.includes("Go on.") ? undefined : new Promise<void>((r) => (end = r)));
    t.supervisor.sendFromHuman("Go on.", true);
    await settle();
    expect(t.orchestrator.received.at(-1)).toContain("worker w2");
    expect(reviewHold(t.ledger, "web")).toEqual(held);
    end();
    await settle();
    expect(reviewHold(t.ledger, "web")).toBeUndefined();
  });

  it("clears no unread result when the orchestrator's turn fails, nor while a message still waits for its turn (#710)", async () => {
    const t = await setup(() => new Promise(() => {}));
    t.ledger.addStream({ id: "web", display_name: "web", lane: "feature" });
    t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
    // The owner's turn in which it called T1 done fails, with nothing to send again.
    t.runner.script = (_m, s) => (noteUnread(t.ledger, "T1"), s.endTurn(false, "overloaded"));
    t.supervisor.sendFromHuman("Close T1.", true);
    await settle();
    expect(reviewHold(t.ledger, "web")?.why).toContain("has not read the result of T1");
    // A worker's result that came during a turn is read in the next one.
    const ends: (() => void)[] = [];
    t.runner.script = () => new Promise<void>((r) => ends.push(r));
    t.supervisor.sendFromHuman("How is it going?", true);
    t.supervisor.sendFromHuman("Orchid: worker w2 finished.");
    ends[0]!();
    await settle();
    expect(t.orchestrator.received.at(-1)).toBe("Orchid: worker w2 finished.");
    expect(reviewHold(t.ledger, "web")?.why).toContain("has not read the result of T1");
    ends[1]!();
    await settle();
    expect(reviewHold(t.ledger, "web")).toBeUndefined();
  });

  for (const idle of [false, true]) {
    it(`a worker that crashes between task done and its report keeps the merge back until the orchestrator has read that${idle ? ", in Idle too, where the hold names the ways out" : ""} (#710)`, async () => {
      let crash!: () => void;
      const t = await setup((_m, s) => new Promise<void>(() => (crash = () => s.crash("API error"))), DEFAULT_CONFIG, 300);
      t.ledger.addStream({ id: "web", display_name: "web", lane: "feature" });
      t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
      t.ledger.registerAgent({ id: "w2", role: "worker", task_id: "T1", stream_id: "web", worktree_path: t.place });
      await t.supervisor.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." });
      noteUnread(t.ledger, "T1", t.workers()[0]!.options.sessionId);
      if (idle) enterIdle(t.ledger, "owner");
      // The owner's turn on something else is under way as it crashes: that turn reads no failure.
      const [others, reads]: (() => void)[][] = [[], []];
      t.runner.script = (m) => {
        const wait = m.includes("worker w2 failed") ? reads! : m.includes("How is it going?") ? others! : undefined;
        return wait && new Promise<void>((r) => wait.push(r));
      };
      const heard = (text: string) => vi.waitFor(() => expect(t.orchestrator.received.join("\n")).toContain(text), { timeout: 8_000 });
      const turn = t.supervisor.sendFromHuman("How is it going?", true).done;
      await heard("How is it going?");
      crash();
      await vi.waitFor(() => expect(t.ledger.getAgent("w2")!.status).toBe("failed"));
      others!.forEach((r) => r());
      await turn;
      const why = reviewHold(t.ledger, "web")?.why;
      expect(why).toContain("the orchestrator has not read the result of T1 yet");
      if (idle) expect(why).toMatch(/`orchid idle off`.*`orchid task review T1 --verdict clean`$/);
      await heard("worker w2 failed on T1");
      expect(reviewHold(t.ledger, "web")).toBeDefined();
      reads!.forEach((r) => r());
      await vi.waitFor(() => expect(reviewHold(t.ledger, "web")).toBeUndefined());
    });
  }

  it("in Idle a worker that crashes on a finished task is told of only where streams land without a PR (#710)", async () => {
    let crash!: () => void;
    const t = await setup((_m, s) => new Promise<void>(() => (crash = () => s.crash("API error"))), { ...DEFAULT_CONFIG, merge: { ...DEFAULT_CONFIG.merge, requirePr: true } }, 50);
    t.ledger.addTask({ id: "T1", title: "Page", status: "done" });
    t.ledger.registerAgent({ id: "w2", role: "worker", task_id: "T1", worktree_path: t.place });
    await t.supervisor.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." });
    enterIdle(t.ledger, "owner");
    crash();
    await vi.waitFor(() => expect(Number(t.ledger.getSetting("heal.lastEvent") ?? 0)).toBeGreaterThan(t.ledger.listEvents({ kind: "agent.updated" }).at(-1)!.id), { timeout: 8_000 });
    expect(t.ledger.getAgent("w2")!.status).toBe("failed");
    await settle(200);
    expect(t.orchestrator.received.join("\n")).not.toContain("worker w2 failed");
  });

  // One registered with neither its task nor its stream called the task done all the same.
  it.each([["its task's worker", { task_id: "T1", stream_id: "web" }], ["one registered without its task", {}]])("%s that hangs after the task is done keeps the merge back no longer than stallMinutes (#710)", async (_, of) => {
    const t = await setup(() => new Promise(() => {}));
    t.ledger.addStream({ id: "web", display_name: "web", lane: "feature" });
    t.ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
    t.ledger.registerAgent({ id: "w2", role: "worker", ...of, worktree_path: t.place });
    await t.supervisor.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." });
    noteUnread(t.ledger, "T1", t.workers()[0]!.options.sessionId);
    t.ledger.updateAgent("w2", { status: "done" });
    const start = Date.now();
    const after = async (minutes: number) => {
      vi.useFakeTimers({ toFake: ["Date"], now: start + minutes * 60_000 });
      await t.supervisor.sendFromHuman("How is it going?", true).done;
      return reviewHold(t.ledger, "web")?.why;
    };
    try {
      expect(await after(DEFAULT_CONFIG.stallMinutes - 1)).toContain("has not read the result of T1");
      expect(await after(DEFAULT_CONFIG.stallMinutes + 1)).toBeUndefined();
      expect(await after(72 * 60)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops worker sessions when Orchid stops, and pauses their agents when the owner pauses", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await t.supervisor.pause();
    expect(t.workers()[0]!.closed).toBe(true);
    expect(t.ledger.getAgent("w1")!.status).toBe("paused");
    expect(t.supervisor.workers.list()).toEqual([]);
    await expect(t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Again." })).rejects.toThrow(/Orchid is paused, so no worker starts now/);
    expect(t.ledger.listEvents({ kind: "worker.refused" }).map((e) => e.payload)).toEqual([{ agent: "w1", type: "orchid:implementer", reason: "Orchid is paused, so no worker starts now." }]);
  });

  it("stops all work at the usage limit when a worker's turn hits it, and pauses that worker", async () => {
    const t = await setup((_m, s) => s.emit({ type: "turn_end", ok: false, rateLimited: true, error: "usage limit reached" }));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(t.supervisor.state).toBe("limited");
    expect(t.workers()[0]!.closed).toBe(true);
    expect(t.ledger.getAgent("w1")!.status).toBe("paused");
  });

  // #317: since #234 a worker runs in its own session; what #296 wired into the orchestrator's must reach it too.
  it("wires a worker's session as the orchestrator's: its skill gets skillBash, and its sandbox reads the plugin and skill folders", async () => {
    const t = await setup(() => new Promise(() => {}), { ...DEFAULT_CONFIG, skillBash: ["python3"], workerBash: ["git"] });
    const plugin = path.join(homedir(), ".claude", "plugins", "cache", "o", "pdf", "1.0.0");
    const skills = path.join(homedir(), ".claude", "skills");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(skills, { recursive: true });
    saveLoaded(t.ledger, { session: "s0", at: new Date().toISOString(), skills: ["pdf:fill"], plugins: [{ name: "pdf", path: plugin }], mcpServers: [], pluginErrors: [] });
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    const w = t.workers()[0]!;
    // The worker's sandbox shows commands the plugin's and the skills' folders, read-only.
    expect(w.options.sandbox!.filesystem.allowRead).toEqual(expect.arrayContaining([realpathSync(plugin), skills]));
    const can = w.options.canUseTool!;
    expect((await can("Bash", { command: "python3 x.py" }, {})).allow).toBe(false);
    // Claude Code tells only the Skill PreToolUse hook (onSkill), never canUseTool.
    w.useSkill("pdf:fill");
    expect(await can("Bash", { command: "python3 x.py" }, {})).toMatchObject({ allow: true });
    const refused = await can("Bash", { command: "ruby x.rb" }, {});
    expect(!refused.allow && refused.message).toMatch(/pdf:fill skill/);
    expect(t.ledger.eventsSince(0, "permission.denied").at(-1)!.payload).toMatchObject({ skill: "pdf:fill", agent: "w1" });
    // The orchestrator is not under the worker's skill.
    expect((await t.orchestrator.options.canUseTool!("Bash", { command: "python3 x.py" }, {})).allow).toBe(false);
    // A worker's command that the sandbox hid is noted as the orchestrator's are, with the worker named.
    // Only where the sandbox can run: its paths are POSIX, and native Windows never has one (SANDBOX_HOST).
    if (!SANDBOX_HOST) return;
    const hidden = path.join(homedir(), ".claude", "plugins", "data", "pdf", "p.py");
    expect(w.bashResult(`cat ${hidden}`, `cat: ${hidden}: No such file or directory`)).toContain("may exist");
    expect(t.ledger.eventsSince(0, "sandbox.hidden_read").at(-1)!.payload).toMatchObject({ path: hidden, agent: "w1" });
  });

  it("closes worker sessions on stop", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await t.supervisor.stop();
    expect(t.workers()[0]!.closed).toBe(true);
  });
});

describe("a starting daemon settles the worker rows an earlier daemon left claiming a live session (#274)", () => {
  /** A project with a real worktree for stream s1 (so reconcile at launch does not end its rows), a running task t1, and a queued w1 there. */
  function world() {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => {});
    mkdirSync(worktreesRoot(repo), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "feat/s1", path.join(worktreesRoot(repo), "s1"));
    const place = realpathSync.native(path.join(worktreesRoot(repo), "s1"));
    const { ledger } = project;
    ledger.addTask({ id: "t1", title: "Build the lexer", status: "running", owner_agent: "old" });
    ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
    const start = async (serveWorker?: () => Promise<never>) => {
      const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 60_000, pluginDir: path.resolve("plugin"), approvalWaitMs: 50, approvalPollMs: 10, ...(serveWorker ? { serveWorker } : {}) });
      await supervisor.start();
      await settle();
      return supervisor;
    };
    return { repo, project, ledger, runner, place, start };
  }

  /** `old` left `status` in s1 on t1, as a daemon killed after its pool marked the row running leaves it. */
  async function leftBehind(status: "running" | "blocked", pid?: number) {
    const w = world();
    const { ledger, place } = w;
    ledger.registerAgent({ id: "old", role: "worker", task_id: "t1", worktree_path: place, session_id: "s-old", status, ...(pid ? { pid } : {}) });
    // What the pool logs with the row marked running (the next test shows it); no worker.started: the daemon died before it.
    ledger.logEvent(WORKER_STARTING, { agent: "old", session: "s-old" }, "supervisor");
    ledger.ensureSession("s-old");
    // As src/models/record.ts marks a worker's session row: its pool's to end, not the orchestrator restart's.
    ledger.db.prepare("UPDATE sessions SET role = 'worker', agent_id = 'old' WHERE id = 's-old'").run();
    return { ledger, supervisor: await w.start(), place };
  }

  it("guard: marks a worker's row as its pool's in the same transaction that marks it running, before the start can be killed", async () => {
    const w = world();
    // Whether a transaction is open as the marker is logged: no kill can come between it and the row's update.
    const inTransaction: boolean[] = [];
    const log = w.ledger.logEvent.bind(w.ledger);
    w.ledger.logEvent = ((kind: string, ...rest: unknown[]) => {
      if (kind === WORKER_STARTING) inTransaction.push(w.ledger.db.inTransaction);
      return (log as (...a: unknown[]) => unknown)(kind, ...rest);
    }) as typeof w.ledger.logEvent;
    // The socket never comes up: the start is caught after the row is marked, where a kill leaves it.
    const supervisor = await w.start(() => new Promise<never>(() => {}));
    void supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." }).catch(() => {});
    await settle();
    const row = w.ledger.getAgent("w1")!;
    expect(row).toMatchObject({ status: "running", session_id: expect.any(String) });
    expect(w.ledger.listEvents({ kind: WORKER_STARTING }).map((e) => e.payload)).toEqual([{ agent: "w1", session: row.session_id, place: row.worktree_path }]);
    expect(inTransaction).toEqual([true]);
    expect(w.ledger.listEvents({ kind: "worker.started" })).toEqual([]);
  });

  for (const status of ["running", "blocked"] as const) {
    it(`ends a ${status} row its pool does not hold, records why, offers its task again, and lets a new agent start in that place`, async () => {
      const t = await leftBehind(status);
      expect(t.ledger.getAgent("old")).toMatchObject({ status: "abandoned", last_summary: `Interrupted by Orchid restarting: ${LOST_REASON}.` });
      expect(t.ledger.listEvents({ kind: "worker.ended" }).map((e) => e.payload)).toEqual([expect.objectContaining({ agent: "old", ok: false, error: LOST_REASON, was: status })]);
      expect(t.ledger.getSession("s-old")).toMatchObject({ end_reason: "crash", ended_at: expect.any(String) });
      expect(t.ledger.getTask("t1")).toMatchObject({ status: "paused", owner_agent: null });
      // The one-agent-per-place check no longer counts it.
      await expect(t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." })).resolves.toMatchObject({ agent: "w1" });
    });
  }

  it("keeps the merge of a stream back whose task was finished as the earlier daemon stopped, until the new orchestrator's first turn ends (#710)", async () => {
    const w = world();
    w.ledger.addStream({ id: "s1", display_name: "s1", lane: "feature" });
    w.ledger.addTask({ id: "t2", title: "Page", status: "done", stream_id: "s1" });
    noteUnread(w.ledger, "t2", "s-gone");
    let read!: () => void;
    w.runner.script = () => new Promise<void>((r) => (read = r));
    await w.start();
    expect(reviewHold(w.ledger, "s1")?.why).toContain("has not read the result of t2");
    read();
    await settle();
    expect(reviewHold(w.ledger, "s1")).toBeUndefined();
  });

  it("leaves a running row whose recorded process is alive, and its place stays taken", async () => {
    const t = await leftBehind("running", process.pid);
    expect(t.ledger.getAgent("old")).toMatchObject({ status: "running" });
    expect(t.ledger.getSession("s-old")?.ended_at).toBeNull();
    expect(t.ledger.getTask("t1")).toMatchObject({ status: "running", owner_agent: "old" });
    expect(t.ledger.listEvents({ kind: "worker.ended" })).toEqual([]);
    await expect(t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." })).rejects.toThrow(/old is running in/);
  });

  it("a start held after its row is marked, then a new supervisor on the project: the row is settled and its task offered again (#274 end to end)", async () => {
    const w = world();
    w.ledger.registerAgent({ id: "w2", role: "worker", task_id: "t1", worktree_path: w.place, status: "queued" });
    w.ledger.updateTask("t1", { owner_agent: "w2" });
    // The first daemon's start never gets past its socket; it is never stopped, as a kill leaves it.
    const first = await w.start(() => new Promise<never>(() => {}));
    void first.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." }).catch(() => {});
    await settle();
    expect(w.ledger.getAgent("w2")).toMatchObject({ status: "running" });
    await w.start();
    expect(w.ledger.getAgent("w2")).toMatchObject({ status: "abandoned", last_summary: `Interrupted by Orchid restarting: ${LOST_REASON}.` });
    expect(w.ledger.getTask("t1")).toMatchObject({ status: "paused", owner_agent: null });
  });

  it("guard: leaves a worker row an unsupervised owner session's subagent took through the subagent-start hook: its subagent still runs", async () => {
    const w = world();
    const ctx = { project: w.project, config: DEFAULT_CONFIG, env: {} };
    w.ledger.updateTask("t1", { owner_agent: "w1" });
    await HANDLERS["pre-tool-use"]({ cwd: w.repo, tool_name: "Agent", tool_input: { prompt: "[orchid:w1] Build the lexer." } }, ctx);
    await HANDLERS["subagent-start"]({ cwd: w.repo, agent_id: "sub-1", agent_type: "general-purpose" }, ctx);
    expect(w.ledger.getAgent("w1")).toMatchObject({ status: "running", session_id: "sub-1" });
    await w.start();
    expect(w.ledger.getAgent("w1")).toMatchObject({ status: "running", session_id: "sub-1" });
    expect(w.ledger.getTask("t1")).toMatchObject({ status: "running", owner_agent: "w1" });
    expect(w.ledger.listEvents({ kind: "worker.ended" })).toEqual([]);
  });

  it("classifies every agent status: a new one does not compile until it says whether it claims a live session", () => {
    expect(Object.keys(AGENT_STATUS_HOLDS_SESSION).sort()).toEqual([...AGENT_STATUSES].sort());
    expect(AGENT_STATUSES.filter((s) => AGENT_STATUS_HOLDS_SESSION[s])).toEqual(["running", "blocked"]);
  });
});
