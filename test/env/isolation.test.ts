import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isolateEnv, isProtected, prepare, PROTECTED_VAR, protectedPaths, SANDBOX_VAR } from "../global-setup.js";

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
  it("removes every ORCHID_* variable and moves the state and config folders", () => {
    const env: NodeJS.ProcessEnv = { ORCHID_ACCOUNT_DB: "/x/account.db", ORCHID_ROLE: "orchestrator", ORCHID_ROOT: "/p", PATH: "/bin", XDG_STATE_HOME: "/real" };
    isolateEnv(env, "/sandbox");
    expect(Object.keys(env).filter((k) => k.startsWith("ORCHID_"))).toEqual([]);
    expect(env.PATH).toBe("/bin");
    expect(env.XDG_STATE_HOME).toBe(path.join("/sandbox", "state"));
    expect(env.XDG_CONFIG_HOME).toBe(path.join("/sandbox", "config"));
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

  it("keeps the real paths a worker was given rather than its sandboxed folders", () => {
    const sandbox = temp();
    const env: NodeJS.ProcessEnv = { XDG_STATE_HOME: "/real-state" };
    prepare(env, true);
    const first = JSON.parse(env[PROTECTED_VAR]!) as string[];
    rmSync(env[SANDBOX_VAR]!, { recursive: true, force: true });
    env[SANDBOX_VAR] = sandbox;
    prepare(env);
    expect(env[SANDBOX_VAR]).toBe(sandbox);
    expect(JSON.parse(env[PROTECTED_VAR]!)).toEqual(first);
    expect(first).toContain(path.resolve("/real-state/orchid"));
    expect(first).not.toContain(path.join(sandbox, "state", "orchid"));
  });
});

describe("a run started from a supervised session", () => {
  it("never touches the account database the parent's ORCHID_ACCOUNT_DB names", () => {
    const dir = temp();
    const poison = path.join(dir, "real-account", "account.db");
    const realState = path.join(dir, "real-state");
    // The parent: a supervised session, as `orchid supervise` starts it. No VITEST_* from this run.
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("VITEST")) env[k] = v;
    Object.assign(env, {
      ORCHID_ACCOUNT_DB: poison,
      ORCHID_ROOT: path.join(dir, "real-project"),
      ORCHID_ROLE: "orchestrator",
      ORCHID_SESSION_ID: "real-session",
      ORCHID_SUPERVISED: "1",
      ORCHID_PLUGIN_DIR: path.join(dir, "plugin"),
      ORCHID_JOBS_DB: path.join(dir, "real-jobs.db"),
      XDG_STATE_HOME: realState,
      VITEST_PROBE_POISON: poison,
    });
    // limit.test.ts saves usage readings through the account, so it would write the poisoned path.
    const r = spawnSync(process.execPath, [path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=verbose", "test/env/isolation-probe.test.ts", "test/supervisor/limit.test.ts"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 110_000,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/✓ .*refuses the account database the parent named/);
    expect(existsSync(poison)).toBe(false);
    expect(existsSync(path.dirname(poison))).toBe(false);
    expect(existsSync(path.join(realState, "orchid"))).toBe(false);
    expect(existsSync(path.join(dir, "real-jobs.db"))).toBe(false);
  }, 120_000);
});
