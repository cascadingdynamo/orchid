import { existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import Database from "../../src/db/sqlite.js";
import { defaultJobsDbPath } from "../../src/jobs/queue.js";
import { orchidEnvFile } from "../../src/setup/env.js";
import { accountFromEnv, defaultAccountDbPath } from "../../src/streams/account.js";
import { updateStateFile } from "../../src/update/update.js";
import { canonical, isProtected, machineStateFolder, mainCheckout, PROTECTED_VAR, REAL_HOME_VAR, SANDBOX_VAR } from "../global-setup.js";
import { testEnv } from "../helpers.js";

/**
 * What every test file sees, whatever the parent process had set (bug #3). This file runs in the
 * normal suite and again from isolation.test.ts with a poisoned parent environment
 * (VITEST_PROBE_POISON names the fake account database the parent pointed ORCHID_ACCOUNT_DB at).
 */
describe("test environment isolation", () => {
  const guarded = JSON.parse(process.env[PROTECTED_VAR] ?? "[]") as string[];
  const realHome = process.env[REAL_HOME_VAR]!;
  const realState = path.join(realHome, ".local", "state");

  it("has no ORCHID_* variables", () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith("ORCHID_"))).toEqual([]);
    expect(accountFromEnv()).toBeUndefined();
  });

  it("keeps npm and npx offline, with a cache inside the suite's sandbox (#454)", () => {
    expect(process.env.npm_config_offline).toBe("true");
    expect(process.env.npm_config_cache!.startsWith(process.env[SANDBOX_VAR]! + path.sep)).toBe(true);
  });

  it("resolves Orchid's machine-wide files inside the suite's sandbox", () => {
    const sandbox = process.env[SANDBOX_VAR]!;
    expect(sandbox).toBeTruthy();
    for (const file of [defaultAccountDbPath(), defaultJobsDbPath(), orchidEnvFile(), updateStateFile()]) {
      expect(file.startsWith(sandbox + path.sep), file).toBe(true);
      expect(file.startsWith(realState + path.sep), file).toBe(false);
      expect(isProtected(file, guarded), file).toBe(false);
    }
  });

  it("resolves them inside the sandbox even from a bare env object, as runCli tests pass one", async () => {
    const sandbox = process.env[SANDBOX_VAR]!;
    // This file's own machine state, inside the sandbox (#354).
    const state = machineStateFolder(sandbox, process.env);
    expect(state.startsWith(sandbox + path.sep), state).toBe(true);
    expect(os.homedir()).toBe(path.join(state, "home"));
    for (const env of [{}, testEnv()]) {
      for (const file of [defaultAccountDbPath(env), defaultJobsDbPath(env), orchidEnvFile(env), updateStateFile(env)]) {
        expect(file.startsWith(sandbox + path.sep), file).toBe(true);
        expect(isProtected(file, guarded), file).toBe(false);
      }
    }
    // `orchid run --queue` opens the machine-wide job queue at its default path.
    const out: string[] = [];
    const code = await runCli(["run", "--queue", "--json"], { cwd: process.cwd(), env: testEnv(), out: (t) => out.push(t), err: (t) => out.push(t) });
    expect(code, out.join("\n")).toBe(0);
    expect(existsSync(path.join(state, "home", ".local", "state", "orchid", "jobs.db"))).toBe(true);
  });

  it("refuses to open a database at the real state path or in the real project's ledger", () => {
    expect(realHome).toBeTruthy();
    expect(realHome).not.toBe(os.homedir());
    expect(guarded).toContain(canonical(path.join(realState, "orchid")));
    expect(() => new Database(path.join(realState, "orchid", "account.db"), { busyTimeoutMs: 5000 })).toThrow(/Test isolation/);
    expect(() => new Database(path.join(realState, "orchid", "jobs.db"), { busyTimeoutMs: 5000 })).toThrow(/Test isolation/);
    const project = mainCheckout(process.cwd());
    // From any worktree of the repository, a release tree in Orchid's scratch folder included (#317 class 4).
    if (project) expect(guarded).toContain(canonical(path.join(project, ".orchid")));
    if (project) expect(() => new Database(path.join(project, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 })).toThrow(/Test isolation/);
  });

  it.runIf(process.env.VITEST_PROBE_POISON)("refuses the account database the parent named", () => {
    const poison = process.env.VITEST_PROBE_POISON!;
    const holding = Object.entries(process.env).filter(([k, v]) => v === poison && k !== "VITEST_PROBE_POISON");
    expect(holding).toEqual([]);
    expect(() => new Database(poison, { busyTimeoutMs: 5000 })).toThrow(/Test isolation/);
    // Tells isolation.test.ts this check ran rather than being skipped, and where this run's sandbox was.
    if (process.env.VITEST_PROBE_MARKER) writeFileSync(process.env.VITEST_PROBE_MARKER, process.env[SANDBOX_VAR]!);
  });
});
