import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan, sessionCacheDir, worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { onPath } from "../../src/authority/sandbox.js";
import { tempDir } from "../helpers.js";

/**
 * A real run of one session's sandbox plan (#106): a minimal bubblewrap built from the plan, not
 * Claude Code's own, shows that what the plan lists is enough to keep worker A out of worker B's
 * clone and socket at the OS level. Claude Code's own sandbox is checked by scripts/sandbox-real-run.ts.
 */

/** Why the real run can't happen here, or undefined. */
function bwrapMissing(): string | undefined {
  if (process.platform !== "linux") return `bubblewrap is Linux-only (this is ${process.platform})`;
  if (!onPath("bwrap")) return "bwrap is not installed (Arch-based: pacman -S bubblewrap; Ubuntu-based: apt install bubblewrap)";
  const probe = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-net", "true"], { encoding: "utf8" });
  if (probe.status !== 0) return `bwrap is installed but cannot start a sandbox here (user namespaces off or AppArmor): ${(probe.stderr || probe.error?.message || "").trim()}`;
  return undefined;
}

const depth = (p: string) => p.split(path.sep).filter(Boolean).length;

/**
 * bubblewrap arguments for a plan's filesystem rules: the machine read-only; then, shallowest path
 * first so a deeper rule wins, denied reads hidden (an empty folder, or /dev/null for a file),
 * allowed reads shown read-only, allowed writes bound writable and denied writes read-only.
 */
function bwrapArgs(fs: SandboxSettings["filesystem"]): string[] {
  type Rule = { p: string; order: number; args: () => string[] };
  const rules: Rule[] = [
    ...fs.denyRead.map((p) => ({ p, order: 0, args: () => (statSync(p).isDirectory() ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p]) })),
    ...fs.allowRead.map((p) => ({ p, order: 1, args: () => ["--ro-bind", p, p] })),
    ...fs.allowWrite.map((p) => ({ p, order: 2, args: () => ["--bind", p, p] })),
    ...fs.denyWrite.map((p) => ({ p, order: 3, args: () => ["--ro-bind", p, p] })),
  ].filter((r) => existsSync(r.p));
  rules.sort((a, b) => depth(a.p) - depth(b.p) || a.order - b.order);
  return ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...rules.flatMap((r) => r.args()), "--unshare-net", "--unshare-pid", "--die-with-parent"];
}

const servers: net.Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise((r) => s.close(r));
  }
});

async function listen(socket: string): Promise<void> {
  const server = net.createServer((c) => c.end("hello\n"));
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
}

/** Runs in the sandbox: what it could write and which sockets it could reach. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const [own, other, ownSock, otherSock, tmp] = process.argv.slice(1);
const write = (dir) => { try { fs.writeFileSync(dir + "/probe.txt", "x"); return true; } catch { return false; } };
const connect = (p) => new Promise((r) => { const s = net.connect(p); s.once("data", () => { s.destroy(); r(true); }); s.once("error", () => r(false)); });
(async () => console.log(JSON.stringify({ own: write(own), other: write(other), tmp: write(tmp), ownSock: await connect(ownSock), otherSock: await connect(otherSock) })))();
`;

describe("one session's sandbox, for real (#106)", () => {
  const missing = bwrapMissing();
  it("keeps worker A out of worker B's clone and socket, and lets it write its own place", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const home = tempDir();
    const root = path.join(home, "code", "proj");
    const wt = worktreesRoot(root);
    const run = path.join(root, ".orchid", "run");
    const session = (who: string) => ({ place: path.join(wt, who), socket: path.join(run, `${who}.sock`), cache: sessionCacheDir(root, who), tmp: path.join(tempDir(), "tmp") });
    const a = session("A");
    const b = session("B");
    for (const d of [a.place, b.place, run, a.cache, a.tmp]) mkdirSync(d, { recursive: true });
    await listen(a.socket);
    await listen(b.socket);
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, platform: "linux", support: { supported: true, missing: [] }, env: {}, session: a });
    // Not spawnSync: the sockets' servers run in this process and must answer meanwhile.
    const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile("bwrap", [...bwrapArgs(plan.settings!.filesystem), process.execPath, "-e", PROBE, a.place, b.place, a.socket, b.socket, a.tmp], { timeout: 30_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
      ),
    );
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ own: true, other: false, tmp: true, ownSock: true, otherSock: false });
    expect(existsSync(path.join(a.place, "probe.txt"))).toBe(true);
    expect(existsSync(path.join(b.place, "probe.txt"))).toBe(false);
  });
});
