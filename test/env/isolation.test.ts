import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { orchidEnvFile } from "../../src/setup/env.js";
import { userReleaseFile } from "../../src/release/omit.js";
import { canonical, GIT_CONFIG, isolateEnv, isProtected, mainCheckout, prepare, PROTECTED_VAR, protectedPaths, REAL_HOME_VAR, REAL_TMP_VAR, SANDBOX_VAR, tempSpaceProblem } from "../global-setup.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});
function temp(): string {
  const t = mkdtempSync(path.join(os.tmpdir(), "orchid-isolation-"));
  temps.push(t);
  return t;
}

describe("isolateEnv and protectedPaths", () => {
  it("removes every ORCHID_* variable and moves the state, config and home folders", () => {
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { ORCHID_ACCOUNT_DB: "/x/account.db", ORCHID_ROLE: "orchestrator", ORCHID_ROOT: "/p", PATH: "/bin", XDG_STATE_HOME: "/real", HOME: "/home/u" };
    isolateEnv(env, sandbox);
    expect(Object.keys(env).filter((k) => k.startsWith("ORCHID_"))).toEqual([]);
    expect(env.PATH).toBe("/bin");
    expect(env.XDG_STATE_HOME).toBe(path.join(sandbox, "state"));
    expect(env.XDG_CONFIG_HOME).toBe(path.join(sandbox, "config"));
    expect(env.HOME).toBe(path.join(sandbox, "home"));
    expect(env.USERPROFILE).toBe(env.HOME);
    expect(existsSync(env.HOME!)).toBe(true);
  });

  it("gives the suite its own temp folder, removed with the sandbox (#196)", () => {
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { TMPDIR: "/real-tmp", TMP: "/real-tmp", TEMP: "/real-tmp", HOME: "/home/u" };
    isolateEnv(env, sandbox);
    for (const k of ["TMPDIR", "TMP", "TEMP"]) expect(env[k], k).toBe(path.join(sandbox, "tmp"));
    expect(existsSync(env.TMPDIR!)).toBe(true);
  });

  it("turns off git's background maintenance in the suite's repositories (#218, #259)", () => {
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/u", GIT_CONFIG_GLOBAL: "/home/u/elsewhere.gitconfig" };
    isolateEnv(env, sandbox);
    expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
    // Git sees the suite's global config through the sandbox home.
    const read = (key: string) => execFileSync("git", ["config", "--global", "--get", key], { env: { ...env, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" }).trim();
    expect(read("maintenance.auto")).toBe("false");
    expect(read("gc.auto")).toBe("0");
    expect(readFileSync(path.join(env.HOME!, ".gitconfig"), "utf8")).toBe(GIT_CONFIG);
  });

  it("stops the run with a plain reason when the temp folder is nearly full (#196)", () => {
    const mb = 1024 * 1024;
    expect(tempSpaceProblem("/t", 256, { bavail: 300, bsize: mb })).toBeUndefined();
    expect(tempSpaceProblem("/t", 256, { bavail: 200, bsize: mb })).toBe(
      `The temp folder /t has 200 MB free, and the test suite needs about 256 MB there. Free some space in it (tsx's cache, ${path.join("/t", "tsx-*")}, can go), or point TMPDIR at a folder with room.`,
    );
  });

  it("guards the real home's state, the parent's ORCHID_* files and its project ledger", () => {
    const guarded = protectedPaths({ ORCHID_ACCOUNT_DB: "/elsewhere/account.db", ORCHID_ROOT: "/proj", XDG_STATE_HOME: "/xdg" }, "/home/u");
    expect(isProtected("/home/u/.local/state/orchid/account.db", guarded)).toBe(true);
    expect(isProtected("/home/u/.config/orchid/.env", guarded)).toBe(true);
    expect(isProtected("/xdg/orchid/jobs.db", guarded)).toBe(true);
    expect(isProtected("/elsewhere/account.db", guarded)).toBe(true);
    expect(isProtected("/proj/.orchid/orchid.db", guarded)).toBe(true);
    expect(isProtected("/tmp/orchid-test-1/repo/.orchid/orchid.db", guarded)).toBe(false);
    expect(isProtected(":memory:", guarded)).toBe(false);
  });

  it("guards the main checkout's ledger without ORCHID_ROOT, as projectPaths(cwd, {}) finds it", () => {
    const project = mainCheckout(repoRoot);
    expect(project).toBeTruthy();
    const guarded = protectedPaths({}, "/home/u", repoRoot);
    expect(isProtected(path.join(project!, ".orchid", "orchid.db"), guarded)).toBe(true);
  });

  it("sees through a symlink to a guarded folder", () => {
    const dir = temp();
    const real = path.join(dir, "real");
    mkdirSync(real);
    symlinkSync(real, path.join(dir, "link"), "dir");
    const guarded = [canonical(real)];
    expect(isProtected(path.join(dir, "link", "account.db"), guarded)).toBe(true);
    expect(isProtected(path.join(dir, "link", "not-yet", "jobs.db"), guarded)).toBe(true);
    expect(isProtected(path.join(dir, "other.db"), guarded)).toBe(false);
  });

  it("keeps the real paths a worker was given rather than its sandboxed folders", () => {
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { XDG_STATE_HOME: "/real-state", HOME: "/real-home" };
    prepare(env, true);
    const first = JSON.parse(env[PROTECTED_VAR]!) as string[];
    expect(env[REAL_HOME_VAR]).toBe("/real-home");
    rmSync(env[SANDBOX_VAR]!, { recursive: true, force: true });
    env[SANDBOX_VAR] = sandbox;
    prepare(env);
    expect(env[SANDBOX_VAR]).toBe(sandbox);
    expect(env[REAL_HOME_VAR]).toBe("/real-home");
    expect(JSON.parse(env[PROTECTED_VAR]!)).toEqual(first);
    expect(first).toContain(canonical("/real-state/orchid"));
    expect(first).toContain(canonical("/real-home/.local/state/orchid"));
    expect(first).not.toContain(canonical(path.join(sandbox, "state", "orchid")));
  });
});

describe("where a run makes its sandbox", () => {
  it("makes every fresh sandbox in the outermost run's temp folder, never inside a parent's", () => {
    const real = temp();
    const env: NodeJS.ProcessEnv = { HOME: "/real-home", [REAL_TMP_VAR]: real };
    const sandbox = prepare(env, true);
    temps.push(sandbox);
    expect(path.dirname(sandbox)).toBe(realpathSync.native(real));
    // Its TMPDIR points inside the sandbox, but the next fresh run still goes beside it.
    expect(env.TMPDIR).toBe(path.join(sandbox, "tmp"));
    expect(env[REAL_TMP_VAR]).toBe(real);
    const next = prepare(env, true);
    temps.push(next);
    expect(path.dirname(next)).toBe(realpathSync.native(real));
  });

  it("records the temp folder the outermost run started with", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/real-home" };
    const sandbox = prepare(env, true);
    temps.push(sandbox);
    expect(env[REAL_TMP_VAR]).toBe(os.tmpdir());
  });
});

describe("a run started from a supervised session", () => {
  it("never touches the account database the parent's ORCHID_ACCOUNT_DB names, nor its home", () => {
    const dir = temp();
    const poison = path.join(dir, "real-account", "account.db");
    const realState = path.join(dir, "real-state");
    const realHome = path.join(dir, "real-home");
    mkdirSync(realHome);
    const marker = path.join(dir, "probe-ran");
    // The parent: a supervised session, as `orchid supervise` starts it. No VITEST_* from this run.
    const env: NodeJS.ProcessEnv = {};
    // The real temp folder is not Orchid state; it keeps the nested run's sandbox out of this one's.
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("VITEST") || k === REAL_TMP_VAR) env[k] = v;
    Object.assign(env, {
      ORCHID_ACCOUNT_DB: poison,
      ORCHID_ROOT: path.join(dir, "real-project"),
      ORCHID_ROLE: "orchestrator",
      ORCHID_SESSION_ID: "real-session",
      ORCHID_SUPERVISED: "1",
      ORCHID_PLUGIN_DIR: path.join(dir, "plugin"),
      ORCHID_JOBS_DB: path.join(dir, "real-jobs.db"),
      XDG_STATE_HOME: realState,
      HOME: realHome,
      USERPROFILE: realHome,
      VITEST_PROBE_POISON: poison,
      VITEST_PROBE_MARKER: marker,
    });
    // limit.test.ts saves usage readings through the account, so it would write the poisoned path.
    const r = spawnSync(process.execPath, [path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"), "run", "test/env/isolation-probe.test.ts", "test/supervisor/limit.test.ts"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 110_000,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(existsSync(marker)).toBe(true);
    // The nested run's sandbox sits beside this run's, not inside its temp folder: Windows paths stay short.
    const nested = canonical(readFileSync(marker, "utf8"));
    const parent = canonical(process.env[SANDBOX_VAR]!);
    expect(nested.startsWith(parent + path.sep), nested).toBe(false);
    expect(path.dirname(nested)).toBe(canonical(process.env[REAL_TMP_VAR]!));
    expect(existsSync(poison)).toBe(false);
    expect(existsSync(path.dirname(poison))).toBe(false);
    expect(existsSync(path.join(realState, "orchid"))).toBe(false);
    expect(existsSync(path.join(dir, "real-jobs.db"))).toBe(false);
    // Vitest itself keeps a token in ~/.local/share/vitest before any setup runs; only Orchid's folders matter.
    const written = readdirSync(realHome, { recursive: true }).map(String);
    expect(written.filter((p) => p.split(path.sep).includes("orchid"))).toEqual([]);
  }, 120_000);
});

describe("user-level config in tests", () => {
  it("resolves Orchid's user folder, and the release omit list, inside the test sandbox", () => {
    const sandbox = process.env[SANDBOX_VAR]!;
    expect(sandbox).toBeTruthy();
    const folder = process.platform === "win32" ? path.join(sandbox, "appdata") : path.join(sandbox, "config");
    expect(canonical(userReleaseFile())).toBe(canonical(path.join(folder, "orchid", "release.json")));
    expect(canonical(orchidEnvFile()).startsWith(canonical(sandbox) + path.sep)).toBe(true);
  });
});

