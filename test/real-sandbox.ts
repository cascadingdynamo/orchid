import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { onPath, type SandboxSettings } from "../src/authority/sandbox.js";
import { orchestratorPlace } from "../src/git/admin.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../src/config.js";
import { agentSocketPath, serveAgents, type AgentServer } from "../src/daemon/rpc.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import type { StartOptions } from "../src/supervisor/session.js";
import { WorkerPool } from "../src/supervisor/workers.js";
import { worktreesRoot } from "../src/authority/index.js";
import { testProject } from "./helpers.js";

/**
 * The real OS sandbox for tests (#106, #394): @anthropic-ai/sandbox-runtime, the library behind
 * Claude Code's own sandbox (bubblewrap on Linux, Seatbelt on macOS), run with the settings the
 * worker pool gives a session. Shared by test/supervisor/workers-sandbox.test.ts and the guarantee
 * probes (test/authority/guarantees-probe.test.ts), so both drive the sandbox the same way.
 *
 * Where the sandbox cannot run, a test skips with the reason; with
 * VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 (CI on Linux and macOS) it fails instead, so it never goes
 * quiet. Not an ORCHID_ name: the suite clears those (test/global-setup.ts).
 */

export type Runtime = typeof import("@anthropic-ai/sandbox-runtime");

/** Why the real sandbox cannot run on this machine, or undefined when it can. */
export function realSandboxMissing(): string | undefined {
  if (process.platform === "linux") {
    // sandbox-runtime finds the nested files it must protect with ripgrep on Linux.
    const need = ["bwrap", "socat", "rg"].filter((p) => !onPath(p));
    return need.length ? `${need.join(", ")} not installed (Arch-based: pacman -S bubblewrap socat ripgrep; Ubuntu-based: apt install bubblewrap socat ripgrep)` : undefined;
  }
  if (process.platform === "darwin") return undefined;
  return `sandbox-runtime has no sandbox for ${process.platform} here; Windows runs agents in restricted mode or under WSL2`;
}

/** Whether CI (or the developer) asked for a real run that fails rather than skips. */
export const REAL_SANDBOX_REQUIRED = process.env.VITEST_ORCHID_REQUIRE_REAL_SANDBOX === "1";

/** Skip with the reason, or fail with it where a real sandbox run is required. */
export function noRealRun(ctx: { skip: (note: string) => void }, reason: string): void {
  const note = `No real sandbox run: ${reason}.`;
  if (REAL_SANDBOX_REQUIRED) throw new Error(`${note} VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 is set, so this fails instead of skipping.`);
  ctx.skip(note);
}

/**
 * The keys of the plan's settings that Claude Code reads itself and does not hand to the sandbox
 * runtime, each with why a probe that drives the runtime directly may leave it out. Every other
 * key must reach runtimeConfig unchanged: a guard (test/authority/guarantees-probe.test.ts) fails
 * when the plan gains a key that is in neither, so a probe never runs with less than the SDK gets.
 */
export const CLAUDE_CODE_ONLY: Record<string, string> = {
  enabled: "turns the sandbox on; the probe runs every command in it",
  failIfUnavailable: "Claude Code refuses to start without it; the probe fails instead (noRealRun)",
  autoAllowBashIfSandboxed: "whether canUseTool is asked; a permission question, not a kernel rule",
  allowUnsandboxedCommands: "whether a command may leave the sandbox; the probe never asks to",
  excludedCommands: "commands Claude Code runs outside the sandbox; the plan lists none",
};

/**
 * The plan's settings as sandbox-runtime takes them: every path literal (never a pattern), none
 * dropped, and every network rule the plan sets. A path that does not exist when the sandbox
 * starts is passed on as it is, exactly as the SDK passes it to Claude Code (#394: dropping it
 * would test a different sandbox from the one agents get).
 */
