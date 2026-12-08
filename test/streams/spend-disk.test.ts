import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { Account } from "../../src/streams/account.js";
import { foldPendingSpend, pendingSpent, recordSpend } from "../../src/streams/spend.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/** Renames onto the pending-spend file fail while `disk.full` is set, as on a full disk; other files are untouched. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (disk.full && String(to).endsWith("spend-pending.json")) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    fs.renameSync(from, to);
  };
  return { ...fs, renameSync, default: { ...fs, renameSync } };
});

describe("API spend when the disk and the account fail together (#223)", () => {
  it("the account refuses the turn and the pending file cannot be rewritten: the account still gets the turn", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = new Account(path.join(tempDir(), "account.db"));
    onCleanup(() => account.close());
    const dir = tempDir();
    const pending = path.join(dir, "spend-pending.json");
    vi.spyOn(account, "addSpend").mockImplementationOnce(() => {
      // The disk fills up while the account is busy: the rewrite after the ledger commit fails.
      disk.full = true;
      throw new Error("SQLITE_BUSY: database is locked");
    });
    try {
      expect(() => recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending })).toThrow(/ENOSPC/);
    } finally {
      disk.full = false;
    }
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(account.spent("2026-12")).toBe(0);
    // The turn written before the ledger commit is still there; the failed rewrite left no temp file.
    expect(pendingSpent(pending, "2026-12", "api", "account")).toBe(2);
    expect(readdirSync(dir)).toEqual(["spend-pending.json"]);
    foldPendingSpend({ ledger, account, root: paths.root, pending });
    // The account gets the turn once; the ledger counts it a second time (over, never under).
    expect(account.spent("2026-12")).toBe(2);
    expect(ledger.apiSpent("2026-12")).toBe(4);
    expect(existsSync(pending)).toBe(false);
  });

  it("the pending file cannot be written before the ledger: the ledger and account still get the turn, and the error is thrown", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = new Account(path.join(tempDir(), "account.db"));
    onCleanup(() => account.close());
    const dir = tempDir();
    const pending = path.join(dir, "spend-pending.json");
    const last = new Map<string, number>();
    const rec = (cost: number) => recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost, last, now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending });
    disk.full = true;
    try {
      expect(() => rec(2)).toThrow(/ENOSPC/);
    } finally {
      disk.full = false;
    }
    // Not held only in memory: both have it, once.
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(account.spent("2026-12")).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
    // The next total counts from this one.
    expect(rec(3).delta).toBe(1);
    expect(ledger.apiSpent("2026-12")).toBe(3);
    expect(account.spent("2026-12")).toBe(3);
  });

  it("on API billing, a pending file that cannot be written stops API work, with the turn in the ledger", async () => {
    const project = testProject(tempRepo());
    const apiBudget = { monthlyUsd: 100 };
    writeFileSync(path.join(project.paths.root, "orchid.config.json"), JSON.stringify({ allowApiBilling: true, apiBudget }));
    const config: OrchidConfig = { ...DEFAULT_CONFIG, allowApiBilling: true, apiBudget };
    const runner = new FakeSessionRunner((_m, s) => {
      s.cost = (s.cost ?? 0) + 6;
    });
    const supervisor = testSupervisor({ project, config, runner, billing: "api", checkpointTimeoutMs: 500, restartDelayMs: 5, limitCheckMs: 5, idleCheckMs: 5, now: () => Date.parse("2026-12-08T10:00:00Z") });
    const alerts: string[] = [];
    supervisor.on({ alert: (t, opt) => !t.startsWith("Context window:") && !opt?.told && alerts.push(t) });
    disk.full = true;
    onCleanup(() => {
      disk.full = false;
    });
    await supervisor.start();
    const start = Date.now();
    while (!(supervisor.state === "limited" && project.ledger.getSetting("usage.limit") !== undefined)) {
      if (Date.now() - start > 3000) throw new Error("Timed out waiting for the stop");
      await new Promise((r) => setTimeout(r, 5));
    }
    disk.full = false;
    expect(alerts).toEqual([expect.stringContaining("ENOSPC")]);
    expect(project.ledger.apiSpent("2026-12")).toBe(6);
  });
});
