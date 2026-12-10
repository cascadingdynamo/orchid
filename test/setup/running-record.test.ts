import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { osProcessProbe } from "../../src/jobs/process-probe.js";
import { clearRunningUserDir, recordRunningUserDir } from "../../src/setup/env.js";
import { SetupProblem } from "../../src/setup/setup-problem.js";
import { orchidUserDir, runningUserDirRecord } from "../../src/setup/user-paths.js";
import { NO_SUCH_PID, onCleanup, stubHome, tempDir, tempRepo, testEnv } from "../helpers.js";

/**
 * #495: `orchid supervise` keeps its record of the folder it uses (running-dir) in that folder,
 * found by the one resolver (orchidUserDir, which honours XDG_CONFIG_HOME and %APPDATA%), never in
 * the home folder of another Orchid. It never replaces a live Orchid's record, and on every stop
 * it removes the record only while it is still its own.
 */

const posix = process.platform !== "win32";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Every XDG folder in a temp folder of its own, and a temp home: an Orchid isolated as the issue describes. */
function isolated(): { home: string; env: NodeJS.ProcessEnv } {
  const home = tempDir();
  const env = { XDG_CONFIG_HOME: path.join(tempDir(), "config"), XDG_STATE_HOME: path.join(tempDir(), "state"), XDG_DATA_HOME: path.join(tempDir(), "data") };
  return { home, env };
}

/** A live process that is not this one, for "another Orchid", with its start token; stopped after the test. */
function otherProcess(): { pid: number; token: string | null } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  onCleanup(() => {
    child.kill();
  });
  const pid = child.pid!;
  for (let i = 0; i < 100 && osProcessProbe.startToken(pid) === undefined; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  return { pid, token: osProcessProbe.startToken(pid) ?? null };
}

function writeRecord(file: string, body: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
}

const recordAt = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { dir: string; pid: number; token: string | null };

describe("where supervise keeps its record (#495)", () => {
  it("with XDG_CONFIG_HOME set, writes nothing in the home folder", () => {
    const { home, env } = isolated();
    stubHome(home);
    recordRunningUserDir(env, "linux", home);
    expect(readdirSync(home)).toEqual([]);
    expect(recordAt(path.join(env.XDG_CONFIG_HOME!, "orchid", "running-dir"))).toMatchObject({ dir: orchidUserDir(env, "linux", home), pid: process.pid });
  });

  it("two Orchids with their own XDG_CONFIG_HOME on one home keep two records, neither clobbering the other", () => {
    const home = tempDir();
    const a = { XDG_CONFIG_HOME: path.join(tempDir(), "a") };
    const b = { XDG_CONFIG_HOME: path.join(tempDir(), "b") };
    recordRunningUserDir(a, "linux", home);
    recordRunningUserDir(b, "linux", home);
    expect(recordAt(runningUserDirRecord(a, "linux", home)).dir).toBe(orchidUserDir(a, "linux", home));
    expect(recordAt(runningUserDirRecord(b, "linux", home)).dir).toBe(orchidUserDir(b, "linux", home));
    expect(existsSync(path.join(home, ".config"))).toBe(false);
    // One stopping leaves the other's.
    clearRunningUserDir(home, a, "linux");
    expect(existsSync(runningUserDirRecord(a, "linux", home))).toBe(false);
    expect(existsSync(runningUserDirRecord(b, "linux", home))).toBe(true);
  });

  it("is %APPDATA%\\orchid\\running-dir on Windows", () => {
    const appData = path.join(tempDir(), "AppData", "Roaming");
    expect(runningUserDirRecord({ APPDATA: appData, XDG_CONFIG_HOME: path.join(tempDir(), "x") }, "win32", tempDir())).toBe(path.join(appData, "orchid", "running-dir"));
  });
});

