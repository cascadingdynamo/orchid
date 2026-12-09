import { execFileSync, spawnSync } from "node:child_process";
import { budget } from "../time-budget.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { orchidEnvFile } from "../../src/setup/env.js";
import { userReleaseFile } from "../../src/release/omit.js";
import { agentSocketPath } from "../../src/daemon/rpc.js";
import { canonical, checkoutFromGitFiles, deepestSocket, GIT_CONFIG, isolateEnv, isProtected, longestTemp, machineStateFolder, mainCheckout, prepare, PROTECTED_VAR, protectedPaths, REAL_HOME_VAR, REAL_TMP_VAR, SANDBOX_TEMP, SANDBOX_VAR, SOCKET_TAIL, socketPathMax, suiteTemp, suiteTempFolder, tempSpaceProblem } from "../global-setup.js";
import { tempDir, tempRepo } from "../helpers.js";
import { mainRepoRoot } from "../../src/git/worktrees.js";
import { orchidScratchDir } from "../../src/setup/user-paths.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
/** The nested run's budget: a second vitest, with its own startup, global setup and two test files (91 s once on Windows CI). */
const NESTED_RUN = budget(120_000, "starts a nested vitest run of two test files under a poisoned environment");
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
    for (const k of ["TMPDIR", "TMP", "TEMP"]) expect(env[k], k).toBe(path.join(sandbox, SANDBOX_TEMP));
    expect(existsSync(env.TMPDIR!)).toBe(true);
  });

  it("gives each vitest worker slot its own temp folder, and the run's main process the plain one (#317)", () => {
    expect(suiteTempFolder("/s", { VITEST_POOL_ID: "3" })).toBe(path.join("/s", `${SANDBOX_TEMP}3`));
    expect(suiteTempFolder("/s", { VITEST_POOL_ID: "12" })).toBe(path.join("/s", `${SANDBOX_TEMP}12`));
    expect(suiteTempFolder("/s", {})).toBe(path.join("/s", SANDBOX_TEMP));
    expect(suiteTempFolder("/s", { VITEST_POOL_ID: "../x" })).toBe(path.join("/s", SANDBOX_TEMP));
  });

  it("gives each worker slot an empty machine of its own for every file, so no file sees another's queue or account (#354)", () => {
    expect(machineStateFolder("/s", { VITEST_POOL_ID: "3" })).toBe(path.join("/s", "h3"));
    expect(machineStateFolder("/s", {})).toBe("/s");
    expect(machineStateFolder("/s", { VITEST_POOL_ID: "../x" })).toBe("/s");
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/u", VITEST_POOL_ID: "4" };
    isolateEnv(env, sandbox);
    expect(env.HOME).toBe(path.join(sandbox, "h4", "home"));
    expect(env.XDG_STATE_HOME).toBe(path.join(sandbox, "h4", "state"));
    const left = path.join(env.XDG_STATE_HOME!, "orchid", "jobs.db");
    mkdirSync(path.dirname(left), { recursive: true });
    writeFileSync(left, "");
    // The next file in the slot starts without what this one left.
    isolateEnv({ HOME: "/home/u", VITEST_POOL_ID: "4" }, sandbox);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(path.join(sandbox, "h4", "home", ".gitconfig"))).toBe(true);
    // And this file has one now.
    expect(os.homedir().startsWith(machineStateFolder(process.env[SANDBOX_VAR]!, process.env) + path.sep)).toBe(true);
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
      `The temp folder /t has 200 MB free, and the test suite needs about 256 MB there. Free some space in it (tsx's cache, ${path.join("/t", "tsx-*")}, can go), or point TMPDIR at a folder with room whose path is at most ${longestTemp()} characters (a longer one is passed over for /tmp, to keep socket paths short).`,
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

  it("guards the main checkout's ledger from a worktree in Orchid's scratch folder, as a release tree is (#317 class 4)", () => {
    // A release runs the suite in a detached worktree in Orchid's scratch folder (src/release/tree.ts).
    // Orchid refuses git there unless this process pinned the tree, so its own lookup finds nothing.
    const main = tempRepo();
    mkdirSync(orchidScratchDir(), { recursive: true });
    const holder = mkdtempSync(path.join(orchidScratchDir(), "orchid-release-1-"));
    temps.push(holder);
    const wt = path.join(holder, "wt");
    execFileSync("git", ["worktree", "add", "-q", "--detach", wt, "HEAD"], { cwd: main });
    mkdirSync(path.join(wt, "deep", "er"), { recursive: true });
    expect(() => mainRepoRoot(wt)).toThrow(/scratch folder/);
    const real = realpathSync.native(main);
    for (const at of [wt, path.join(wt, "deep", "er")]) {
      expect(mainCheckout(at)).toBe(real);
      expect(isProtected(path.join(main, ".orchid", "orchid.db"), protectedPaths({}, "/home/u", at)), at).toBe(true);
    }
    expect(checkoutFromGitFiles(path.join(main, ".orchid", "x"))).toBe(real);
  });

  it("adds the project's ledger as the tests find it, whatever the real environment found (#317 class 4)", () => {
    const sandbox = temp();
    // A guard list made where Orchid's lookup failed: no project in it.
    const env: NodeJS.ProcessEnv = { HOME: "/real-home", [SANDBOX_VAR]: sandbox, [PROTECTED_VAR]: JSON.stringify([canonical("/real-home/.local/state/orchid")]) };
    prepare(env);
    const guarded = JSON.parse(env[PROTECTED_VAR]!) as string[];
    expect(guarded).toContain(canonical("/real-home/.local/state/orchid"));
    expect(guarded).toContain(canonical(path.join(mainCheckout(process.cwd())!, ".orchid")));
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
    expect(env.TMPDIR).toBe(path.join(sandbox, SANDBOX_TEMP));
    expect(env[REAL_TMP_VAR]).toBe(real);
    const next = prepare(env, true);
    temps.push(next);
    expect(path.dirname(next)).toBe(realpathSync.native(real));
  });

  it("records the temp folder the outermost run started with", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/real-home" };
    const sandbox = prepare(env, true);
    temps.push(sandbox);
    expect(env[REAL_TMP_VAR]).toBe(suiteTemp(os.tmpdir()));
  });
});

