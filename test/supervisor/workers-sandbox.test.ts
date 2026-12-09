import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { agentCacheDir, worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { orchestratorPlace } from "../../src/git/admin.js";
import { onPath } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentSocketPath, serveAgents, workerSocketPath, type AgentServer } from "../../src/daemon/rpc.js";
import { socketRoots } from "../../src/daemon/socket-path.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { prepareSandbox } from "../../src/supervisor/sandboxing.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { git, stubHome, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * Worker A's sandbox, as the pool starts it, run for real by @anthropic-ai/sandbox-runtime: the
 * library behind Claude Code's own sandbox (bubblewrap on Linux, Seatbelt on macOS). A's command
 * writes A's clone and its temp folder, and reaches A's socket; B's clone and B's socket are out of
 * reach at the OS level (#106). Skipped, with the reason, where the sandbox cannot run; with
 * VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 (CI on Linux and macOS) it fails instead, so it never goes
 * quiet. Not an ORCHID_ name: the suite clears those (test/global-setup.ts).
 */

type Runtime = typeof import("@anthropic-ai/sandbox-runtime");

function runtimeMissing(): string | undefined {
  if (process.platform === "linux") {
    // sandbox-runtime finds the nested files it must protect with ripgrep on Linux.
    const need = ["bwrap", "socat", "rg"].filter((p) => !onPath(p));
    return need.length ? `${need.join(", ")} not installed (Arch-based: pacman -S bubblewrap socat ripgrep; Ubuntu-based: apt install bubblewrap socat ripgrep)` : undefined;
  }
  if (process.platform === "darwin") return undefined;
  return `sandbox-runtime has no sandbox for ${process.platform} here; Windows runs agents in restricted mode or under WSL2`;
}

/** The plan's filesystem and network rules, as sandbox-runtime takes them (paths literal, never patterns). */
function runtimeConfig(s: SandboxSettings) {
  const lit = (ps: string[]) => ps.filter((p) => existsSync(p)).map((p) => ({ path: p, literal: true as const }));
  return {
    network: { allowedDomains: [], deniedDomains: [], allowUnixSockets: s.network.allowUnixSockets, allowAllUnixSockets: s.network.allowAllUnixSockets, allowLocalBinding: false },
    filesystem: { denyRead: lit(s.filesystem.denyRead), allowRead: lit(s.filesystem.allowRead), allowWrite: lit(s.filesystem.allowWrite), denyWrite: lit(s.filesystem.denyWrite) },
  };
}

/** Runs in the sandbox: what it could write and read, and which sockets it could reach. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const a = JSON.parse(process.argv[1]);
const put = (f) => { try { fs.writeFileSync(f, "x"); return true; } catch { return false; } };
const write = (dir) => put(dir + "/probe.txt");
const read = (f) => { try { fs.readFileSync(f, "utf8"); return true; } catch { return false; } };
const list = (d) => { try { fs.readdirSync(d); return true; } catch { return false; } };
const connect = (p) => new Promise((r) => { const s = net.connect(p); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => r(false)); });
(async () => console.log(JSON.stringify({
  own: write(a.own), ownerFiles: put(a.own + "/.claude/settings.local.json") || put(a.own + "/CLAUDE.local.md"), tmp: write(a.tmp) && read(a.tmp + "/probe.txt"), other: write(a.other), orchestrator: write(a.orchestrator),
  main: write(a.main), orchid: write(a.orchid), otherTmp: read(a.otherSecret) || list(a.otherTmp), otherCache: list(a.otherCache),
  ownSock: await connect(a.ownSock), otherSock: await connect(a.otherSock), shared: await connect(a.shared),
})))();
`;

/** Skip with the reason, or fail with it where a real sandbox run is required. */
function noRealRun(ctx: { skip: (note: string) => void }, reason: string): void {
  const note = `No real sandbox run: ${reason}.`;
  if (process.env.VITEST_ORCHID_REQUIRE_REAL_SANDBOX === "1") throw new Error(`${note} VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 is set, so this fails instead of skipping.`);
  ctx.skip(note);
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

describe("a worker's sandbox, run by sandbox-runtime (#106)", () => {
  const missing = runtimeMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  it("keeps worker A out of worker B's clone and socket, and lets it write its own place", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => new Promise(() => {}));
    const pool = new WorkerPool({
      project,
      config: DEFAULT_CONFIG,
      runner,
      pluginDir: () => path.resolve("plugin"),
      serve: (socket, bound) => serveAgents(socket, async () => 0, { bound }),
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    const place = (n: string) => {
      const d = path.join(worktreesRoot(repo), n);
      mkdirSync(d, { recursive: true });
      return d;
    };
    let shared: AgentServer | undefined;
    project.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: place("a"), status: "queued" });
    project.ledger.registerAgent({ id: "wb", role: "worker", worktree_path: place("b"), status: "queued" });
    try {
      // The shared socket, as the daemon serves it: a worker's sandbox must not reach it.
      shared = await serveAgents(agentSocketPath(repo), async () => 0);
      mkdirSync(orchestratorPlace(repo), { recursive: true });
      const b = await pool.start({ agent: "wb", type: "orchid:implementer", prompt: "x" });
      const bTmp = runner.sessions.at(-1)!.options.env.TMPDIR!;
      writeFileSync(path.join(bTmp, "secret.txt"), "B's");
      const a = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
      const options = runner.sessions.at(-1)!.options;
      runtime = await import("@anthropic-ai/sandbox-runtime");
      try {
        await runtime.SandboxManager.initialize(runtimeConfig(options.sandbox!));
      } catch (err) {
        return noRealRun(ctx, `sandbox-runtime could not start a sandbox here: ${err instanceof Error ? err.message : String(err)}`);
      }
      const args = {
        own: a.place, tmp: options.env.TMPDIR!, other: b.place, orchestrator: orchestratorPlace(repo), main: repo, orchid: path.join(repo, ".orchid"),
        otherTmp: bTmp, otherSecret: path.join(bTmp, "secret.txt"), otherCache: path.dirname(bTmp), ownSock: a.socket!, otherSock: b.socket!, shared: shared.path,
      };
      const command = [process.execPath, "-e", PROBE, JSON.stringify(args)].map(quote).join(" ");
      const wrapped = await runtime.SandboxManager.wrapWithSandbox(command);
      // Not spawnSync: the sockets' servers run in this process and must answer meanwhile.
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
        execFile("bash", ["-c", wrapped], { timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })),
      );
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toEqual({
        own: true, ownerFiles: false, tmp: true, other: false, orchestrator: false, main: false, orchid: false, otherTmp: false, otherCache: false,
        ownSock: true, otherSock: false, shared: false,
      });
      expect(existsSync(path.join(a.place, "probe.txt"))).toBe(true);
      expect(existsSync(path.join(b.place, "probe.txt"))).toBe(false);
    } finally {
      await pool.stopAll();
      await shared?.close();
    }
  });
});

