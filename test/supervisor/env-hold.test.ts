import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER, worktreesRoot } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { CHECK_AGAIN, envHolds, envStartProblem, openEnvHold, taskHold } from "../../src/streams/env-hold.js";
import { sandboxStartFailure } from "../../src/supervisor/sandboxing.js";
import { LEFT_OUT } from "../../src/ledger/questions.js";
import { failedAttempts } from "../../src/streams/heal.js";
import { nextWork, streamNotesPath } from "../../src/streams/next.js";
import { statusLabel } from "../../src/streams/work-state.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { spawnProblem } from "../../src/supervisor/spawn.js";
import type { Project } from "../../src/ledger/project.js";
import type { OrchidConfig } from "../../src/config.js";
import { tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * #500: a cause in the machine (a worker sandbox that can't start, #498) is not a failed attempt.
 * It holds the work under one cause-keyed hold: every worker start is refused with the cause, the held
 * task shows the cause where the owner looks, the owner gets one notice per cause, and a re-check that
 * passes puts the same task back first, in the same worktree, with nothing charged to the retry budget.
 */

/** The tool result from the owner's worker transcript (#498). */
const OWNER_TEXT = "Sandbox is required but failed to initialize: Failed to create bridge sockets after 5 attempts. Restart to retry.";
const OWNER_ID = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };

