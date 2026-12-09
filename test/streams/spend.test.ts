import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import Database, { inWriteTransaction } from "../../src/db/sqlite.js";
import { Account } from "../../src/streams/account.js";
import { foldPendingSpend, monthOf, nextMonthStart, pendingSpent, recordSpend } from "../../src/streams/spend.js";
import { onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";

function openAccount(): Account {
  const a = new Account(path.join(tempDir(), "account.db"));
  onCleanup(() => a.close());
  return a;
}

describe("API spend (#142)", () => {
  it("names the calendar month in UTC and finds the start of the next one", () => {
    expect(monthOf(Date.parse("2026-12-31T23:59:59Z"))).toBe("2026-12");
    expect(monthOf(Date.parse("2027-01-01T00:00:00Z"))).toBe("2027-01");
    expect(new Date(nextMonthStart(Date.parse("2026-12-08T10:00:00Z"))).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(new Date(nextMonthStart(Date.parse("2027-02-28T23:00:00Z"))).toISOString()).toBe("2027-03-01T00:00:00.000Z");
  });

  it("the ledger keeps a session's cost and the project's spend per month", () => {
    const { ledger } = testProject(tempRepo());
    ledger.startSession("s1", "startup");
    ledger.setSessionCost("s1", 1.25);
    expect(ledger.getSession("s1")!.cost_usd).toBe(1.25);
    expect(ledger.apiSpent("2026-12")).toBe(0);
    ledger.addApiSpent("2026-12", 0.5);
    ledger.addApiSpent("2026-12", 0.25);
    ledger.addApiSpent("2027-01", 2);
    expect(ledger.apiSpent("2026-12")).toBe(0.75);
    expect(ledger.apiSpent("2027-01")).toBe(2);
  });

  it("keeps API and subscription spend apart, and reads an unparsable value as NaN", () => {
    const { ledger } = testProject(tempRepo());
    ledger.addSpent("2026-12", "subscription", 50);
    ledger.addSpent("2026-12", "api", 2);
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(ledger.spent("2026-12", "subscription")).toBe(50);
    ledger.setSetting("api.spent.2026-12", "oops");
    expect(ledger.apiSpent("2026-12")).toBeNaN();
    ledger.setSetting("api.spent.2026-12", "-3");
    expect(ledger.apiSpent("2026-12")).toBeNaN();
    for (const bad of ["Infinity", "", "  ", "1e999"]) {
      ledger.setSetting("api.spent.2026-11", bad);
      expect(ledger.apiSpent("2026-11"), JSON.stringify(bad)).toBeNaN();
    }
    // No value yet is no spend.
    expect(ledger.apiSpent("2026-10")).toBe(0);
    // A corrupt value is left as it is, for the owner to see, never overwritten.
    ledger.addSpent("2026-12", "api", 1);
    expect(ledger.getSetting("api.spent.2026-12")).toBe("-3");
  });

  it("the account sums only API spend for the API total", () => {
    const a = openAccount();
    a.addSpend("/p/a", "2026-12", 100, "subscription");
    a.addSpend("/p/b", "2026-12", 3, "api");
    a.addSpend("/p/a", "2026-12", 1, "api");
    expect(a.spent("2026-12")).toBe(4);
    expect(a.spent("2026-12", "/p/a")).toBe(1);
    expect(a.spent("2026-12", "/p/a", "subscription")).toBe(100);
  });

  it("the account adds each project's month and sums them", () => {
    const a = openAccount();
    a.addSpend("/p/a", "2026-12", 1);
    a.addSpend("/p/a", "2026-12", 0.5);
    a.addSpend("/p/b", "2026-12", 2);
    a.addSpend("/p/b", "2026-11", 9);
    expect(a.spent("2026-12")).toBe(3.5);
    expect(a.spent("2026-12", "/p/a")).toBe(1.5);
    expect(a.spent("2026-10")).toBe(0);
  });

  it("records the change in a process's running total, and a lower total as a new count", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const now = Date.parse("2026-12-08T10:00:00Z");
    ledger.startSession("s1", "startup");
    const last = new Map<string, number>();
    const rec = (cost: number) => recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost, last, now, billing: "api" }).delta;
    expect(rec(0.5)).toBe(0.5);
    expect(rec(0.75)).toBe(0.25);
    // The CLI started counting again (a /clear, a crash result with zeroes): never a negative spend.
    expect(rec(0.2)).toBe(0.2);
    expect(rec(0)).toBe(0);
    expect(ledger.getSession("s1")!.cost_usd).toBeCloseTo(0.95);
    expect(ledger.apiSpent("2026-12")).toBeCloseTo(0.95);
    expect(account.spent("2026-12")).toBeCloseTo(0.95);
  });

  it("keeps the last running total only once the ledger has the turn, so a failed write is counted on the next turn", () => {
    const { ledger, paths } = testProject(tempRepo());
    const last = new Map<string, number>();
    const rec = (cost: number) => recordSpend({ ledger, root: paths.root, sessionId: "s1", cost, last, now: Date.parse("2026-12-08T10:00:00Z"), billing: "api" }).delta;
    expect(rec(1)).toBe(1);
    vi.spyOn(ledger, "transaction").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    expect(() => rec(3)).toThrow(/SQLITE_BUSY/);
    // The failed turn's $2 is not lost: the next total counts from the last one recorded.
    expect(rec(3.5)).toBe(2.5);
    expect(ledger.apiSpent("2026-12")).toBe(3.5);
  });

  it("holds a turn the ledger refused in a pending file, counts it, and folds it in once the ledger takes writes", () => {
    const { ledger, paths } = testProject(tempRepo());
    const pending = path.join(tempDir(), "spend-pending.json");
    const now = Date.parse("2026-12-08T10:00:00Z");
    const rec = (sessionId: string, cost: number) => recordSpend({ ledger, root: paths.root, sessionId, cost, last: new Map(), now, billing: "api", pending });
    rec("s1", 5);
    vi.spyOn(ledger, "transaction").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    expect(() => rec("s1", 8)).toThrow(/SQLITE_BUSY/);
    expect(ledger.apiSpent("2026-12")).toBe(5);
    expect(pendingSpent(pending, "2026-12", "api")).toBe(8);
    expect(pendingSpent(pending, "2026-12", "subscription")).toBe(0);
    // A later session (a resume) folds it in with its own first turn.
    rec("s2", 1);
    expect(ledger.apiSpent("2026-12")).toBe(14);
    expect(existsSync(pending)).toBe(false);
    expect(pendingSpent(pending, "2026-12", "api")).toBe(0);
  });

  it("folds pending spend on its own, and reads a pending file it cannot parse as unreadable", () => {
    const { ledger, paths } = testProject(tempRepo());
    const pending = path.join(tempDir(), "spend-pending.json");
    writeFileSync(pending, JSON.stringify([{ sessionId: "s1", month: "2026-12", billing: "api", usd: 3 }]));
    foldPendingSpend({ ledger, root: paths.root, pending });
    expect(ledger.apiSpent("2026-12")).toBe(3);
    expect(existsSync(pending)).toBe(false);
    writeFileSync(pending, "{not json");
    expect(pendingSpent(pending, "2026-12", "api")).toBeNaN();
    writeFileSync(pending, JSON.stringify([{ month: "2026-12", billing: "api", usd: "x" }]));
    expect(pendingSpent(pending, "2026-12", "api")).toBeNaN();
  });

  it("keeps a folded entry the account refused, for the account only, until the account takes it", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    writeFileSync(pending, JSON.stringify([{ sessionId: "s1", month: "2026-12", billing: "api", usd: 3 }]));
    vi.spyOn(account, "addSpend").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    const r = foldPendingSpend({ ledger, account, root: paths.root, pending });
    expect(r.accountError?.message).toMatch(/SQLITE_BUSY/);
    // The ledger has it; the account does not yet, so it stays pending for the account alone.
    expect(ledger.apiSpent("2026-12")).toBe(3);
    expect(account.spent("2026-12")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "api")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "api", "account")).toBe(3);
    expect(foldPendingSpend({ ledger, account, root: paths.root, pending }).accountError).toBeUndefined();
    expect(ledger.apiSpent("2026-12")).toBe(3);
    expect(account.spent("2026-12")).toBe(3);
    expect(existsSync(pending)).toBe(false);
  });

  it("writes the turn to the pending file before the ledger: a kill after the ledger commit counts it twice at worst, never loses it (#223)", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    const real = ledger.transaction.bind(ledger);
    vi.spyOn(ledger, "transaction").mockImplementationOnce((fn) => {
      // At the ledger write, the turn is already on disk.
      expect(pendingSpent(pending, "2026-12", "api")).toBe(2);
      real(fn);
      // The process dies right after the ledger commit, before the account write.
      throw new Error("killed");
    });
    expect(() => recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending })).toThrow("killed");
    expect(account.spent("2026-12")).toBe(0);
    // The next run folds the file: the account gets the turn once; the ledger counts it a second time.
    foldPendingSpend({ ledger, account, root: paths.root, pending });
    expect(account.spent("2026-12")).toBe(2);
    expect(ledger.apiSpent("2026-12")).toBe(4);
    expect(existsSync(pending)).toBe(false);
  });

  it("a turn the account refuses at turn end waits for the account alone, and reaches it on the next fold (#223)", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    vi.spyOn(account, "addSpend").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    const r = recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending });
    expect(r).toMatchObject({ delta: 2, apiHeldForAccount: true });
    expect(r.accountError?.message).toMatch(/SQLITE_BUSY/);
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(account.spent("2026-12")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "api")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "api", "account")).toBe(2);
    expect(foldPendingSpend({ ledger, account, root: paths.root, pending })).toEqual({ delta: 2 });
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(account.spent("2026-12")).toBe(2);
    expect(existsSync(pending)).toBe(false);
  });

  it("an account refusal partway through a batch keeps only the rest: entries the account took are not sent again (#223)", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    writeFileSync(
      pending,
      JSON.stringify([
        { sessionId: "s0", month: "2026-12", billing: "api", usd: 1 },
        { sessionId: "s0", month: "2026-12", billing: "api", usd: 2 },
      ]),
    );
    const real = account.addSpend.bind(account);
    let calls = 0;
    const add = vi.spyOn(account, "addSpend").mockImplementation((...a) => {
      if (++calls === 2) throw new Error("SQLITE_BUSY: database is locked");
      real(...a);
    });
    const r = recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 4, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending });
    expect(r.accountError?.message).toMatch(/SQLITE_BUSY/);
    // The first entry reached the account; the second and the turn wait for it.
    expect(account.spent("2026-12")).toBe(1);
    expect(ledger.apiSpent("2026-12")).toBe(7);
    expect(pendingSpent(pending, "2026-12", "api")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "api", "account")).toBe(6);
    add.mockClear();
    foldPendingSpend({ ledger, account, root: paths.root, pending });
    expect(add.mock.calls.map((c) => c[2])).toEqual([2, 4]);
    expect(account.spent("2026-12")).toBe(7);
    expect(ledger.apiSpent("2026-12")).toBe(7);
    expect(existsSync(pending)).toBe(false);
  });

  it("a turn end with entries the ledger has already adds them to the account only (#223)", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    writeFileSync(pending, JSON.stringify([{ sessionId: "s0", month: "2026-12", billing: "api", usd: 3, inLedger: true }]));
    const r = recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending });
    expect(r).toEqual({ delta: 2 });
    expect(ledger.apiSpent("2026-12")).toBe(2);
    expect(account.spent("2026-12")).toBe(5);
    expect(existsSync(pending)).toBe(false);
  });

  it("sends API spend to the account before subscription spend, so a refused subscription entry holds no API spend (#223)", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    const pending = path.join(tempDir(), "spend-pending.json");
    writeFileSync(pending, JSON.stringify([{ sessionId: "s0", month: "2026-12", billing: "subscription", usd: 5 }]));
    const real = account.addSpend.bind(account);
    vi.spyOn(account, "addSpend").mockImplementation((root, month, usd, billing) => {
      if (billing === "subscription") throw new Error("SQLITE_BUSY: database is locked");
      real(root, month, usd, billing);
    });
    const r = recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api", pending });
    expect(r.accountError?.message).toMatch(/SQLITE_BUSY/);
    expect(r.apiHeldForAccount).toBe(false);
    expect(account.spent("2026-12")).toBe(2);
    expect(pendingSpent(pending, "2026-12", "api", "account")).toBe(0);
    expect(pendingSpent(pending, "2026-12", "subscription", "account")).toBe(5);
  });

  it("an account database from before the billing column keeps its rows as API spend", () => {
    const file = path.join(tempDir(), "account.db");
    const old = new Database(file, { busyTimeoutMs: 5000 });
    old.exec("CREATE TABLE spend (root TEXT NOT NULL, month TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (root, month)); INSERT INTO spend VALUES ('/p/a', '2026-12', 4);");
    old.close();
    const a = new Account(file);
    onCleanup(() => a.close());
    expect(a.spent("2026-12")).toBe(4);
    a.addSpend("/p/a", "2026-12", 1, "api");
    a.addSpend("/p/a", "2026-12", 2, "subscription");
    expect(a.spent("2026-12")).toBe(5);
    expect(a.spent("2026-12", undefined, "subscription")).toBe(2);
  });

  it("migrates the old spend table inside a counted write transaction, rolling back on a throw (#379)", () => {
    const file = path.join(tempDir(), "account.db");
    const old = new Database(file, { busyTimeoutMs: 5000 });
    old.exec("CREATE TABLE spend (root TEXT NOT NULL, month TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (root, month)); INSERT INTO spend VALUES ('/p/a', '2026-12', 4);");
    old.close();
    // The migration's rebuild runs under the write lock, so code that must never run there sees it.
    const seen: boolean[] = [];
    const exec = Database.prototype.exec;
    const spy = vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
      if (sql.includes("spend_new")) {
        seen.push(inWriteTransaction());
        if (seen.length === 1) throw new Error("disk full");
      }
      return exec.call(this, sql);
    });
    try {
      expect(() => new Account(file)).toThrow("disk full");
      expect(inWriteTransaction()).toBe(false);
      const a = new Account(file);
      onCleanup(() => a.close());
      expect(a.spent("2026-12")).toBe(4);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([true, true]);
  });

  it("works without an account database", () => {
    const { ledger, paths } = testProject(tempRepo());
    ledger.startSession("s1", "startup");
    recordSpend({ ledger, root: paths.root, sessionId: "s1", cost: 1, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api" });
    expect(ledger.apiSpent("2026-12")).toBe(1);
  });

  it("records a subscription turn apart from API spend", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = openAccount();
    recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 5, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "subscription" });
    expect(ledger.apiSpent("2026-12")).toBe(0);
    expect(ledger.spent("2026-12", "subscription")).toBe(5);
    expect(ledger.getSession("s1")!.cost_usd).toBe(5);
    expect(account.spent("2026-12")).toBe(0);
    expect(account.spent("2026-12", undefined, "subscription")).toBe(5);
  });

  it("returns an account write failure instead of throwing, with the project's spend recorded", () => {
    const { ledger, paths } = testProject(tempRepo());
    const account = new Account(path.join(tempDir(), "account.db"));
    account.close();
    const r = recordSpend({ ledger, account, root: paths.root, sessionId: "s1", cost: 2, last: new Map(), now: Date.parse("2026-12-08T10:00:00Z"), billing: "api" });
    expect(r.delta).toBe(2);
    expect(r.accountError).toBeInstanceOf(Error);
    expect(ledger.apiSpent("2026-12")).toBe(2);
  });
});
