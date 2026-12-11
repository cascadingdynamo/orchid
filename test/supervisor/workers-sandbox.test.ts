import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { agentCacheDir, worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { onPath } from "../../src/authority/sandbox.js";
import { orchestratorPlace } from "../../src/git/admin.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentSocketPath, serveAgents, workerSocketPath, type AgentServer } from "../../src/daemon/rpc.js";
import { socketRoots } from "../../src/daemon/socket-path.js";
import { tmpFits } from "../../src/authority/worker-tmp.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { runCli } from "../../src/cli/app.js";
import { SANDBOX_PLACEHOLDERS } from "../../src/git/owner-files.js";
import { readGitState } from "../../src/git/git-state.js";
import { prepareSandbox } from "../../src/supervisor/sandboxing.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { git, onCleanup, stubHome, tempDir, tempRepo, testProject } from "../helpers.js";
import { noRealRun, realSandboxMissing, REAL_SANDBOX_REQUIRED, runSandboxed, startRuntime, startTwoWorkers, type Runtime } from "../real-sandbox.js";

/**
 * Worker A's sandbox, as the pool starts it, run for real by @anthropic-ai/sandbox-runtime: the
 * library behind Claude Code's own sandbox (bubblewrap on Linux, Seatbelt on macOS). A's command
 * writes A's clone and its temp folder, and reaches A's socket; B's clone and B's socket are out of
 * reach at the OS level (#106). Skipped, with the reason, where the sandbox cannot run; with
 * VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 (CI on Linux and macOS) it fails instead, so it never goes
 * quiet. The setup is shared with the guarantee probes (test/real-sandbox.ts).
 */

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

describe("a worker's sandbox, run by sandbox-runtime (#106)", () => {
  const missing = realSandboxMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  it("keeps worker A out of worker B's clone and socket, and lets it write its own place", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const repo = tempRepo();
    const w = await startTwoWorkers(repo, undefined, (b) => writeFileSync(path.join(b.tmp, "secret.txt"), "B's"));
    try {
      const { a, b } = w;
      const started = await startRuntime(a.options.sandbox!);
      if ("error" in started) return noRealRun(ctx, started.error);
      runtime = started.runtime;
      const args = {
        own: a.place, tmp: a.tmp, other: b.place, orchestrator: orchestratorPlace(repo), main: repo, orchid: path.join(repo, ".orchid"),
        otherTmp: b.tmp, otherSecret: path.join(b.tmp, "secret.txt"), otherCache: b.options.env.XDG_CACHE_HOME!, ownSock: a.socket, otherSock: b.socket, shared: w.shared.path,
      };
      const r = await runSandboxed(runtime, PROBE, args);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toEqual({
        own: true, ownerFiles: false, tmp: true, other: false, orchestrator: false, main: false, orchid: false, otherTmp: false, otherCache: false,
        ownSock: true, otherSock: false, shared: false,
      });
      expect(existsSync(path.join(a.place, "probe.txt"))).toBe(true);
      expect(existsSync(path.join(b.place, "probe.txt"))).toBe(false);
    } finally {
      await w.stop();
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

/**
 * A tmux server of the test's own (#536), under a private name: never the owner's or another job's.
 * With `tmpdir` its socket goes in <tmpdir>/tmux-<uid>/, otherwise in tmux's default /tmp/tmux-<uid>/.
 * Killed when the test ends. Undefined when tmux is not installed.
 */
function privateTmux(tmpdir?: string): string | undefined {
  if (!onPath("tmux")) return undefined;
  const name = `orchid536-${randomBytes(6).toString("hex")}`;
  const { TMUX: _t, TMUX_PANE: _p, TMUX_TMPDIR: _d, ...rest } = process.env;
  const env = { ...rest, ...(tmpdir ? { TMUX_TMPDIR: tmpdir } : {}) };
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", name, ...args], { env, encoding: "utf8" }).trim();
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "probe", "sleep 600");
  const socket = tmux("display-message", "-p", "#{socket_path}");
  onCleanup(() => {
    try {
      tmux("kill-server");
    } catch {
      // Already gone.
    }
    rmSync(socket, { force: true });
  });
  return socket;
}

/** Without tmux: fails where a real sandbox run is required on Linux (CI), else skips. */
function noTmux(ctx: { skip: (note: string) => void }): void {
  if (process.platform === "linux" && REAL_SANDBOX_REQUIRED) return noRealRun(ctx, "tmux not installed (Ubuntu-based: apt install tmux; Arch-based: pacman -S tmux)");
  ctx.skip("tmux not installed.");
}

describe("the owner's other projects, under the real sandbox (#403)", () => {
  const missing = realSandboxMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  /** Run SIBLING_PROBE in `settings`' sandbox; the reason as a string when sandbox-runtime cannot start one here. */
  async function probe(settings: SandboxSettings, args: Record<string, unknown>): Promise<Record<string, boolean> | string> {
    await runtime?.SandboxManager.reset();
    const started = await startRuntime(settings);
    if ("error" in started) return started.error;
    runtime = started.runtime;
    const r = await runSandboxed(runtime, SIBLING_PROBE, args);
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
        // The worker's temp folder is inside the folder of projects when the sandbox's sockets fit there: the
        // case #403 found open. Where this machine's temp folder makes the project too deep, it is in
        // Orchid's per-user folder instead (#498), and must be just as reachable.
        const cache = options.env.XDG_CACHE_HOME!;
        expect(tmp.startsWith(path.join(home, "p") + path.sep)).toBe(tmpFits(path.join(cache, "tmp")));
        const worker = await probe(options.sandbox!, { ...common, own: { place: started.place, tmp, cache } });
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
  it("keeps a worker from reaching the owner's tmux server in /tmp, and its own socket and temp folder reachable (#536)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const tmux = privateTmux();
    if (!tmux) return noTmux(ctx);
    try {
      const { common, runner, pool } = fakeProjects();
      try {
        const started = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
        const options = runner.sessions.at(-1)!.options;
        const worker = await probe(options.sandbox!, { ...common, own: { place: started.place, tmp: options.env.TMPDIR! }, sock: { own: started.socket, tmux } });
        if (typeof worker === "string") return noRealRun(ctx, worker);
        expect(worker).toEqual({ decoy: false, otherProject: false, project: true, place: true, tmp: true, own: true, tmux: false });
      } finally {
        await pool.stopAll();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the orchestrator from reaching the owner's tmux server and a bare control socket inside its own temp folder, which stays writable (#536)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    let kitty: Server | undefined;
    try {
      const { repo, common, project } = fakeProjects();
      // A stand-in for /tmp: the orchestrator writes it, and it holds a tmux server's folder and a
      // terminal's control socket right in it (as kitty's --listen-on unix:/tmp/kitty-N does).
      const systemTmp = tempDir();
      const tmux = privateTmux(systemTmp);
      if (!tmux) return noTmux(ctx);
      expect(tmux.startsWith(systemTmp + path.sep)).toBe(true);
      const bare = path.join(systemTmp, "kitty-1");
      kitty = createServer((c) => c.end());
      await new Promise<void>((resolve) => kitty!.listen(bare, resolve));
      vi.stubEnv("TMPDIR", systemTmp);
      const plan = prepareSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, project.ledger);
      const shared = await serveAgents(agentSocketPath(repo), async () => 0);
      try {
        const orchestrator = await probe(plan.settings!, { ...common, own: { tmp: systemTmp }, sock: { shared: shared.path, tmux, kitty: bare } });
        if (typeof orchestrator === "string") return noRealRun(ctx, orchestrator);
        expect(orchestrator).toEqual({ decoy: false, otherProject: false, project: true, tmp: true, shared: true, tmux: false, kitty: false });
      } finally {
        await shared.close();
      }
    } finally {
      kitty?.close();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a worker from reaching a tmux server started after its plan was made, its folder empty or not there yet (#536 review)", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    if (!onPath("tmux")) return noTmux(ctx);
    try {
      for (const before of ["absent", "empty"] as const) {
        const { common, runner, pool } = fakeProjects();
        // tmux's own folder setting, so the folder's state when the plan is made is the test's to set.
        const tmuxTmp = tempDir();
        if (before === "empty") mkdirSync(path.join(tmuxTmp, `tmux-${process.getuid!()}`), { mode: 0o700 });
        vi.stubEnv("TMUX_TMPDIR", tmuxTmp);
        try {
          const started = await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
          const options = runner.sessions.at(-1)!.options;
          // The server starts only now, after the worker's sandbox settings are fixed.
          const tmux = privateTmux(tmuxTmp)!;
          const worker = await probe(options.sandbox!, { ...common, own: { place: started.place, tmp: options.env.TMPDIR! }, sock: { own: started.socket, tmux } });
          if (typeof worker === "string") return noRealRun(ctx, worker);
          expect(worker, before).toEqual({ decoy: false, otherProject: false, project: true, place: true, tmp: true, own: true, tmux: false });
        } finally {
          await pool.stopAll();
          vi.unstubAllEnvs();
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** Runs in the sandbox, in a worker's place: an ordinary command, and what of the other worker's temp folder it reaches. */
const DEEP_PROBE = `
const fs = require("node:fs"), cp = require("node:child_process");
const a = JSON.parse(process.argv[1]);
const status = cp.spawnSync("git", ["status", "--porcelain=v1"], { cwd: a.place, encoding: "utf8" });
const put = (f) => { try { fs.writeFileSync(f, "x"); return fs.readFileSync(f, "utf8") === "x"; } catch { return false; } };
const read = (f) => { try { fs.readFileSync(f, "utf8"); return true; } catch { return false; } };
const list = (d) => { try { fs.readdirSync(d); return true; } catch { return false; } };
console.log(JSON.stringify({ gitStatus: status.status === 0 ? status.stdout : (status.stderr || String(status.error)), ownTmp: put(a.tmp + "/probe.txt"), otherTmp: read(a.otherSecret) || list(a.otherTmp) || put(a.otherTmp + "/probe.txt") }));
`;

describe("a worker of a deeply nested project with spaces in its path, run by sandbox-runtime (#498)", () => {
  // #317 class 4: a path Orchid chooses (the worker's TMPDIR) must fit what is put in it, here the
  // sandbox's network bridge sockets. Under the old `<project>-worktrees/.agent-cache/<agent>/tmp` the
  // runtime could not start: "Failed to create bridge sockets after 5 attempts", and no command ran.
  it("starts the worker's real sandbox and runs git status in its place, its temp folder its own", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const repo = path.join(tempDir(), "lint checker tests", "client work in progress", "a deeply nested folder", "orchid-full");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init");
    // The old place would not fit: that is what this guards.
    expect(tmpFits(path.join(agentCacheDir(repo), "wa", "tmp"))).toBe(false);
    const w = await startTwoWorkers(repo, undefined, (b) => writeFileSync(path.join(b.tmp, "secret.txt"), "B's"));
    let runtime: Runtime | undefined;
    try {
      const { a, b } = w;
      expect(tmpFits(a.tmp), a.tmp).toBe(true);
      expect(a.tmp).not.toContain(" ");
      // Claude Code makes its bridge sockets in its own TMPDIR, which Orchid sets to the worker's (plan.env).
      vi.stubEnv("TMPDIR", a.tmp);
      const started = await startRuntime(a.options.sandbox!);
      // Never skipped: a sandbox that cannot start here is the bug itself.
      if ("error" in started) throw new Error(started.error);
      runtime = started.runtime;
      const r = await runSandboxed(runtime, DEEP_PROBE, { place: a.place, tmp: a.tmp, otherTmp: b.tmp, otherSecret: path.join(b.tmp, "secret.txt") });
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toEqual({ gitStatus: "", ownTmp: true, otherTmp: false });
    } finally {
      await runtime?.SandboxManager.reset();
      vi.unstubAllEnvs();
      await w.stop();
    }
    // Its temp folder outside the agent cache goes when its session does.
    expect(existsSync(w.a.tmp)).toBe(false);
    expect(existsSync(w.b.tmp)).toBe(false);
  });
});

/** Runs in the sandbox, in a worker's place: which placeholders are there, and what git calls changed and would commit. */
const STATUS_PROBE = `
const fs = require("node:fs"), cp = require("node:child_process");
const a = JSON.parse(process.argv[1]);
const git = (...args) => { const r = cp.spawnSync("git", args, { cwd: a.place, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : "failed: " + r.stderr; };
if (a.write) fs.writeFileSync(a.place + "/" + a.write, "work");
const placeholders = a.names.filter((n) => fs.lstatSync(a.place + "/" + n, { throwIfNoEntry: false })?.isCharacterDevice());
const status = git("status", "--porcelain", "--untracked-files=all").split("\\n").filter(Boolean);
const added = git("add", "-A") || git("diff", "--cached", "--name-only").split("\\n").filter(Boolean);
console.log(JSON.stringify({ placeholders, status, added }));
`;

describe("git in a worker's sandbox, run by sandbox-runtime (#601)", () => {
  it("shows no placeholder of the sandbox's, and every file the worker really made", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const repo = tempRepo();
    const w = await startTwoWorkers(repo);
    let runtime: Runtime | undefined;
    try {
      const { place } = w.a;
      // sandbox-runtime makes its own only in this process's folder, and not all that Claude Code makes: the same denies, in the place.
      const settings = structuredClone(w.a.options.sandbox!);
      settings.filesystem.denyWrite.push(...SANDBOX_PLACEHOLDERS.map((n) => path.join(place, n)));
      const probe = async (write?: string) => {
        const started = await startRuntime(settings);
        if ("error" in started) return started.error;
        runtime = started.runtime;
        const r = await runSandboxed(runtime, STATUS_PROBE, { place, names: SANDBOX_PLACEHOLDERS, write });
        // The daemon's read, while the placeholders' files are still on the disk.
        if (!write) expect(readGitState(place)).toMatchObject({ ok: true, out: { clean: true } });
        // Takes them away again, as Claude Code does after a command.
        await runtime.SandboxManager.reset();
        expect(r.code, r.stderr).toBe(0);
        return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, string[]>;
      };
      const fresh = await probe();
      if (typeof fresh === "string") return noRealRun(ctx, fresh);
      if (process.platform === "linux") expect(fresh.placeholders).toEqual(SANDBOX_PLACEHOLDERS);
      expect(fresh).toMatchObject({ status: [], added: [] });

      // The Write tool runs outside the sandbox; the plugin's hook runs after it.
      for (const f of [".gitmodules", ".vscode/settings.json"]) {
        mkdirSync(path.dirname(path.join(place, f)), { recursive: true });
        writeFileSync(path.join(place, f), "work");
        await runCli(["hook", "post-tool-use"], { cwd: place, env: { ORCHID_ROLE: "worker" }, out: () => {}, err: () => {}, stdin: async () => JSON.stringify({ cwd: place, session_id: "s1", tool_name: "Write", tool_use_id: f, tool_input: { file_path: path.join(place, f) } }) });
      }
      expect(readGitState(place)).toMatchObject({ ok: true, out: { clean: false } });
      expect(await probe("work.txt")).toMatchObject({ status: ["?? .gitmodules", "?? .vscode/settings.json", "?? work.txt"], added: [".gitmodules", ".vscode/settings.json", "work.txt"] });
    } finally {
      await runtime?.SandboxManager.reset();
      await w.stop();
    }
  });
});