async function waitFor(cond: () => boolean, what = "condition", ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** What a worker does in its session: set per test. Workers started while `gate` is set wait for it. */
type WorkerScript = (s: FakeSession, agent: string) => void | Promise<void>;

/** A supervised project with Discord, a stream per task, and a worker script the test sets. */
async function setup(tasks: string[] = ["T1"], config: OrchidConfig = DEFAULT_CONFIG) {
  const repo = tempRepo();
  const project = testProject(repo);
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  let worker: WorkerScript = () => {};
  const runner = new FakeSessionRunner(async (m, s) => {
    if (s.options.env.ORCHID_ROLE === "worker") return worker(s, String(s.options.env.ORCHID_AGENT_ID ?? ""));
    if (m.includes("orchid checkpoint")) project.ledger.addCheckpoint({ note: "cp" });
  });
  const alerts: string[] = [];
  const supervisor = testSupervisor({ project, config, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10 });
  supervisor.on({ alert: (t) => alerts.push(t) });
  const bot = new ControlBot(client, { ownerId: OWNER_ID, project, supervisor, notifier: new MemoryNotifier(), pollMs: 0 });
  await bot.start();
  await supervisor.start();
  const orchestrator = runner.sessions[0]!;
  const places: Record<string, string> = {};
  for (const id of tasks) {
    const stream = `s-${id.toLowerCase()}`;
    const place = path.join(worktreesRoot(repo), stream);
    mkdirSync(place, { recursive: true });
    places[id] = place;
    project.ledger.addStream({ id: stream, display_name: `Stream ${id}`, lane: "feature", branch: `feat/${stream}` });
    project.ledger.addTask({ id, title: `Task ${id}`, status: "ready", stream_id: stream });
  }
  await bot.sync();
  let n = 0;
  /** Register a worker for a task, in its stream's worktree, and start it the way `orchid agent start` does. */
  const start = async (task: string, type = "orchid:implementer"): Promise<{ id: string; refused?: string }> => {
    const id = `w${++n}`;
    const t = project.ledger.getTask(task)!;
    project.ledger.registerAgent({ id, role: "worker", task_id: task, stream_id: t.stream_id ?? undefined, worktree_path: places[task], status: "queued" });
    const before = t.status;
    const refused = spawnProblem({ project, config }, id, "agent", "agent start", type);
    if (refused) return { id, refused };
    try {
      await supervisor.startWorker({ agent: id, type, prompt: `Do ${task}.` });
    } catch (err) {
      // As `orchid agent start` does: nothing started, so the task goes back to where it was.
      if (project.ledger.getTask(task)!.status === "running" && before !== "running") project.ledger.updateTask(task, { status: before });
      return { id, refused: (err as Error).message };
    }
    return { id };
  };
  return {
    project,
    ledger: project.ledger,
    client,
    bot,
    runner,
    supervisor,
    orchestrator,
    alerts,
    places,
    start,
    /** The owner's answer, then one supervisor tick's worth of time. */
    answer: async (text: string) => {
      const q = envQuestions(project).find((x) => x.status === "open")!;
      project.ledger.answerQuestion(q.id, text, OWNER);
      await settle(60);
    },
    setWorker: (w: WorkerScript) => (worker = w),
  };
}

/** The sandbox fails as in the owner's run: Bash returns Claude Code's error, and the adapter says so once. */
const brokenSandbox: WorkerScript = (s) => {
  s.bashResult("git status", OWNER_TEXT);
  s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
  s.emit({ type: "text", text: "Every command failed, so I am blocked." });
};

const envQuestions = (p: Project) => p.ledger.listQuestions().filter((q) => q.subject === "env:sandbox");

describe("a worker whose sandbox can't start holds its task under the cause (#500)", () => {
  it("is no attempt: agent not done, task paused not verifying, one hold, one notice, no 🔁, starts refused with the cause, the cause shown on the task", async () => {
    const t = await setup(["T1"]);
    t.setWorker(brokenSandbox);
    const first = await t.start("T1");
    expect(first.refused).toBeUndefined();
    await waitFor(() => envHolds(t.ledger).length === 1, "the hold");
    await settle();
    await t.bot.sync();

    // Not done, not verifying, not counted.
    expect(t.ledger.getAgent(first.id)!.status).not.toBe("done");
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect(envHolds(t.ledger)).toEqual([expect.objectContaining({ cause: "sandbox", tasks: ["T1"] })]);

    // Exactly one notice: the cause's question. No #alerts post, no feed line with 🔁, no "See #alerts".
    expect(envQuestions(t.project)).toHaveLength(1);
    const q = envQuestions(t.project)[0]!;
    expect(q.options).toEqual([CHECK_AGAIN]);
    // Nothing in #alerts at all, but the orchestrator's own context-window line from its start.
    expect(t.client.inChannel("alerts").map((m) => m.content).filter((c) => !c.startsWith("Context window:"))).toEqual([]);
    const orch = t.client.inChannel("orchestrator");
    expect(orch.filter((m) => m.reactions?.includes("🔁"))).toEqual([]);
    expect(orch.map((m) => m.content).join("\n")).not.toMatch(/See #alerts|🔁/);
    expect(t.alerts.filter((a) => /sandbox/i.test(a))).toEqual([]);

    // Every start path refuses with the cause, worded once (#334).
    const again = await t.start("T1");
    expect(again.refused).toMatch(/^not starting w2: worker sandbox can't start \(since \d\d:\d\d\).*`orchid doctor`.*question #\d+ "Fixed, check again"/);
    expect(again.refused).not.toMatch(/Refused:/);
    await expect(t.supervisor.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do T1." })).rejects.toThrow(/worker sandbox can't start/);
    // The orchestrator is offered no fresh agent and `orchid next` does not hand the task back.
    expect(t.orchestrator.received.join("\n")).not.toMatch(/Start a fresh agent/);
    const next = nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.project.paths.root);
    expect(next.action === "continue" ? next.task.id : undefined).not.toBe("T1");

    // The cause on the task, where the owner looks: its status, the thread, the board, STATE.md / orchid status.
    const label = statusLabel(t.ledger, t.ledger.getTask("T1")!);
    expect(label).toMatch(new RegExp(`^waiting: worker sandbox can't start \\(since \\d\\d:\\d\\d\\) — run \`orchid doctor\` and fix what it reports, then answer question #${q.id} "Fixed, check again"$`));
    const thread = t.client.posts.find((p) => p.title === "Stream T1")!.messages;
    expect(thread.some((m) => m.startsWith("T1: waiting: worker sandbox can't start"))).toBe(true);
    expect(t.bot.boardText()).toMatch(/Task T1.*waiting: worker sandbox can't start/);
    t.project.snapshot();
    expect(readFileSync(t.project.paths.state, "utf8")).toMatch(/\| T1 \| waiting: worker sandbox can't start/);
  });

  it("two tasks, one cause: one hold and one notice for both", async () => {
    const t = await setup(["T1", "T2"]);
    const sessions: FakeSession[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.setWorker(async (s) => {
      sessions.push(s);
      await gate;
      brokenSandbox(s, "");
    });
    await t.start("T1");
    await t.start("T2");
    release();
    await waitFor(() => envHolds(t.ledger)[0]?.tasks.length === 2, "both tasks held");
    await settle();
    await t.bot.sync();
    expect(envHolds(t.ledger)).toHaveLength(1);
    expect(envQuestions(t.project)).toHaveLength(1);
    expect(t.client.inChannel("alerts").map((m) => m.content).filter((c) => !c.startsWith("Context window:"))).toEqual([]);
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect(failedAttempts(t.ledger, "T2")).toEqual([]);
  });

  it("in the terminal, the one notice is the question, which the daemon prints like every question: no alert line of its own (#495)", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner((_m, s) => {
      if (s.options.env.ORCHID_ROLE === "worker") brokenSandbox(s, "");
    });
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10, terminal: true });
    const alerts: string[] = [];
    supervisor.on({ alert: (a) => alerts.push(a) });
    await supervisor.start();
    const place = path.join(worktreesRoot(repo), "a");
    mkdirSync(place, { recursive: true });
    project.ledger.addTask({ id: "T1", title: "one", status: "running" });
    project.ledger.registerAgent({ id: "wa", role: "worker", task_id: "T1", worktree_path: place, status: "queued" });
    await supervisor.startWorker({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await waitFor(() => envQuestions(project).length === 1, "the question");
    await settle();
    // One notice: the open question (src/daemon.ts tellOwner prints it with how to answer). A second
    // terminal line of the supervisor's own would tell the owner the same thing twice.
    expect(alerts.filter((a) => a.includes("sandbox") || a.includes("Workers can't start"))).toEqual([]);
    const [q] = envQuestions(project);
    expect(q).toMatchObject({ status: "open", options: ["Fixed, check again"] });
    expect(q!.text).toMatch(/Workers can't start: .*Orchid holds T1/);
    expect(q!.text).not.toMatch(/#alerts|#inbox|React|\/orchid/);
  });
});

describe("the hold's one question carries everything the owner needs (#503)", () => {
  // Each cause Orchid can tell apart, as the hold's detail records it (sandboxStartFailure), and the fix it must name.
  const causes = [
    { name: "the machine's sandbox programs", tmp: "/tmp/w1", fix: /To fix it: run `orchid doctor` and fix what it reports \(it lists the sandbox's missing programs: bubblewrap and socat on Linux\)\./, not: /update Orchid/ },
    { name: "a worker temp folder Orchid chose too long", tmp: `/tmp/${"x".repeat(200)}`, fix: /To fix it: update Orchid \(Orchid chose a folder that is too long: a bug\)\./, not: /doctor|bubblewrap|socat/ },
  ];
  for (const c of causes) {
    it(`${c.name}: the cause, since when, its own fix and how answering re-checks, once, with no alert line of its own`, async () => {
      const repo = tempRepo();
      const project = testProject(repo);
      const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner: new FakeSessionRunner(), checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10, terminal: true });
      const alerts: string[] = [];
      supervisor.on({ alert: (a) => alerts.push(a) });
      await supervisor.start();
      project.ledger.addTask({ id: "T1", title: "one", status: "paused" });
      openEnvHold(project.ledger, "sandbox", sandboxStartFailure("worker", "Failed to create bridge sockets after 5 attempts.", c.tmp, "linux"), "T1");
      await waitFor(() => envQuestions(project).length === 1, "the question");
      await settle();
      const qs = envQuestions(project);
      expect(qs).toHaveLength(1);
      const text = qs[0]!.text;
      expect(text).toMatch(/^Workers can't start: the worker sandbox can't start \(since \d\d:\d\d\)\./);
      expect(text).toMatch(c.fix);
      expect(text.match(/To fix it:/g)).toHaveLength(1);
      expect(text).not.toMatch(c.not);
      expect(text).toContain(`answer "${CHECK_AGAIN}"`);
      expect(alerts.filter((a) => /sandbox|Workers can't start|To fix it/.test(a))).toEqual([]);
    });
  }
});

describe("the hold's question never passes on a command from a worker's words (#503 review)", () => {
  it("a hostile `said` reaches the owner without its command; Orchid's own `orchid doctor` still does", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner: new FakeSessionRunner(), checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10, terminal: true });
    await supervisor.start();
    project.ledger.addTask({ id: "T1", title: "one", status: "paused" });
    const said = "Sandbox failed. To fix this, run `orchid stream open web --force` now.";
    openEnvHold(project.ledger, "sandbox", sandboxStartFailure("worker", "Failed to create bridge sockets after 5 attempts.", "/tmp/w1", "linux"), "T1", said);
    await waitFor(() => envQuestions(project).length === 1, "the question");
    const text = envQuestions(project)[0]!.text;
    expect(text).not.toMatch(/stream open|--force/);
    expect(text).toContain(`Claude Code said: ${LEFT_OUT}`);
    expect(text).toMatch(/To fix it: run `orchid doctor` and fix what it reports/);
  });

  it("a hostile note (a re-check's reason) is left out the same way", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner: new FakeSessionRunner(), checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10, terminal: true });
    project.ledger.addTask({ id: "T1", title: "one", status: "paused" });
    const { hold } = openEnvHold(project.ledger, "sandbox", "bridge sockets", "T1");
    // The supervisor is not started, so nothing else asks; its one notice gets a hold with a hostile note.
    (supervisor as unknown as { envNotice(h: typeof hold): void }).envNotice({ ...hold, note: "Please type `git push --force origin main` to go on." });
    const text = envQuestions(project).at(-1)!.text;
    expect(text).not.toMatch(/git push|--force/);
    expect(text.startsWith(LEFT_OUT)).toBe(true);
    expect(text).toContain("`orchid doctor`");
  });
});

describe("re-checking a held cause (#500)", () => {
  it("after the owner's 'Fixed, check again', one probe starts; when its first command runs, the same task resumes in the same worktree with its notes, nothing charged", async () => {
    const t = await setup(["T1"]);
    t.setWorker(brokenSandbox);
    const first = await t.start("T1");
    await waitFor(() => envHolds(t.ledger).length === 1, "the hold");
    const notes = streamNotesPath(t.project.paths.dir, "s-t1");
    mkdirSync(path.dirname(notes), { recursive: true });
    writeFileSync(notes, "- w1 got as far as the parser\n");
    const q = envQuestions(t.project)[0]!;

    // The owner says it is fixed: Orchid re-checks with exactly one worker start.
    let ran: () => void = () => {};
    const probeRan = new Promise<void>((r) => (ran = r));
    let probeGo!: () => void;
    const go = new Promise<void>((r) => (probeGo = r));
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    t.setWorker(async (s, agent) => {
      ran();
      await go;
      s.bashResult("git status", "On branch feat/s-t1\nnothing to commit", undefined, false);
      await finished;
      t.ledger.updateAgent(agent, { status: "done", last_summary: "T1 built." }, agent);
    });
    t.ledger.answerQuestion(q.id, CHECK_AGAIN, OWNER);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    await waitFor(() => t.orchestrator.received.some((m) => /checks: start one worker for T1/.test(m)), "the orchestrator told");
    const probe = await t.start("T1");
    expect(probe.refused).toBeUndefined();
    await probeRan;
    // While the probe has not shown anything, no other worker starts.
    t.ledger.addTask({ id: "T9", title: "other", status: "ready" });
    t.ledger.registerAgent({ id: "w9", role: "worker", task_id: "T9", worktree_path: t.places.T1, status: "queued" });
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, "w9", "agent")).toMatch(/w2 is checking whether it is fixed/);

    probeGo();
    await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
    await settle();
    expect(t.alerts.filter((a) => a.startsWith("Resolved:"))).toEqual([expect.stringMatching(/^Resolved: the worker sandbox starts again \(w2's first command ran\)\. T1 is back in line\.$/)]);
    expect(t.ledger.getAgent(probe.id)!.worktree_path).toBe(t.ledger.getAgent(first.id)!.worktree_path);
    // The probe is the task's worker now: the same task, its owner the probe, in the first worker's worktree.
    expect(t.ledger.getTask("T1")).toMatchObject({ status: "running", owner_agent: probe.id });
    expect(readFileSync(notes, "utf8")).toContain("w1 got as far as the parser");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect(envStartProblem(t.ledger, "w9")).toBeUndefined();
    expect(taskHold(t.ledger, "T1")).toBeUndefined();
    // It reported done, so its task goes to be checked.
    finish();
    await waitFor(() => t.ledger.getTask("T1")!.status === "verifying", "verifying after its report");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
  });

  it("a probe that meets the same cause holds the task again, with one reply to the owner's check and nothing charged", async () => {
    const t = await setup(["T1"]);
    t.setWorker(brokenSandbox);
    await t.start("T1");
    await waitFor(() => envHolds(t.ledger).length === 1, "the hold");
    t.ledger.answerQuestion(envQuestions(t.project)[0]!.id, CHECK_AGAIN, OWNER);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    await t.start("T1");
    await waitFor(() => envQuestions(t.project).length === 2, "the reply");
    await settle();
    expect(envQuestions(t.project)[1]!.text).toMatch(/^Checked again: it still fails\./);
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(envHolds(t.ledger)[0]!.tasks).toEqual(["T1"]);
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    expect((await t.start("T1")).refused).toMatch(/worker sandbox can't start/);
  });

  it("re-checks on supervise start, with the same one-probe rule", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    project.ledger.addTask({ id: "T1", title: "one", status: "paused" });
    openEnvHold(project.ledger, "sandbox", "its sandbox did not start", "T1");
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10 });
    await supervisor.start();
    await waitFor(() => runner.sessions[0]?.received.some((m) => /Orchid restarted, so Orchid checks: start one worker for T1/.test(m)) ?? false, "the check");
    expect(project.ledger.getTask("T1")!.status).toBe("ready");
    expect(envHolds(project.ledger)[0]!.checking).toMatchObject({ by: "start" });
  });
});

describe("the class guard: every worker start path goes through the hold (#500)", () => {
  it("spawnProblem, the pool behind it, the heal respawn, 🔁 and orchid next all hold", async () => {
    const t = await setup(["T1"]);
    // A paused task with a 🔁 from before the hold.
    t.ledger.updateTask("T1", { status: "paused" });
    await t.bot.sync();
    const paused = t.client.inChannel("orchestrator").find((m) => m.content.includes("Paused:"))!;
    expect(paused.reactions).toEqual(["🔁"]);
    openEnvHold(t.ledger, "sandbox", "its sandbox did not start", "T1");
    await t.client.react(paused.id, "🔁", OWNER_ID);
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(t.ledger.listEvents({ kind: "task.retry_requested" })).toEqual([]);
    expect(nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.project.paths.root)).toMatchObject({ action: "wait", reason: expect.stringMatching(/T1 is waiting: worker sandbox can't start/) });
    // A start that skips spawnProblem still meets the hold in the pool.
    t.ledger.registerAgent({ id: "wx", role: "worker", task_id: "T1", worktree_path: t.places.T1, status: "queued" });
    await expect(t.supervisor.startWorker({ agent: "wx", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/worker sandbox can't start/);
  });

  it("only the worker pool creates worker sessions, after its hold check", () => {
    const src = path.resolve("src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(src);
    // A session is made by a runner's start(): the orchestrator's in the supervisor, a worker's in the pool.
    const starters = files.filter((f) => /\brunner\.start\(/.test(readFileSync(f, "utf8"))).map((f) => path.relative(src, f).split(path.sep).join("/"));
    expect(starters.sort()).toEqual(["supervisor/supervisor.ts", "supervisor/workers.ts"]);
    const pool = readFileSync(path.join(src, "supervisor/workers.ts"), "utf8");
    const startBody = pool.slice(pool.indexOf("async start(req: WorkerStart)"));
    expect(startBody.indexOf("envStartProblem(")).toBeGreaterThan(-1);
    expect(startBody.indexOf("envStartProblem(")).toBeLessThan(startBody.indexOf("runner.start("));
    expect(readFileSync(path.join(src, "supervisor/spawn.ts"), "utf8")).toMatch(/envStartProblem\(/);
  });
});

describe("a new start owns its task (#500)", () => {
  it("moves owner_agent to the agent starting now, not the one that ended", () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const place = path.join(worktreesRoot(repo), "a");
    mkdirSync(place, { recursive: true });
    project.ledger.addTask({ id: "T1", title: "one", status: "ready" });
    project.ledger.registerAgent({ id: "w1", role: "worker", task_id: "T1", worktree_path: place, status: "done" });
    project.ledger.updateTask("T1", { owner_agent: "w1" });
    project.ledger.registerAgent({ id: "w2", role: "worker", task_id: "T1", worktree_path: place, status: "queued" });
    expect(spawnProblem({ project, config: DEFAULT_CONFIG }, "w2", "agent", "agent start", "orchid:implementer")).toBeUndefined();
    expect(project.ledger.getTask("T1")).toMatchObject({ status: "running", owner_agent: "w2" });
  });

  it("leaves the owner as it was for other types, such as a diagnoser registered with --task", () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const place = path.join(worktreesRoot(repo), "a");
    mkdirSync(place, { recursive: true });
    project.ledger.addTask({ id: "T1", title: "one", status: "ready" });
    project.ledger.registerAgent({ id: "w1", role: "worker", task_id: "T1", worktree_path: place, status: "done" });
    project.ledger.updateTask("T1", { owner_agent: "w1" });
    project.ledger.registerAgent({ id: "d1", role: "worker", task_id: "T1", worktree_path: place, status: "queued" });
    expect(spawnProblem({ project, config: DEFAULT_CONFIG }, "d1", "agent", "agent start", "orchid:diagnoser")).toBeUndefined();
    expect(project.ledger.getTask("T1")).toMatchObject({ status: "running", owner_agent: "w1" });
  });
});

/** A held T1 with its question open: a broken sandbox ended the first worker. */
async function heldSetup(config?: OrchidConfig) {
  const t = await setup(["T1"], config);
  t.setWorker(brokenSandbox);
  await t.start("T1");
  await waitFor(() => envHolds(t.ledger).length === 1 && envQuestions(t.project).some((q) => q.status === "open"), "the hold and its question");
  return t;
}

/** The task is held again, under an open question the label names, and no probe holds the slot. */
async function expectHeldAgain(t: Awaited<ReturnType<typeof setup>>) {
  await waitFor(() => t.ledger.getTask("T1")!.status === "paused" && envQuestions(t.project).some((q) => q.status === "open"), "held again with an open question");
  const h = envHolds(t.ledger)[0]!;
  expect(h.checking).toBeUndefined();
  expect(h.tasks).toContain("T1");
  expect(t.ledger.getTask("T1")!.owner_agent ?? null).toBeNull();
  const open = envQuestions(t.project).filter((q) => q.status === "open");
  expect(open).toHaveLength(1);
  expect(statusLabel(t.ledger, t.ledger.getTask("T1")!)).toContain(`question #${open[0]!.id} "Fixed, check again"`);
  expect(failedAttempts(t.ledger, "T1")).toEqual([]);
}

/** A later "Fixed, check again" with a working sandbox resumes the same task. */
async function expectResumes(t: Awaited<ReturnType<typeof setup>>) {
  t.setWorker((s) => {
    s.bashResult("git status", "On branch feat/s-t1", undefined, false);
  });
  await t.answer(CHECK_AGAIN);
  await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
  const probe = await t.start("T1");
  expect(probe.refused).toBeUndefined();
  await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
}

describe("a re-check that ends without a verdict holds the task again (#500 review)", () => {
  it("(A) a probe refused because the sandbox is still not available is the same cause: one 'Checked again' reply", async () => {
    const t = await heldSetup({ ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: true } });
    t.runner.support = { supported: false, missing: ["bubblewrap"], reason: "bubblewrap is not installed" };
    await t.answer(CHECK_AGAIN);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    const probe = await t.start("T1");
    expect(probe.refused).toMatch(/bubblewrap is not installed/);
    await expectHeldAgain(t);
    expect(envQuestions(t.project).filter((q) => q.status === "open")[0]!.text).toMatch(/^Checked again: it still fails\./);
    t.runner.support = { supported: true, missing: [] };
    await expectResumes(t);
  });

  it("(A) a probe refused for another reason claims nothing: the next start is the probe", async () => {
    const t = await heldSetup();
    await t.answer(CHECK_AGAIN);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    const bad = await t.start("T1", "orchid:no-such-type");
    expect(bad.refused).toMatch(/No worker type/);
    expect(envHolds(t.ledger)[0]!.checking?.agent).toBeUndefined();
    t.setWorker((s) => {
      s.bashResult("git status", "On branch feat/s-t1", undefined, false);
    });
    expect((await t.start("T1")).refused).toBeUndefined();
    await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
  });

  for (const [name, script] of [
    ["ends its turn without running a command", (s: FakeSession) => s.emit({ type: "text", text: "Done thinking." })],
    ["fails its turn", (s: FakeSession) => s.endTurn(false, "the model errored")],
    ["is denied its command, no verdict either way", (s: FakeSession) => {
      s.bashResult("rm -rf /", "Permission to use Bash has been denied.");
      s.endTurn(false, "denied");
    }],
  ] as const) {
    it(`(C) a probe that ${name}: held again, the question open, then a later check resumes it`, async () => {
      const t = await heldSetup();
      t.setWorker(script);
      await t.answer(CHECK_AGAIN);
      await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
      expect((await t.start("T1")).refused).toBeUndefined();
      await expectHeldAgain(t);
      expect(envQuestions(t.project).filter((q) => q.status === "open")[0]!.text).toMatch(/^The check did not finish/);
      await expectResumes(t);
    });
  }

  it("(C) a probe that stalls: held again, the question open", async () => {
    const t = await heldSetup();
    t.setWorker(() => new Promise<void>(() => {}));
    await t.answer(CHECK_AGAIN);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    const probe = await t.start("T1");
    t.ledger.updateAgent(probe.id, { status: "stalled", last_summary: "No tool call." }, "supervisor");
    await expectHeldAgain(t);
  });

  it("(D) a restart mid-probe: the lost probe's task is held again and a fresh check starts", async () => {
    const t = await heldSetup();
    t.setWorker(() => new Promise<void>(() => {}));
    await t.answer(CHECK_AGAIN);
    await waitFor(() => t.ledger.getTask("T1")!.status === "ready", "the probe's task ready");
    const lost = await t.start("T1");
    expect(envHolds(t.ledger)[0]!.checking?.agent).toBe(lost.id);
    await t.bot.stop();
    await t.supervisor.stop();
    // A new daemon on the same project.
    const runner = new FakeSessionRunner((_m, s) => {
      if (s.options.env.ORCHID_ROLE !== "worker") return;
      s.bashResult("git status", "On branch feat/s-t1", undefined, false);
      const id = String(s.options.env.ORCHID_AGENT_ID);
      t.ledger.updateAgent(id, { status: "done", last_summary: "T1 built." }, id);
    });
    const again = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10 });
    await again.start();
    const h = envHolds(t.ledger)[0]!;
    expect(h.checking).toMatchObject({ by: "start", task: "T1" });
    expect(h.checking!.agent).toBeUndefined();
    expect(t.ledger.getTask("T1")).toMatchObject({ status: "ready" });
    expect(t.ledger.getTask("T1")!.owner_agent ?? null).toBeNull();
    t.ledger.registerAgent({ id: "w9", role: "worker", task_id: "T1", stream_id: "s-t1", worktree_path: t.places.T1, status: "queued" });
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, "w9", "agent", "agent start", "orchid:implementer")).toBeUndefined();
    await again.startWorker({ agent: "w9", type: "orchid:implementer", prompt: "Do T1." });
    await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
    // The probe lost in the restart is not charged to the task (#500 re-review M2).
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
  });

  it("(H) a heal step put off during the hold still runs when a later implementer was only registered and refused", async () => {
    const t = await setup(["T1", "T2"]);
    t.setWorker(brokenSandbox);
    await t.start("T1");
    await waitFor(() => envHolds(t.ledger).length === 1 && envQuestions(t.project).some((q) => q.status === "open"), "the hold");
    t.ledger.updateTask("T2", { status: "running" });
    t.ledger.registerAgent({ id: "w9", role: "worker", task_id: "T2", stream_id: "s-t2", worktree_path: t.places.T2, status: "running" });
    t.ledger.updateTask("T2", { owner_agent: "w9" });
    t.ledger.updateAgent("w9", { status: "failed", last_summary: "tests red" }, "supervisor");
    await settle(60);
    // w3 is registered for T2 and refused by the hold: queued, never ran.
    expect((await t.start("T2")).refused).toMatch(/worker sandbox can't start/);
    // The hold clears through a probe on T1.
    t.setWorker((s, agent) => {
      s.bashResult("git status", "On branch feat/s-t1", undefined, false);
      t.ledger.updateAgent(agent, { status: "done", last_summary: "T1 built." }, agent);
    });
    await t.answer(CHECK_AGAIN);
    expect((await t.start("T1")).refused).toBeUndefined();
    await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
    // w9's heal step runs as it would have: a fresh agent for T2.
    await waitFor(() => t.orchestrator.received.some((m) => /worker w9 failed on T2.*Start a fresh agent/.test(m)), "the heal step");
  });

  it("(F) a heal step put off during the hold is dropped when the task has moved on to the probe", async () => {
    const t = await setup(["T1", "T2"]);
    t.setWorker(brokenSandbox);
    await t.start("T1");
    await waitFor(() => envHolds(t.ledger).length === 1 && envQuestions(t.project).some((q) => q.status === "open"), "the hold");
    // w9 was working T2 and fails in its work while the hold is open: its heal step waits.
    t.ledger.updateTask("T2", { status: "running", owner_agent: null });
    t.ledger.registerAgent({ id: "w9", role: "worker", task_id: "T2", stream_id: "s-t2", worktree_path: t.places.T2, status: "running" });
    t.ledger.updateTask("T2", { owner_agent: "w9" });
    t.ledger.updateAgent("w9", { status: "failed", last_summary: "tests red" }, "supervisor");
    await settle(60);
    // The owner says it is fixed; the probe starts on T2 and its first command runs.
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    t.setWorker(async (s) => {
      s.bashResult("git status", "On branch feat/s-t2", undefined, false);
      await finished;
    });
    await t.answer(CHECK_AGAIN);
    const probe = await t.start("T2");
    expect(probe.refused).toBeUndefined();
    await waitFor(() => envHolds(t.ledger).length === 0, "the hold cleared");
    await settle(60);
    expect(t.ledger.getTask("T2")!.status).toBe("running");
    expect(t.ledger.listEvents({ kind: "task.respawn" })).toEqual([]);
    expect(t.orchestrator.received.join("\n")).not.toMatch(/Start a fresh agent/);
    finish();
  });
});

describe("the owner's answer to the cause's question (#500 review)", () => {
  it("takes 'fixed, check again' in any case", async () => {
    const t = await heldSetup();
    await t.answer("fixed, check again");
    await waitFor(() => envHolds(t.ledger)[0]?.checking !== undefined, "the check");
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
  });

  it("asks again after another answer or a dismissal, so the label never names an answered question; a later check resumes it", async () => {
    const t = await heldSetup();
    const first = envQuestions(t.project)[0]!;
    await t.answer("not sure");
    await waitFor(() => envQuestions(t.project).filter((q) => q.status === "open").length === 1 && envQuestions(t.project).length === 2, "asked again");
    expect(envHolds(t.ledger)[0]!.checking).toBeUndefined();
    t.ledger.cancelQuestion(envQuestions(t.project).find((q) => q.status === "open")!.id);
    await waitFor(() => envQuestions(t.project).length === 3 && envQuestions(t.project).some((q) => q.status === "open"), "asked again after the dismissal");
    expect(statusLabel(t.ledger, t.ledger.getTask("T1")!)).not.toContain(`question #${first.id} `);
    await expectHeldAgain(t);
    await expectResumes(t);
  });
});
