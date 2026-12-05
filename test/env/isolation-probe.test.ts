import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import Database from "../../src/db/sqlite.js";
import { defaultJobsDbPath } from "../../src/jobs/queue.js";
import { orchidEnvFile } from "../../src/setup/env.js";
import { accountFromEnv, defaultAccountDbPath } from "../../src/streams/account.js";
import { updateStateFile } from "../../src/update/update.js";
import { isProtected, PROTECTED_VAR, SANDBOX_VAR } from "../global-setup.js";

/**
 * What every test file sees, whatever the parent process had set (bug #3). This file runs in the
 * normal suite and again from isolation.test.ts with a poisoned parent environment
 * (VITEST_PROBE_POISON names the fake account database the parent pointed ORCHID_ACCOUNT_DB at).
 */
describe("test environment isolation", () => {
  const guarded = JSON.parse(process.env[PROTECTED_VAR] ?? "[]") as string[];
  const realState = path.join(os.homedir(), ".local", "state");

  it("has no ORCHID_* variables", () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith("ORCHID_"))).toEqual([]);
    expect(accountFromEnv()).toBeUndefined();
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

  it("refuses to open a database at the real state path", () => {
    expect(guarded).toContain(path.join(realState, "orchid"));
    expect(() => new Database(path.join(realState, "orchid", "account.db"))).toThrow(/Test isolation/);
    expect(() => new Database(path.join(realState, "orchid", "jobs.db"))).toThrow(/Test isolation/);
  });

  it.runIf(process.env.VITEST_PROBE_POISON)("refuses the account database the parent named", () => {
    const poison = process.env.VITEST_PROBE_POISON!;
    const holding = Object.entries(process.env).filter(([k, v]) => v === poison && k !== "VITEST_PROBE_POISON");
    expect(holding).toEqual([]);
    expect(() => new Database(poison)).toThrow(/Test isolation/);
  });
});