describe.runIf(posix)("a record another Orchid owns (#495)", () => {
  it("is kept when it names a live Orchid using the same folder, and never cleared by this one", () => {
    const { home, env } = isolated();
    const other = otherProcess();
    const file = runningUserDirRecord(env, "linux", home);
    const dir = orchidUserDir(env, "linux", home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(file, { dir, ...other });
    recordRunningUserDir(env, "linux", home);
    expect(recordAt(file)).toEqual({ dir, ...other });
    clearRunningUserDir(home, env, "linux");
    expect(recordAt(file)).toEqual({ dir, ...other });
  });

  it("refuses to start, saying which Orchid, when a live Orchid's record there names another folder", () => {
    const { home, env } = isolated();
    const other = otherProcess();
    const elsewhere = path.join(tempDir(), "orchid");
    mkdirSync(elsewhere, { mode: 0o700 });
    const file = runningUserDirRecord(env, "linux", home);
    writeRecord(file, { dir: elsewhere, ...other });
    expect(() => recordRunningUserDir(env, "linux", home)).toThrow(SetupProblem);
    expect(() => recordRunningUserDir(env, "linux", home)).toThrow(`Another Orchid (process ${other.pid}) is running`);
    expect(recordAt(file)).toEqual({ dir: elsewhere, ...other });
  });

  it("is taken over when its Orchid is gone", () => {
    const { home, env } = isolated();
    const file = runningUserDirRecord(env, "linux", home);
    const dir = orchidUserDir(env, "linux", home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(file, { dir, pid: NO_SUCH_PID, token: null });
    recordRunningUserDir(env, "linux", home);
    expect(recordAt(file)).toMatchObject({ dir, pid: process.pid });
  });

  it("is not cleared when it has this pid but another process's start token (a reused pid)", () => {
    const { home, env } = isolated();
    const file = runningUserDirRecord(env, "linux", home);
    const dir = orchidUserDir(env, "linux", home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(file, { dir, pid: process.pid, token: "not-this-process" });
    clearRunningUserDir(home, env, "linux");
    expect(existsSync(file)).toBe(true);
  });
});

// Every stop of `orchid supervise` removes its own record and never another's.
describe.skipIf(!posix)("orchid supervise on a failed start (#495)", () => {
  async function supervise(args: string[], home: string, env: NodeJS.ProcessEnv): Promise<number> {
    stubHome(home);
    return runCli(["supervise", "--no-keeper", "--no-discord", ...args], { cwd: tempRepo(), env: testEnv(env), home, out: () => {}, err: () => {}, echoRuns: false });
  }
  /** A record left by an Orchid that is gone: supervise takes it over, so it is gone after a stop only if supervise wrote and then removed its own. */
  function staleRecord(home: string, env: NodeJS.ProcessEnv): string {
    const file = runningUserDirRecord(env, "linux", home);
    const dir = orchidUserDir(env, "linux", home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(file, { dir, pid: NO_SUCH_PID, token: null });
    return file;
  }

  it("a plain error removes its own record, and nothing is written in the home folder", async () => {
    const { home, env } = isolated();
    const file = staleRecord(home, env);
    expect(await supervise(["--watch-only", "--projects", path.join(tempDir(), "missing.json")], home, env)).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  it("a setup problem removes its own record", async () => {
    const { home, env } = isolated();
    const file = staleRecord(home, env);
    const secrets = path.join(tempDir(), "orchid", ".env");
    mkdirSync(secrets, { recursive: true });
    const { EXIT_CONFIG } = await import("../../src/setup/setup-problem.js");
    expect(await supervise([], home, { ...env, ORCHID_ENV_FILE: secrets })).toBe(EXIT_CONFIG);
    expect(existsSync(file)).toBe(false);
  });

  it("never removes a live Orchid's record", async () => {
    const { home, env } = isolated();
    const other = otherProcess();
    const file = runningUserDirRecord(env, "linux", home);
    const dir = orchidUserDir(env, "linux", home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(file, { dir, ...other });
    expect(await supervise(["--watch-only", "--projects", path.join(tempDir(), "missing.json")], home, env)).toBe(1);
    expect(recordAt(file)).toEqual({ dir, ...other });
  });
});
