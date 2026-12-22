import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OWNER, worktreesRoot, type SandboxPlan } from "../../src/authority/index.js";
import { setHostAllowed } from "../../src/authority/network.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { PUSH_WAIT_MS, SandboxStillWider, SessionLife } from "../../src/supervisor/session-start.js";
import { sdkOptions } from "../../src/supervisor/sdk.js";
import type { OrchestratorSession } from "../../src/supervisor/session.js";
import { tempRepo, testProject } from "../helpers.js";
import { startTwoWorkers } from "../real-sandbox.js";
import { testSupervisor } from "../test-supervisor.js";

// Other projects' workers share this user's temp root: one starting now, such as another test file's, would change a plan here.
vi.mock("../../src/authority/worker-tmp.js", async (real) => ({ ...(await real<typeof import("../../src/authority/worker-tmp.js")>()), otherWorkerTmps: () => [] }));

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/**
 * One rule in several places (#317, class 5): every Claude session Orchid starts, the orchestrator's
 * and each worker's, gets its options from one builder, so a feature wired into one is wired into all.
 */
describe("one way to start a session (#317)", () => {
  it("starts every session with the options sessionStartOptions builds", () => {
    const calls = files(SRC).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\brunner\.start\(\s*([A-Za-z_$][\w$]*)?/g)].map((m) => ({ file: rel(f), builder: m[1] })));
    // The orchestrator's start and the worker pool's: the guard is not vacuous.
    expect(calls.map((c) => c.file).sort()).toEqual(["supervisor/supervisor.ts", "supervisor/workers.ts"]);
    expect(calls.filter((c) => c.builder !== "sessionStartOptions")).toEqual([]);
  });

  it("gives no session the tools that reach the owner's other sessions, even allowed by name, and leaves it the rest (#602)", async () => {
    const config = { ...DEFAULT_CONFIG, allowedTools: ["SendMessage", "Read"] };
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project: testProject(tempRepo()), config, runner });
    const w = await startTwoWorkers(tempRepo(), config);
    try {
      await supervisor.start();
      for (const options of [runner.sessions[0]!.options, w.a.options]) {
        const off = sdkOptions(options).disallowedTools;
        expect(off).toEqual(["ListAgents", "SendMessage", "SendToProject", "SendToProjectContext", "Projects", "RemoteTrigger"]);
        expect(await options.canUseTool!("Read", { file_path: path.join(options.cwd, "README.md") }, {})).toEqual({ allow: true });
      }
    } finally {
      await supervisor.stop();
      await w.stop();
    }
  });

  it("builds every supervisor sandbox plan from sandboxInput, so each sees the loaded plugins", () => {
    // One sandboxPlan call (planSandbox's, which makes the secrets file first, #303), built from
    // sandboxInput; the orchestrator's plan, its refresh and each worker's all go through it.
    const calls = files(path.join(SRC, "supervisor")).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\bsandboxPlan\(\s*(\{\s*\.\.\.)?([A-Za-z_$][\w$]*)?/g)].map((m) => ({ file: rel(f), from: m[2] })));
    expect(calls).toEqual([{ file: "supervisor/sandboxing.ts", from: "sandboxInput" }]);
    const users = files(path.join(SRC, "supervisor")).filter((f) => /\b(planSandbox|prepareSandbox|workerSandbox)\(/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(users).toEqual(["supervisor/sandboxing.ts", "supervisor/supervisor.ts", "supervisor/workers.ts"]);
  });

  it("pushes one sandbox plan at a time, and counts it as the session's only once it is pushed", async () => {
    const plan = (...hosts: string[]) => ({ mode: "sandboxed", settings: { filesystem: { allowWrite: [], denyWrite: [], denyRead: [], allowRead: [] }, network: { allowedDomains: hosts } } }) as unknown as SandboxPlan;
    let now = plan("a.test");
    let broken = false;
    const life = new SessionLife({ role: "orchestrator", session: "s" }, now, () => {
      if (broken) throw new Error("no disk");
      return now;
    });
    const pushed: { land: () => void; fail: (e: Error) => void }[] = [];
    life.session = { updateSandbox: () => new Promise<void>((land, fail) => pushed.push({ land, fail })) } as unknown as OrchestratorSession;
    const tick = () => new Promise((r) => setImmediate(r));
    // Two commands while the push that takes the host back is on its way: one push, and both wait.
    now = plan();
    let ran = 0;
    const both = [life.refresh(), life.refresh()].map((p) => p.then(() => ran++));
    await tick();
    expect([pushed.length, ran, life.plan.settings!.network.allowedDomains]).toEqual([1, 0, ["a.test"]]);
    pushed[0]!.land();
    await Promise.all(both);
    expect([pushed.length, life.plan]).toEqual([1, now]);
    // Taking a host back fails: refused, and the next command tries again.
    now = plan("b.test");
    const opened = life.refresh();
    await tick();
    pushed[1]!.land();
    await opened;
    now = plan();
    const closed = life.refresh();
    await tick();
    pushed[2]!.fail(new Error("no answer"));
    await expect(closed).rejects.toBeInstanceOf(SandboxStillWider);
    const again = life.refresh();
    await tick();
    pushed[3]!.land();
    await again;
    expect(life.plan).toBe(now);
    // A push that gets no answer, even one that opens a host: refused, not waited for for good.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      now = plan("c.test");
      const silent = expect(life.refresh()).rejects.toBeInstanceOf(SandboxStillWider);
      await tick();
      await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
      await silent;
    } finally {
      vi.useRealTimers();
    }
    // It may have landed, so it is pushed again.
    const after = life.refresh();
    await tick();
    pushed[5]!.land();
    await after;
    expect(life.plan).toBe(now);
    // No plan can be made: refused, since the one in force may be too wide.
    broken = true;
    await expect(life.refresh()).rejects.toBeInstanceOf(SandboxStillWider);
  });

  // #331: what is kept up for a session is kept up for both kinds, in the one SessionLife every start takes.
  describe.each(["orchestrator", "worker"] as const)("the %s's session", (kind) => {
    const isWorker = (s: FakeSession) => s.options.env.ORCHID_ROLE === "worker";
    async function setup(version = "2.1.0") {
      const repo = tempRepo();
      const project = testProject(repo);
      const runner = new FakeSessionRunner((_m, s) => (isWorker(s) ? new Promise(() => {}) : undefined));
      const got = { version };
      const supervisor = testSupervisor({ project, config: { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" }, // Without pnpm the list is narrowed, so a sandboxed worker is held to it too (#598).
        workerBash: DEFAULT_CONFIG.workerBash.filter((p) => p !== "pnpm"), skillBash: ["ruby"] }, runner, idleCheckMs: 60_000, pluginDir: path.resolve("plugin"), claudeVersion: () => got.version });
      const place = path.join(worktreesRoot(repo), "s1");
      mkdirSync(place, { recursive: true });
      project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
      const worker = () => supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "x" });
      const start = async () => {
        await supervisor.start();
        if (kind === "worker") await worker();
        await new Promise((r) => setTimeout(r, 30));
        return runner.sessions.filter((s) => isWorker(s) === (kind === "worker")).at(-1)!;
      };
      return { project, supervisor, runner, worker, start, got };
    }
    const bash = (s: FakeSession, command = "git status") => s.options.canUseTool!("Bash", { command }, {});

    it("has its sandbox made again before each command: a host the owner allowed, and the plugins its own init loaded", async () => {
      const t = await setup();
      const plugin = path.join(homedir(), ".claude", "plugins", "cache", "o", kind, "1.0.0");
      mkdirSync(plugin, { recursive: true });
      const s = await t.start();
      expect(s.sandbox!.network.allowedDomains).toEqual([]);
      setHostAllowed(t.project.ledger, OWNER, "api.example.com", true);
      s.emit({ type: "init", sessionId: "x", loaded: { skills: [], plugins: [{ name: "p", path: plugin }], mcpServers: [], pluginErrors: [] } });
      await new Promise((r) => setTimeout(r, 30));
      await bash(s);
      expect(s.sandbox!.network.allowedDomains).toEqual(["api.example.com"]);
      expect(s.sandbox!.filesystem.allowRead).toContain(realpathSync(plugin));
      setHostAllowed(t.project.ledger, OWNER, "api.example.com", false);
      await bash(s);
      expect(s.sandbox!.network.allowedDomains).toEqual([]);
      await t.supervisor.stop();
    });

    it("runs no command while its sandbox may still allow a host the owner took back", async () => {
      const t = await setup();
      const s = await t.start();
      const { ledger } = t.project;
      const host = (allow: boolean) => setHostAllowed(ledger, OWNER, "api.example.com", allow);
      s.updateSandbox = () => Promise.reject(new Error("no answer"));
      // Opening a host fails: the sandbox is at most as wide as the owner allows, so commands run.
      host(true);
      expect((await bash(s)).allow).toBe(true);
      // That push may have landed all the same, so taking the host back must be pushed, though the last plan never had it.
      host(false);
      expect(await bash(s)).toMatchObject({ allow: false, message: expect.stringMatching(/Run it again/) });
      await t.supervisor.stop();
    });

    it("starts only on an allowed Claude Code version", async () => {
      const t = await setup();
      if (kind === "worker") await t.supervisor.start();
      t.got.version = "1.0.0";
      if (kind === "worker") await expect(t.worker()).rejects.toThrow(/older than the minimum 2\.0\.0/);
      else await t.supervisor.start();
      expect(t.runner.sessions.filter((s) => isWorker(s) === (kind === "worker"))).toEqual([]);
      await t.supervisor.stop();
    });

    it("leaves its skill behind when it ends", async () => {
      const t = await setup();
      const s = await t.start();
      s.useSkill("unknown-skill");
      expect((await bash(s, "ruby x.rb")).allow).toBe(true);
      if (kind === "worker") await t.supervisor.workers.stop("w1");
      else await t.supervisor.stop();
      t.project.ledger.updateAgent("w1", { status: "queued" });
      const next = await t.start();
      expect(next).not.toBe(s);
      expect((await bash(next, "ruby x.rb")).allow).toBe(false);
      await t.supervisor.stop();
    });

    it("says how to ask when the sandbox refuses a host", async () => {
      const t = await setup();
      const s = await t.start();
      const said = s.bashResult("npm i x", "npm error 403\n<sandbox_violations>\ndeny network-outbound api.example.com:443 (host is not on the allow list)\n</sandbox_violations>");
      expect(said).toContain('--type action --run "network allow api.example.com"');
      await t.supervisor.stop();
    });
  });
});