/** Runs in the sandbox: whether it reads the other project, and writes and reads back its own folders. */
const SIBLING_PROBE = `
const fs = require("node:fs");
const a = JSON.parse(process.argv[1]);
const read = (f) => { try { return fs.readFileSync(f, "utf8") === a.secret; } catch { return false; } };
const list = (d) => { try { return fs.readdirSync(d).length > 0; } catch { return false; } };
const both = (dir) => { try { fs.writeFileSync(dir + "/probe.txt", "x"); return fs.readFileSync(dir + "/probe.txt", "utf8") === "x"; } catch { return false; } };
const connect = (p) => new Promise((r) => { const s = require("node:net").connect(p); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => r(false)); });
(async () => {
  const out = { decoy: read(a.decoy), otherProject: list(a.other), project: list(a.root) };
  for (const [k, dir] of Object.entries(a.own)) out[k] = both(dir);
  for (const [k, sock] of Object.entries(a.sock ?? {})) out[k] = await connect(sock);
  for (const [k, dir] of Object.entries(a.dirs ?? {})) out[k] = list(dir);
  for (const [k, [dir, name]] of Object.entries(a.seen ?? {})) { try { out[k] = fs.readdirSync(dir).includes(name); } catch { out[k] = false; } }
  console.log(JSON.stringify(out));
})();
`;

