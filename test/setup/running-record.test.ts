import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { osProcessProbe } from "../../src/jobs/process-probe.js";
import { clearRunningUserDir, recordRunningUserDir } from "../../src/setup/env.js";
import { orchidUserDir, ownerUserDir, readRunningRecord, readRunningRecordFile, runningUserDirRecord, runsSupervise } from "../../src/setup/user-paths.js";
import { userDirCheck } from "../../src/setup/doctor.js";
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

/**
 * A live process that is not this one, with its start token; stopped after the test. By default it
 * looks like another Orchid (its arguments end in an orchid main.js and supervise, as runsSupervise
 * reads them); `{ supervise: false }` makes it any other process.
 */
function otherProcess(o: { supervise?: boolean } = {}): { pid: number; token: string | null } {
  const args = o.supervise === false ? [] : [path.join(tempDir(), "orchid", "dist", "cli", "main.js"), "supervise", "--no-keeper"];
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", ...args], { stdio: "ignore" });
  onCleanup(() => {
    child.kill();
  });
  const pid = child.pid!;
  for (let i = 0; i < 100 && osProcessProbe.startToken(pid) === undefined; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  return { pid, token: osProcessProbe.startToken(pid) ?? null };
}

function writeRecord(file: string, body: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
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

  it("is not trusted, and is replaced, when it names a folder other than the one it is in", () => {
    const { home, env } = isolated();
    const other = otherProcess();
    const elsewhere = path.join(tempDir(), "orchid");
    mkdirSync(elsewhere, { mode: 0o700 });
    const file = runningUserDirRecord(env, "linux", home);
    writeRecord(file, { dir: elsewhere, ...other });
    expect(readRunningRecordFile(file)).toMatchObject({ state: "untrusted", reason: expect.stringContaining("not the folder it is in") });
    recordRunningUserDir(env, "linux", home);
    expect(recordAt(file)).toMatchObject({ dir: orchidUserDir(env, "linux", home), pid: process.pid });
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

// Review of #499: this shell's own folder may be one the running Orchid's sandbox does not deny.
describe.runIf(posix)("what the owner's commands read (#495)", () => {
  /** The #188 case: the service sets no XDG_CONFIG_HOME and records itself in ~/.config/orchid; the shell sets one. */
  function serviceAndShell(): { home: string; shell: NodeJS.ProcessEnv; serviceDir: string; shellFile: string } {
    const home = tempDir();
    recordRunningUserDir({}, "linux", home);
    const shell = { XDG_CONFIG_HOME: path.join(tempDir(), "shell-config") };
    const shellFile = runningUserDirRecord(shell, "linux", home);
    mkdirSync(path.dirname(shellFile), { recursive: true, mode: 0o700 });
    return { home, shell, serviceDir: orchidUserDir({}, "linux", home), shellFile };
  }

  it("ignores a record planted in the shell's folder that names another folder, even with a live pid", () => {
    const { home, shell, serviceDir, shellFile } = serviceAndShell();
    const planted = path.join(tempDir(), "orchid");
    mkdirSync(planted, { mode: 0o700 });
    writeRecord(shellFile, { dir: planted, ...otherProcess() });
    expect(ownerUserDir(shell, "linux", home)).toBe(serviceDir);
    // With no service record either, the shell's own folder, never the planted one.
    const lone = tempDir();
    const loneFile = runningUserDirRecord(shell, "linux", lone);
    writeRecord(loneFile, { dir: planted, ...otherProcess() });
    expect(ownerUserDir(shell, "linux", lone)).toBe(orchidUserDir(shell, "linux", lone));
  });

  it("uses a live default record when the shell's folder holds a stale or untrusted one", () => {
    const { home, shell, serviceDir, shellFile } = serviceAndShell();
    writeRecord(shellFile, { dir: path.dirname(shellFile), pid: NO_SUCH_PID, token: null });
    expect(ownerUserDir(shell, "linux", home)).toBe(serviceDir);
    expect(readRunningRecord(shell, "linux", home)).toMatchObject({ state: "ok", dir: serviceDir });
    writeRecord(shellFile, "not json");
    expect(ownerUserDir(shell, "linux", home)).toBe(serviceDir);
  });

  // Re-review of #499: a record in the shell's folder naming that folder, and a live pid that is no Orchid.
  it.runIf(process.platform === "linux")("does not trust a record naming a live process that is not orchid supervise (pid 1)", () => {
    const { home, shell, serviceDir, shellFile } = serviceAndShell();
    writeRecord(shellFile, { dir: path.dirname(shellFile), pid: 1, token: osProcessProbe.startToken(1) ?? null });
    expect(readRunningRecordFile(shellFile)).toMatchObject({ state: "untrusted", reason: expect.stringContaining("not `orchid supervise`") });
    expect(ownerUserDir(shell, "linux", home)).toBe(serviceDir);
    expect(userDirCheck(shell, "linux", home)?.detail).toContain(serviceDir);
    // The same for any other process.
    writeRecord(shellFile, { dir: path.dirname(shellFile), ...otherProcess({ supervise: false }) });
    expect(readRunningRecordFile(shellFile).state).toBe("untrusted");
  });

  it("tells orchid supervise from other commands by its arguments", () => {
    const probe = (argv: string[] | undefined) => ({ commandLine: () => argv });
    expect(runsSupervise(NO_SUCH_PID, probe(["/usr/bin/node", "/home/me/.local/share/orchid/app/dist/cli/main.js", "supervise", "--child"]))).toBe(true);
    expect(runsSupervise(NO_SUCH_PID, probe(["/usr/bin/orchid", "supervise"]))).toBe(true);
    expect(runsSupervise(NO_SUCH_PID, probe(["/sbin/init", "splash"]))).toBe(false);
    expect(runsSupervise(NO_SUCH_PID, probe(["supervise", "/etc/service/orchid"]))).toBe(false);
    expect(runsSupervise(NO_SUCH_PID, probe(["/usr/bin/orchid", "status"]))).toBe(false);
    // Where arguments can't be read, the pid and token are all there is.
    expect(runsSupervise(NO_SUCH_PID, probe(undefined))).toBe(true);
  });

  it.runIf(process.platform === "linux")("with two live Orchids on different folders, uses the default one and the doctor warns", () => {
    const { home, shell, serviceDir, shellFile } = serviceAndShell();
    const other = otherProcess();
    writeRecord(shellFile, { dir: path.dirname(shellFile), ...other });
    expect(readRunningRecordFile(shellFile).state).toBe("ok");
    expect(ownerUserDir(shell, "linux", home)).toBe(serviceDir);
    const c = userDirCheck(shell, "linux", home)!;
    expect(c).toMatchObject({ name: "Orchid's folder", level: "warn" });
    expect(c.detail).toContain("two running Orchids use different private folders");
    expect(c.detail).toContain(path.dirname(shellFile));
    expect(c.detail).toContain(`your dashboard commands use ${serviceDir}`);
  });

  it("still reports a stale record for the doctor when none is live", () => {
    const home = tempDir();
    const shell = { XDG_CONFIG_HOME: path.join(tempDir(), "shell-config") };
    const file = runningUserDirRecord(shell, "linux", home);
    writeRecord(file, { dir: path.dirname(file), pid: NO_SUCH_PID, token: null });
    expect(readRunningRecord(shell, "linux", home)).toMatchObject({ state: "stale", file });
  });
});

// Every stop of `orchid supervise` removes its own record and never another's.
describe.skipIf(!posix)("orchid supervise on a failed start (#495)", () => {
  async function supervise(args: string[], home: string, env: NodeJS.ProcessEnv): Promise<number> {
    stubHome(home);
    return runCli(["supervise", "--no-keeper", "--no-discord", ...args], { cwd: tempRepo(), env: testEnv(env), home, out: () => {}, err: () => {}, echoRuns: false });
  }
  /**
   * A projects file whose one project is not a git repository: a plain error after the record is
   * written (a missing or malformed projects file is a setup problem since #489, exit EXIT_CONFIG).
   */
  function notARepoProjects(): string {
    const file = path.join(tempDir(), "projects.json");
    writeFileSync(file, JSON.stringify([{ name: "nowhere", root: path.join(tempDir(), "no-such-folder") }]));
    return file;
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
    expect(await supervise(["--watch-only", "--projects", notARepoProjects()], home, env)).toBe(1);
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
    expect(await supervise(["--watch-only", "--projects", notARepoProjects()], home, env)).toBe(1);
    expect(recordAt(file)).toEqual({ dir, ...other });
  });
});
