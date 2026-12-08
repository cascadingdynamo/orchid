import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Account } from "../../src/streams/account.js";
import { foldPendingSpend, pendingSpent, recordSpend } from "../../src/streams/spend.js";
import { onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";

/** Renames fail while `disk.full` is set, as on a full disk: the pending file's rewrite cannot land. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (disk.full) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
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
});
