import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, closeSync, existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeBwrapShim } from "../../src/authority/bwrap-shim.js";
import { tryProgramPath } from "../../src/fs/program.js";
import { writeOrchidShim } from "../../src/supervisor/session-env.js";
import { shq, tempDir } from "../helpers.js";
import { noRealRun, realSandboxMissing } from "../real-sandbox.js";

/**
 * A path the sandbox hides that vanishes between the runtime building the command and bubblewrap
 * starting it (#629): another session's sockets in /tmp, removed when it ends. bubblewrap failed the
 * whole command ("Can't create file ... Read-only file system"). Orchid's bwrap, first on the
 * session's PATH, drops only such a mount; every mask over a path that is there stays.
 */

const real = tryProgramPath("bwrap");
let started = false;

afterEach(async () => {
  if (!started) return;
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  await SandboxManager.reset().catch(() => {});
  started = false;
});

/** Wrap `command` with the runtime (bubblewrap found on `PATH`), let `between` run, then launch it, as Claude Code does. */
async function wrapThenRun(filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[] }, command: string, between: () => void, pathFirst?: string): Promise<{ code: number; out: string; err: string }> {
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  const before = process.env.PATH;
  if (pathFirst) process.env.PATH = `${pathFirst}${path.delimiter}${before}`;
  try {
    await SandboxManager.initialize({ filesystem: { ...filesystem, allowRead: [] }, network: { allowedDomains: [], deniedDomains: [], allowUnixSockets: [], allowAllUnixSockets: true } });
    started = true;
    const wrapped = await SandboxManager.wrapWithSandbox(command);
    between();
    const r = spawnSync("/bin/bash", ["-c", wrapped], { encoding: "utf8" });
    return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
  } finally {
    process.env.PATH = before;
  }
}

/** A folder in /tmp holding a socket, as another session's sandbox leaves one. */
async function socketFolder(): Promise<{ dir: string; close: () => void }> {
  const dir = mkdtempSync("/tmp/orchid-vanish-");
  const server = net.createServer().listen(path.join(dir, "s.sock"));
  await new Promise((r) => server.once("listening", r));
  return { dir, close: () => server.close() };
}

describe("a hidden path that vanishes before the command starts (#629)", () => {
  it("fails the command with the plain bubblewrap, and runs it with Orchid's", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing || !real) return noRealRun(ctx, missing ?? "no bwrap");
    const work = tempDir();
    const shim = path.join(tempDir(), "bin");
    writeBwrapShim(shim, real);
    for (const [first, ok] of [[undefined, false], [shim, true]] as const) {
      const { dir, close } = await socketFolder();
      const r = await wrapThenRun({ allowWrite: [work], denyWrite: [], denyRead: [dir] }, "echo ran", () => {
        close();
        rmSync(dir, { recursive: true, force: true });
      }, first);
      if (ok) expect(r, r.err).toMatchObject({ code: 0 });
      else expect(r.err).toMatch(/bwrap: Can't create file .*Read-only file system/);
      const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
      await SandboxManager.reset();
    }
  });

  it("keeps every mask over a path that is there, and the placeholder that stops a denied path being made", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing || !real) return noRealRun(ctx, missing ?? "no bwrap");
    const work = tempDir();
    const shim = path.join(tempDir(), "bin");
    writeBwrapShim(shim, real);
    const { dir, close } = await socketFolder();
    writeFileSync(path.join(dir, "secret"), "s3cret");
    try {
      // A denied folder that is there stays hidden; a denied path missing inside a written folder stays unmakeable.
      const r = await wrapThenRun({ allowWrite: [work], denyWrite: [path.join(work, "hooks")], denyRead: [dir] }, `cat ${shq(path.join(dir, "secret"))}; mkdir ${shq(path.join(work, "hooks", "x"))} 2>/dev/null && echo made`, () => {}, shim);
      expect(r.err).not.toContain("bwrap:");
      expect(r.out).not.toContain("s3cret");
      expect(r.out).not.toContain("made");
      expect(existsSync(path.join(work, "hooks", "x"))).toBe(false);
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters the mounts the runtime passes through a file (--args) the same way", (ctx) => {
    const missing = realSandboxMissing();
    if (missing || !real) return noRealRun(ctx, missing ?? "no bwrap");
    const shim = writeBwrapShim(path.join(tempDir(), "bin"), real);
    const gone = path.join(mkdtempSync("/tmp/orchid-vanish-"), "x");
    rmSync(path.dirname(gone), { recursive: true });
    const there = mkdtempSync("/tmp/orchid-vanish-");
    writeFileSync(path.join(there, "secret"), "s3cret");
    const file = path.join(tempDir(), "args");
    writeFileSync(file, ["--ro-bind", "/", "/", "--dev", "/dev", "--tmpfs", path.dirname(gone), "--tmpfs", there].map((a) => `${a}\0`).join(""));
    const fd = openSync(file, "r");
    try {
      const r = spawnSync(shim, ["--args", "9", "--", "/bin/sh", "-c", `ls ${shq(there)}`], { stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", fd], encoding: "utf8" });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      // The mask over the folder that is there still applies: empty inside.
      expect(r.stdout.trim()).toBe("");
    } finally {
      closeSync(fd);
      rmSync(there, { recursive: true, force: true });
    }
  });

  it("goes first on a session's PATH on Linux, in the folder Orchid writes and agents don't", (ctx) => {
    if (process.platform !== "linux" || !real) return noRealRun(ctx, "not Linux, or no bwrap");
    const orchidDir = path.join(tempDir(), ".orchid");
    const dir = writeOrchidShim(orchidDir, "orchid")!;
    expect(dir).toBe(path.join(orchidDir, "bin"));
    expect(readFileSync(path.join(dir, "bwrap"), "utf8")).toContain(real);
    expect(execFileSync(path.join(dir, "bwrap"), ["--version"], { encoding: "utf8" })).toMatch(/bubblewrap/);
  });
});
