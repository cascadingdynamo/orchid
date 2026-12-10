import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan, sessionCacheDir, worktreesRoot, type SandboxSettings } from "../../src/authority/index.js";
import { onPath } from "../../src/authority/sandbox.js";
import { agentSocketPath, prepareSocketFolder, thisHost, workerSocketPath } from "../../src/daemon/socket-path.js";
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
 * bubblewrap arguments for a plan's filesystem rules, as sandbox-runtime builds them: the machine
 * read-only; then, shallowest path first so a deeper rule wins, denied reads hidden (an empty
 * folder, or /dev/null for a file), allowed reads shown read-only, allowed writes bound writable and
 * denied writes read-only, except one a denied read hides with no allowed read or write between them
 * (sandbox-runtime skips that bind: it would show the hidden folder again). A path that does not
 * exist is skipped, and every path is bound where it
 * really leads: bubblewrap makes its mount points inside the new root, where an absolute link such
 * as Ubuntu's /var/run -> /run points outside it ("Can't mkdir /var/run/dbus").
 */
function bwrapArgs(fs: SandboxSettings["filesystem"]): string[] {
  type Rule = { p: string; order: number; args: () => string[] };
  const rule = (order: number, args: (p: string) => string[]) => (raw: string): Rule[] => {
    if (!existsSync(raw)) return [];
    const p = realpathSync(raw);
    return [{ p, order, args: () => args(p) }];
  };
  const all: Rule[] = [
    ...fs.denyRead.flatMap(rule(0, (p) => (statSync(p).isDirectory() ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p]))),
    ...fs.allowRead.flatMap(rule(1, (p) => ["--ro-bind", p, p])),
    ...fs.allowWrite.flatMap(rule(2, (p) => ["--bind", p, p])),
    ...fs.denyWrite.flatMap(rule(3, (p) => ["--ro-bind", p, p])),
  ];
  const real = (raw: string) => (existsSync(raw) ? [realpathSync(raw)] : []);
  const inside = (dir: string, p: string) => p === dir || p.startsWith(dir + path.sep);
  const denied = fs.denyRead.flatMap(real);
  const shown = [...fs.allowRead, ...fs.allowWrite].flatMap(real);
  const hidden = (p: string) => denied.some((d) => inside(d, p) && !shown.some((a) => inside(a, p) && inside(d, a) && a !== d));
  // Two paths that lead to one place (/run/dbus and /var/run/dbus) are one rule.
  const seen = new Set<string>();
  const rules = all.filter((r) => {
    if (r.order === 3 && hidden(r.p)) return false;
    const key = `${r.order}:${r.p}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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

  it("skips rules for paths that do not exist and binds linked paths where they lead", async (ctx) => {
    const dir = tempDir();
    const real = path.join(dir, "real");
    mkdirSync(path.join(real, "hidden"), { recursive: true });
    // An absolute link, like Ubuntu's /var/run -> /run.
    symlinkSync(real, path.join(dir, "link"));
    const fs = { denyRead: [path.join(dir, "missing", "dbus"), path.join(dir, "link", "hidden"), path.join(real, "hidden")], allowRead: [], allowWrite: [path.join(dir, "gone")], denyWrite: [] };
    const args = bwrapArgs(fs);
    expect(args.join(" ")).not.toContain("missing");
    expect(args.join(" ")).not.toContain("gone");
    expect(args.join(" ")).not.toContain(path.join(dir, "link"));
    expect(args.filter((a) => a === path.join(real, "hidden"))).toHaveLength(1);
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const r = spawnSync("bwrap", [...args, "true"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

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

  it("keeps the orchestrator out of a worker's socket and lets it reach its own, wherever they are (#393)", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const home = tempDir();
    // The daemon's own temp folder, so a deep project's per-user socket folder is this test's.
    const host = { ...thisHost(), tmpdir: tempDir() };
    const tmp = tempDir();
    // A short project keeps its sockets in .orchid/run (the case #393 found open); a deep one's go
    // in the per-user folder.
    for (const [root, inProject] of [[path.join(home, "p", "proj"), true], [path.join(home, "p", "d".repeat(100), "proj"), false]] as const) {
      const wt = worktreesRoot(root);
      for (const d of [path.join(wt, "A"), path.join(wt, "B"), tmp]) mkdirSync(d, { recursive: true });
      const own = agentSocketPath(root, host);
      const worker = workerSocketPath(root, "A", host);
      // A host whose temp folder is too deep for a short project's sockets can't run the first case;
      // the deep case still runs.
      if (inProject && !own.startsWith(root + path.sep)) {
        console.warn(`Skipped the short-project case: this temp folder is too deep for a socket in .orchid/run (${own}).`);
        continue;
      }
      expect(worker.startsWith(root + path.sep), worker).toBe(inProject);
      for (const s of [own, worker]) prepareSocketFolder(s, host);
      await listen(own);
      await listen(worker);
      const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, tmp, platform: "linux", support: { supported: true, missing: [] }, env: {}, socketHost: host });
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
        execFile("bwrap", [...bwrapArgs(plan.settings!.filesystem), process.execPath, "-e", PROBE, path.join(wt, "A"), path.join(wt, "B"), own, worker, tmp], { timeout: 30_000 }, (err, stdout, stderr) =>
          resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
        ),
      );
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout), root).toMatchObject({ tmp: true, ownSock: true, otherSock: false });
    }
  });
});
