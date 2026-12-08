import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { onPath } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { serveAgents } from "../../src/daemon/rpc.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { WorkerPool } from "../../src/supervisor/workers.js";
import { tempRepo, testProject } from "../helpers.js";

/**
 * Worker A's sandbox, as the pool starts it, run for real by @anthropic-ai/sandbox-runtime: the
 * library behind Claude Code's own sandbox (bubblewrap on Linux, Seatbelt on macOS). A's command
 * writes A's clone and its temp folder, and reaches A's socket; B's clone and B's socket are out of
 * reach at the OS level (#106). Skipped, with the reason, where the sandbox cannot run.
 */

type Runtime = typeof import("@anthropic-ai/sandbox-runtime");

function runtimeMissing(): string | undefined {
  if (process.platform === "linux") {
    const need = ["bwrap", "socat"].filter((p) => !onPath(p));
    return need.length ? `${need.join(" and ")} not installed (Arch-based: pacman -S bubblewrap socat; Ubuntu-based: apt install bubblewrap socat)` : undefined;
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

/** Runs in the sandbox: what it could write and which sockets it could reach. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const [own, other, ownSock, otherSock, tmp] = process.argv.slice(1);
const write = (dir) => { try { fs.writeFileSync(dir + "/probe.txt", "x"); return true; } catch { return false; } };
const connect = (p) => new Promise((r) => { const s = net.connect(p); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => r(false)); });
(async () => console.log(JSON.stringify({ own: write(own), other: write(other), tmp: write(tmp), ownSock: await connect(ownSock), otherSock: await connect(otherSock) })))();
`;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

describe("a worker's sandbox, run by sandbox-runtime (#106)", () => {
  const missing = runtimeMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  it("keeps worker A out of worker B's clone and socket, and lets it write its own place", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => new Promise(() => {}));
    const pool = new WorkerPool({
      project,
      config: DEFAULT_CONFIG,
      runner,
      pluginDir: () => path.resolve("plugin"),
      serve: (socket, bound) => serveAgents(socket, async () => 0, { bound }),
      permissions: () => async () => ({ allow: true }),
    });
    const place = (n: string) => {
      const d = path.join(worktreesRoot(repo), n);
      mkdirSync(d, { recursive: true });
      return d;
    };
    project.ledger.registerAgent({ id: "worker-a", role: "worker", worktree_path: place("a"), status: "queued" });
    project.ledger.registerAgent({ id: "worker-b", role: "worker", worktree_path: place("b"), status: "queued" });
    try {
      const b = await pool.start({ agent: "worker-b", type: "orchid:implementer", prompt: "x" });
      const a = await pool.start({ agent: "worker-a", type: "orchid:implementer", prompt: "x" });
      const options = runner.sessions.at(-1)!.options;
      runtime = await import("@anthropic-ai/sandbox-runtime");
      try {
        await runtime.SandboxManager.initialize(runtimeConfig(options.sandbox!));
      } catch (err) {
        return ctx.skip(`No real sandbox run: sandbox-runtime could not start a sandbox here (${(err as Error).message}).`);
      }
      const command = [process.execPath, "-e", PROBE, a.place, b.place, a.socket!, b.socket!, options.env.TMPDIR!].map(quote).join(" ");
      const wrapped = await runtime.SandboxManager.wrapWithSandbox(command);
      // Not spawnSync: the sockets' servers run in this process and must answer meanwhile.
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
        execFile("bash", ["-c", wrapped], { timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })),
      );
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toEqual({ own: true, other: false, tmp: true, ownSock: true, otherSock: false });
      expect(existsSync(path.join(a.place, "probe.txt"))).toBe(true);
      expect(existsSync(path.join(b.place, "probe.txt"))).toBe(false);
    } finally {
      await pool.stopAll();
    }
  });
});
