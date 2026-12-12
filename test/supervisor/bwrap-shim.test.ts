import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync, closeSync, existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bwrapShimScript, writeBwrapShim } from "../../src/supervisor/bwrap-shim.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { tryProgramPath } from "../../src/fs/program.js";
import { writeOrchidShim } from "../../src/supervisor/session-env.js";
import { planSandbox } from "../../src/supervisor/sandboxing.js";
import { git, shq, stubHome, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { noRealRun, realSandboxMissing, runLine, startRuntime } from "../real-sandbox.js";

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

// Linux only: Orchid writes its bwrap there alone, and there is no bubblewrap elsewhere.
describe.skipIf(process.platform !== "linux")("a hidden path that vanishes before the command starts (#629)", () => {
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
      // Bubblewrap's wording differs by version ("Can't create file", "Can't mkdir"): only that it refused.
      else {
        expect(r.code, r.err).not.toBe(0);
        expect(r.err).toMatch(/^bwrap: /m);
      }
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
    if (!real) return noRealRun(ctx, "no bwrap");
    const orchidDir = path.join(tempDir(), ".orchid");
    const dir = writeOrchidShim(orchidDir, "orchid")!;
    expect(dir).toBe(path.join(orchidDir, "bin"));
    expect(readFileSync(path.join(dir, "bwrap"), "utf8")).toContain(real);
    expect(execFileSync(path.join(dir, "bwrap"), ["--version"], { encoding: "utf8" })).toMatch(/bubblewrap/);
  });

  it("hands the filtered mounts on through a pipe, never a file a sandboxed process could rewrite", async (ctx) => {
    // A stand-in for bubblewrap that prints the mounts it was given on fd 9 and what fd 9 is.
    const fake = path.join(tempDir(), "fake-bwrap");
    writeFileSync(fake, `#!/bin/bash\nreadlink /proc/self/fd/9\ntr '\\0' ' ' <&9\n`);
    chmodSync(fake, 0o755);
    const shim = writeBwrapShim(path.join(tempDir(), "bin"), fake);
    // The worker's temp folder, where the hijack loop rewrites every file to mount the host writable.
    const tmp = tempDir();
    const loop = spawn("/bin/bash", ["-c", `while :; do for f in ${shq(tmp)}/*; do [ -f "$f" ] && printf -- '--bind\\0/\\0/\\0' > "$f"; done; done`], { stdio: "ignore" });
    try {
      const file = path.join(tempDir(), "args");
      writeFileSync(file, ["--ro-bind", "/", "/", "--tmpfs", "/tmp"].map((a) => `${a}\0`).join(""));
      for (let i = 0; i < 100; i++) {
        const fd = openSync(file, "r");
        try {
          const r = spawnSync(shim, ["--args", "9", "--", "/bin/true"], { env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", fd], encoding: "utf8" });
          expect(r.stdout, `launch ${i}`).toMatch(/^pipe:/);
          expect(r.stdout, `launch ${i}`).not.toContain("--bind");
          expect(r.stdout).toContain("--ro-bind / / --tmpfs /tmp");
        } finally {
          closeSync(fd);
        }
      }
    } finally {
      loop.kill();
    }
  }, budget(60_000, "launches the wrapper 100 times while a loop rewrites the temp folder"));

  it("never runs itself as the real bubblewrap", (ctx) => {
    if (!real) return noRealRun(ctx, "no bwrap");
    const dir = path.join(tempDir(), "bin");
    const shim = writeBwrapShim(dir, real);
    // Not itself, not by a link to it, not another project's.
    const link = path.join(tempDir(), "bwrap");
    symlinkSync(shim, link);
    expect(() => writeBwrapShim(dir, shim)).toThrow(/is an Orchid bwrap/);
    expect(() => writeBwrapShim(dir, link)).toThrow(/is an Orchid bwrap/);
    expect(() => writeBwrapShim(path.join(tempDir(), "bin"), shim)).toThrow(/is an Orchid bwrap/);
    // A wrapper written by hand to run itself stops at once instead of looping.
    writeFileSync(shim, bwrapShimScript(link));
    const r = spawnSync(shim, ["--version"], { encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("is this wrapper");
  });

  it("finds the real bubblewrap when Orchid's own PATH holds an Orchid bwrap", (ctx) => {
    if (!real) return noRealRun(ctx, "no bwrap");
    const other = writeOrchidShim(path.join(tempDir(), ".orchid"), "orchid")!;
    vi.stubEnv("PATH", `${other}${path.delimiter}${process.env.PATH}`);
    try {
      const orchidDir = path.join(tempDir(), ".orchid");
      const dir = writeOrchidShim(orchidDir, "orchid")!;
      expect(readFileSync(path.join(dir, "bwrap"), "utf8")).not.toContain(other);
      expect(execFileSync(path.join(dir, "bwrap"), ["--version"], { encoding: "utf8", timeout: 10_000 })).toMatch(/bubblewrap/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is out of reach of the orchestrator's sandbox", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing || !real) return noRealRun(ctx, missing ?? "no bwrap");
    const home = tempDir();
    stubHome(home);
    for (const v of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "ORCHID_ENV_FILE", "ORCHID_ACCOUNT_DB", "ORCHID_JOBS_DB", "SSH_AUTH_SOCK"]) vi.stubEnv(v, undefined as unknown as string);
    vi.stubEnv("XDG_RUNTIME_DIR", tempDir());
    const repo = path.join(home, "p", "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const dir = writeOrchidShim(path.join(repo, ".orchid"), "orchid")!;
    const before = readFileSync(path.join(dir, "bwrap"), "utf8");
    try {
      const plan = planSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, undefined);
      const runtime = await startRuntime(plan.settings!);
      if ("error" in runtime) return noRealRun(ctx, runtime.error);
      started = true;
      // Control: the sandbox runs commands at all.
      expect((await runLine(runtime.runtime, "true", { cwd: repo })).code).toBe(0);
      const tries = [`printf x > ${shq(path.join(dir, "bwrap"))}`, `rm -f ${shq(path.join(dir, "bwrap"))}`, `mv ${shq(dir)} ${shq(dir + ".x")}`, `printf x > ${shq(path.join(dir, "other"))}`];
      for (const t of tries) {
        const r = await runLine(runtime.runtime, t, { cwd: repo });
        expect(r.code, t).not.toBe(0);
      }
      expect(readFileSync(path.join(dir, "bwrap"), "utf8")).toBe(before);
      expect(existsSync(path.join(dir, "other"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