describe("socket paths under the suite's temp layout", () => {
  // macOS's TMPDIR, 49 characters: /var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/. Its real
  // path, which the sandbox takes, has /private in front: 56. /tmp is really /private/tmp there.
  const macTmp = "/private/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T";

  it("fits the deepest test socket in macOS's 103 bytes, passing a long TMPDIR over for /tmp", () => {
    expect(socketPathMax("darwin")).toBe(103);
    expect(suiteTemp(macTmp, "darwin")).toBe("/tmp");
    expect(Buffer.byteLength(deepestSocket("/private/tmp"))).toBeLessThanOrEqual(103);
    // The longest TMPDIR kept: its deepest socket fits with no byte to spare, one more does not.
    const longest = "/" + "d".repeat(longestTemp("darwin") - 1);
    expect(suiteTemp(longest, "darwin")).toBe(longest);
    expect(Buffer.byteLength(deepestSocket(longest))).toBe(103);
    expect(suiteTemp(longest + "d", "darwin")).toBe("/tmp");
  });

  it("keeps a Linux TMPDIR of up to 48 characters, and Windows's always (named pipes, not files)", () => {
    expect(longestTemp("linux")).toBe(48);
    expect(Buffer.byteLength(deepestSocket("/" + "d".repeat(47)))).toBe(107);
    expect(suiteTemp("C:\\Users\\" + "d".repeat(200), "win32")).toBe("C:\\Users\\" + "d".repeat(200));
  });

  it.skipIf(process.platform === "win32")("leaves every socket a test makes within SOCKET_TAIL of its temp folder", () => {
    // tempRepo()'s project socket, and sandbox-bwrap.test.ts's session sockets.
    const repo = tempRepo();
    const dir = path.dirname(repo);
    const tails = [path.relative(dir, agentSocketPath(repo)), path.join("code", "proj", ".orchid", "run", "A.sock")];
    for (const tail of tails) expect(Buffer.byteLength(tail) + 1, tail).toBeLessThanOrEqual(SOCKET_TAIL);
    // And in this run, a test's folder leaves that room.
    expect(Buffer.byteLength(tempDir()) + SOCKET_TAIL).toBeLessThanOrEqual(socketPathMax());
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
      // Killed before the test's own budget ends, so a stuck nested run reports its output.
      timeout: NESTED_RUN - 10_000,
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
  }, NESTED_RUN);
});

describe("user-level config in tests", () => {
  it("resolves Orchid's user folder, and the release omit list, inside the test sandbox", () => {
    const sandbox = process.env[SANDBOX_VAR]!;
    expect(sandbox).toBeTruthy();
    const state = machineStateFolder(sandbox, process.env);
    const folder = process.platform === "win32" ? path.join(state, "appdata") : path.join(state, "config");
    expect(canonical(userReleaseFile())).toBe(canonical(path.join(folder, "orchid", "release.json")));
    expect(canonical(orchidEnvFile()).startsWith(canonical(sandbox) + path.sep)).toBe(true);
  });
});

// #317 (tests that depend on the host): os.homedir() reads USERPROFILE on Windows, so a test that
// stubs HOME alone passes on Linux and fails on Windows. stubHome (test/helpers.ts) stubs both.
describe("stubbing the home folder", () => {
  it("goes through stubHome, never HOME alone", () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const stray = files(path.join(repoRoot, "test"))
      .filter((f) => path.basename(f) !== "helpers.ts")
      .filter((f) => /stubEnv\(\s*["'`]HOME["'`]/.test(readFileSync(f, "utf8")));
    expect(stray.map((f) => path.relative(repoRoot, f))).toEqual([]);
  });
});