export function runtimeConfig(s: SandboxSettings, upstream?: string) {
  const lit = (ps: string[]) => ps.map((p) => ({ path: p, literal: true as const }));
  return {
    network: {
      allowedDomains: [...s.network.allowedDomains],
      deniedDomains: [],
      strictAllowlist: s.network.strictAllowlist,
      allowLocalBinding: s.network.allowLocalBinding,
      allowUnixSockets: [...s.network.allowUnixSockets],
      allowAllUnixSockets: s.network.allowAllUnixSockets,
      // A test's stub standing in for the internet: where the sandbox's proxy passes what it allows.
      ...(upstream ? { parentProxy: { http: upstream, https: upstream, noProxy: "" } } : {}),
    },
    filesystem: { denyRead: lit(s.filesystem.denyRead), allowRead: lit(s.filesystem.allowRead), allowWrite: lit(s.filesystem.allowWrite), denyWrite: lit(s.filesystem.denyWrite) },
  };
}

/** Start sandbox-runtime with a session's settings; the error's text when it cannot start here. */
export async function startRuntime(settings: SandboxSettings, upstream?: string): Promise<{ runtime: Runtime } | { error: string }> {
  const runtime = await import("@anthropic-ai/sandbox-runtime");
  try {
    await runtime.SandboxManager.initialize(runtimeConfig(settings, upstream));
    return { runtime };
  } catch (err) {
    await runtime.SandboxManager.reset().catch(() => {});
    return { error: `sandbox-runtime could not start a sandbox here: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Run a Node script inside the sandbox with one JSON argument. Not spawnSync: the sockets' servers
 * (and a test's own stubs) run in this process and must answer meanwhile.
 */
export async function runSandboxed(runtime: Runtime, script: string, args: unknown, timeout = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return runLine(runtime, [process.execPath, "-e", script, JSON.stringify(args)].map(quote).join(" "), { timeout });
}

/** Run one shell line inside the sandbox, as a session's Bash tool does. */
export async function runLine(runtime: Runtime, command: string, o: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const wrapped = await runtime.SandboxManager.wrapWithSandbox(command);
  return new Promise((resolve) =>
    execFile("bash", ["-c", wrapped], { timeout: o.timeout ?? 60_000, cwd: o.cwd, env: o.env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })),
  );
}

/** One worker the pool started: its place, socket and the options its session was given. */
export interface StartedWorker {
  place: string;
  socket: string;
  options: StartOptions;
  /** Its own temp folder (TMPDIR in its environment). */
  tmp: string;
}

/** Two workers, A and B, of one project, started by the real worker pool, and the shared socket. */
export interface TwoWorkers {
  runner: FakeSessionRunner;
  shared: AgentServer;
  a: StartedWorker;
  b: StartedWorker;
  stop(): Promise<void>;
}

/**
 * Start workers B, then A, of the project at `repo` the way the supervisor does (the WorkerPool,
 * with the fake session runner standing in for Claude Code), with the shared agent socket served as
 * the daemon serves it. `beforeA` runs between the two, for what must exist when A's plan is made.
 */
export async function startTwoWorkers(repo: string, config: OrchidConfig = DEFAULT_CONFIG, beforeA?: (b: StartedWorker) => void): Promise<TwoWorkers> {
  const project = testProject(repo);
  const runner = new FakeSessionRunner(() => new Promise(() => {}));
  const pool = new WorkerPool({
    project,
    config,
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
  project.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: place("a"), status: "queued" });
  project.ledger.registerAgent({ id: "wb", role: "worker", worktree_path: place("b"), status: "queued" });
  // The shared socket, as the daemon serves it: a worker's sandbox must not reach it.
  const shared = await serveAgents(agentSocketPath(repo), async () => 0);
  const stop = async () => {
    await pool.stopAll();
    await shared.close();
  };
  try {
    mkdirSync(orchestratorPlace(repo), { recursive: true });
    const started = async (agent: string): Promise<StartedWorker> => {
      const w = await pool.start({ agent, type: "orchid:implementer", prompt: "x" });
      const options = runner.sessions.at(-1)!.options;
      return { place: w.place, socket: w.socket!, options, tmp: options.env.TMPDIR! };
    };
    const b = await started("wb");
    beforeA?.(b);
    const a = await started("wa");
    return { runner, shared, a, b, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
