import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { orchestratorPlace } from "../../src/git/admin.js";
import { onPath } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentSocketPath, serveAgents, type AgentServer } from "../../src/daemon/rpc.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { tempRepo, testProject } from "../helpers.js";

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