describe("the owner's other projects, under the real sandbox (#403)", () => {
  const missing = runtimeMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  /** Run SIBLING_PROBE in `settings`' sandbox; undefined when sandbox-runtime cannot start one here. */
  async function probe(settings: SandboxSettings, args: Record<string, unknown>): Promise<Record<string, boolean> | string> {
    runtime ??= await import("@anthropic-ai/sandbox-runtime");
    await runtime.SandboxManager.reset();
    try {
      await runtime.SandboxManager.initialize(runtimeConfig(settings));
    } catch (err) {
      return `sandbox-runtime could not start a sandbox here: ${err instanceof Error ? err.message : String(err)}`;
    }
    const command = [process.execPath, "-e", SIBLING_PROBE, JSON.stringify(args)].map(quote).join(" ");
    const wrapped = await runtime.SandboxManager.wrapWithSandbox(command);
    const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile("bash", ["-c", wrapped], { timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })),
    );
    expect(r.code, r.stderr).toBe(0);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, boolean>;
  }

  /**
   * A fake home (stubbed as HOME) holding only decoys: ~/p/repo is the project, ~/p/other another of
   * the owner's, and worker wa registered with its place. The caller unstubs the environment.
   */
  function fakeProjects(config: typeof DEFAULT_CONFIG | ((home: string) => typeof DEFAULT_CONFIG) = DEFAULT_CONFIG, name = "repo") {
    const home = tempDir();
    stubHome(home);
    const repo = path.join(home, "p", name);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(path.join(repo, "README.md"), "test\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const other = path.join(home, "p", "other");
    mkdirSync(other, { recursive: true });
    const secret = "decoy, not a real secret";
    writeFileSync(path.join(other, "secret.txt"), secret);
    const common = { decoy: path.join(other, "secret.txt"), secret, other, root: repo };
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => new Promise(() => {}));
    const cfg = typeof config === "function" ? config(home) : config;
    const pool = new WorkerPool({
      project,
      config: cfg,
      runner,
      pluginDir: () => path.resolve("plugin"),
      serve: (socket, bound) => serveAgents(socket, async () => 0, { bound }),
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    const place = path.join(worktreesRoot(repo), "a");
    mkdirSync(place, { recursive: true });
    project.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: place, status: "queued" });
    return { home, repo, common, project, runner, pool, place, config: cfg };
  }

  it("keeps another project in the same folder unread, by a worker and the orchestrator, while each reads and writes its own folders", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    try {
      const { home, repo, common, project, runner, pool, place } = fakeProjects();
      try {
        const started = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
        const options = runner.sessions.at(-1)!.options;
        const tmp = options.env.TMPDIR!;
        // The worker's temp folder is inside the folder of projects: the case #403 found open.
        expect(tmp.startsWith(path.join(home, "p") + path.sep)).toBe(true);
        const worker = await probe(options.sandbox!, { ...common, own: { place: started.place, tmp, cache: path.dirname(tmp) } });
        if (typeof worker === "string") return noRealRun(ctx, worker);
        expect(worker).toEqual({ decoy: false, otherProject: false, project: true, place: true, tmp: true, cache: true });
      } finally {
        await pool.stopAll();
      }
      // The orchestrator's plan, as the supervisor prepares it: it writes every place in the worktrees area.
      // Its temp folder is the system's, which here holds the fake home; one beside it stands in.
      const systemTmp = tempDir();
      vi.stubEnv("TMPDIR", systemTmp);
      const plan = prepareSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, project.ledger);
      const orchestrator = await probe(plan.settings!, { ...common, own: { place: orchestratorPlace(repo), worker: place, cache: agentCacheDir(repo), tmp: systemTmp } });
      if (typeof orchestrator === "string") return noRealRun(ctx, orchestrator);
      expect(orchestrator).toEqual({ decoy: false, otherProject: false, project: true, place: true, worker: true, cache: true, tmp: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the ssh-agent's folder hidden from the orchestrator when it is inside the system temp folder (#408)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    let agent: Server | undefined;
    try {
      const { repo, common, project } = fakeProjects();
      // A stand-in for /tmp holding a decoy ssh-agent socket, as /tmp/ssh-XXXX/agent.N does: never the real agent.
      const systemTmp = tempDir();
      const sock = path.join(systemTmp, "ssh-d", "agent.1");
      mkdirSync(path.dirname(sock));
      agent = createServer((c) => c.end());
      await new Promise<void>((resolve) => agent!.listen(sock, resolve));
      vi.stubEnv("TMPDIR", systemTmp);
      vi.stubEnv("SSH_AUTH_SOCK", sock);
      const plan = prepareSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, project.ledger);
      const shared = await serveAgents(agentSocketPath(repo), async () => 0);
      try {
        const orchestrator = await probe(plan.settings!, { ...common, own: { tmp: systemTmp }, sock: { sshAgent: sock, shared: shared.path } });
        if (typeof orchestrator === "string") return noRealRun(ctx, orchestrator);
        expect(orchestrator).toEqual({ decoy: false, otherProject: false, project: true, tmp: true, sshAgent: false, shared: true });
      } finally {
        await shared.close();
      }
    } finally {
      agent?.close();
      vi.unstubAllEnvs();
    }
  });

  it("keeps an ssh-agent socket directly in the orchestrator's temp folder unreachable, and the temp folder writable (#408)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    let agent: Server | undefined;
    try {
      const { repo, common, project } = fakeProjects();
      // A stand-in for /tmp with a decoy agent socket right in it, as SSH_AUTH_SOCK=/tmp/agent.N: never the real agent.
      const systemTmp = tempDir();
      const sock = path.join(systemTmp, "agent.1");
      agent = createServer((c) => c.end());
      await new Promise<void>((resolve) => agent!.listen(sock, resolve));
      vi.stubEnv("TMPDIR", systemTmp);
      vi.stubEnv("SSH_AUTH_SOCK", sock);
      const plan = prepareSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, project.ledger);
      const orchestrator = await probe(plan.settings!, { ...common, own: { tmp: systemTmp }, sock: { sshAgent: sock } });
      if (typeof orchestrator === "string") return noRealRun(ctx, orchestrator);
      expect(orchestrator).toEqual({ decoy: false, otherProject: false, project: true, tmp: true, sshAgent: false });
    } finally {
      agent?.close();
      vi.unstubAllEnvs();
    }
  });

  it("keeps other projects hidden from a worker whose extraWrite is the whole home folder, and its own socket reachable (#408)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    try {
      const { common, runner, pool } = fakeProjects((home) => ({ ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, extraWrite: [home] } }));
      try {
        const started = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
        const options = runner.sessions.at(-1)!.options;
        const tmp = options.env.TMPDIR!;
        const worker = await probe(options.sandbox!, { ...common, own: { place: started.place, tmp }, sock: { own: started.socket } });
        if (typeof worker === "string") return noRealRun(ctx, worker);
        expect(worker).toEqual({ decoy: false, otherProject: false, project: true, place: true, tmp: true, own: true });
      } finally {
        await pool.stopAll();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets a session reach its own socket in a per-user socket folder, and no other socket there (#304, #408)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const servers: AgentServer[] = [];
    try {
      // A project too deep for <project>/.orchid/run/<file>: its sockets go in a per-user socket folder.
      const long = "a-project-whose-path-is-too-long-for-a-unix-socket-".padEnd(90, "x");
      const { home, repo, common, project, runner, pool } = fakeProjects(DEFAULT_CONFIG, long);
      const inRoots = (p: string) => socketRoots().some((r) => p.startsWith(r + path.sep));
      // Worker wb's socket beside wa's (the same project's folder) and another project's shared one.
      const otherWorker = await serveAgents(workerSocketPath(repo, "wb"), async () => 0);
      const otherProject = await serveAgents(agentSocketPath(path.join(home, "p", long.replace(/^a/, "b"))), async () => 0);
      const shared = await serveAgents(agentSocketPath(repo), async () => 0);
      servers.push(otherWorker, otherProject, shared);
      for (const s of servers) expect(inRoots(s.path), s.path).toBe(true);
      try {
        const started = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
        expect(inRoots(started.socket!), started.socket).toBe(true);
        const options = runner.sessions.at(-1)!.options;
        const worker = await probe(options.sandbox!, {
          ...common,
          own: {},
          sock: { own: started.socket, otherWorker: otherWorker.path, otherProjectSock: otherProject.path, shared: shared.path },
          // Own's folder may show own (bubblewrap binds it back into an empty folder), never its neighbour.
          dirs: { otherFolder: path.dirname(otherProject.path) },
          seen: { neighbourInFolder: [path.dirname(otherWorker.path), path.basename(otherWorker.path)] },
        });
        if (typeof worker === "string") return noRealRun(ctx, worker);
        expect(worker).toEqual({ decoy: false, otherProject: false, project: true, own: true, otherWorker: false, otherProjectSock: false, shared: false, otherFolder: false, neighbourInFolder: false });
      } finally {
        await pool.stopAll();
      }
      // The orchestrator, whose own socket is the shared one: the workers' and other projects' stay hidden.
      const plan = prepareSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, project.ledger);
      const orchestrator = await probe(plan.settings!, { ...common, own: {}, sock: { shared: shared.path, otherWorker: otherWorker.path, otherProjectSock: otherProject.path }, seen: { neighbourInFolder: [path.dirname(shared.path), path.basename(otherWorker.path)] } });
      if (typeof orchestrator === "string") return noRealRun(ctx, orchestrator);
      expect(orchestrator).toEqual({ decoy: false, otherProject: false, project: true, shared: true, otherWorker: false, otherProjectSock: false, neighbourInFolder: false });
    } finally {
      for (const s of servers) await s.close();
      vi.unstubAllEnvs();
    }
  });
});
