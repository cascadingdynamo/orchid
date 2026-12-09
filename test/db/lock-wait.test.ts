import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import Database, { inWriteTransaction, LOCK_WAIT_WINDOWS, sqlShape, waitingUntil } from "../../src/db/sqlite.js";
import { tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * #438 (#317): every connection and every write waits for another process's write lock instead of
 * answering "database is locked". SQLite's own busy wait gives up after the busy timeout in total,
 * even while other writers keep taking turns with the lock: a waiter polls, and a writer that just
 * committed takes the lock again at once. So the wait in src/db/sqlite.ts goes on while other
 * connections keep committing, and fails only when the holder is stuck.
 */

/**
 * Another process holding the write lock for `ms`. `busy`: it commits a small write every 20 ms and
 * takes the lock again at once, as `task add` processes do one after another. Otherwise it holds
 * one transaction the whole time, as a stuck process would. Resolves once it holds the lock.
 */
function holder(file: string, ms: number, busy: boolean) {
  const script = `
const { DatabaseSync } = require("node:sqlite");
const [file, ms, busy] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 5000");
const sleep = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);
const end = Date.now() + Number(ms);
db.exec("BEGIN IMMEDIATE");
process.stdout.write("holding\\n");
if (busy === "1") {
  while (Date.now() < end) {
    db.prepare("INSERT INTO t (v) VALUES ('other')").run();
    sleep(20);
    db.exec("COMMIT; BEGIN IMMEDIATE"); // one call: the lock is free only between the two statements
  }
} else sleep(Number(ms));
db.exec("COMMIT");
db.close();
`;
  const p = spawn(process.execPath, ["-e", script, file, String(ms), busy ? "1" : "0"]);
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const holding = new Promise<void>((resolve) => p.stdout.on("data", (d) => String(d).includes("holding") && resolve()));
  const done = new Promise<{ code: number | null; err: string }>((resolve) => p.on("close", (code) => resolve({ code, err })));
  return { holding, done, stop: () => p.kill() };
}

function fresh(busyTimeoutMs = 150): { file: string; db: Database } {
  const file = path.join(tempDir(), "t.db");
  const db = new Database(file, { busyTimeoutMs });
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  return { file, db };
}

/** Every way Database writes outside a transaction, so each must wait. */
const WRITES: Record<string, (db: Database) => void> = {
  "transaction() (BEGIN IMMEDIATE)": (db) => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())(),
  "transaction().exclusive": (db) => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).exclusive(),
  "prepare().run on its own": (db) => db.prepare("INSERT INTO t (v) VALUES ('me')").run(),
  "exec on its own": (db) => db.exec("INSERT INTO t (v) VALUES ('me')"),
};

describe("every write waits for another process's lock (#438)", () => {
  for (const [name, write] of Object.entries(WRITES)) {
    it(`${name} waits past the busy timeout while the other writer keeps committing`, async () => {
      const { file, db } = fresh();
      try {
        // The other process holds the lock for ~5 busy timeouts, freeing it only for an instant
        // between its commits: SQLite's busy wait alone gives up after the first 150 ms.
        const other = holder(file, 750, true);
        await other.holding;
        const start = Date.now();
        write(db);
        expect(Date.now() - start).toBeGreaterThan(150);
        expect((await other.done).code).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS n FROM t WHERE v = 'me'").get()).toEqual({ n: 1 });
      } finally {
        db.close();
      }
    }, budget(20_000, "starts a node process that holds the write lock"));
  }

  it("still answers 'database is locked' when the holder is stuck, after one busy timeout, not when it lets go", async () => {
    const { file, db } = fresh();
    try {
      const other = holder(file, 3000, false);
      await other.holding;
      const start = Date.now();
      expect(() => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())()).toThrow(/database is locked/);
      expect(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).toThrow(/database is locked/);
      expect(Date.now() - start).toBeLessThan(2500);
      expect(db.inTransaction).toBe(false);
      expect((await other.done).code).toBe(0);
    } finally {
      db.close();
    }
  }, budget(20_000, "starts a node process that holds the write lock"));

  it("refuses a write in a deferred transaction every time: SQLite cannot wait for a lock taken mid-transaction", () => {
    const { db } = fresh();
    try {
      expect(() => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).deferred()).toThrow(/readonly/);
      expect(() => db.transaction(() => db.transaction(() => db.exec("INSERT INTO t (v) VALUES ('me')"))()).deferred()).toThrow(/readonly/);
      expect(db.transaction(() => db.prepare("SELECT COUNT(*) AS n FROM t").get()).deferred()).toEqual({ n: 0 });
      expect(db.inTransaction).toBe(false);
      // The connection writes again once the deferred transaction is over, whether it ended or threw.
      db.prepare("INSERT INTO t (v) VALUES ('me')").run();
      expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("refuses to open a connection that would not wait", () => {
    const file = path.join(tempDir(), "t.db");
    for (const busyTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => new Database(file, { busyTimeoutMs })).toThrow(/busyTimeoutMs/);
    }
  });
});

/**
 * Another process that grabs the write lock the instant it comes free: it never sleeps in SQLite's
 * busy handler but tries again at once. It then keeps the lock for 300 ms (three of this process's
 * busy timeouts), committing every 20 ms, and leaves it free for 60 ms. So when this process commits
 * a slow statement, the other one has the lock before the next statement, and keeps it past a whole
 * busy timeout while committing.
 */
function grabber(file: string, ms: number) {
  const script = `
const { DatabaseSync } = require("node:sqlite");
const [file, ms] = process.argv.slice(1);
const db = new DatabaseSync(file);
const sleep = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);
const end = Date.now() + Number(ms);
let said = false;
while (Date.now() < end) {
  try { db.exec("BEGIN IMMEDIATE"); } catch { continue; }
  if (!said) { process.stdout.write("holding\\n"); said = true; }
  const turn = Date.now() + 300;
  while (Date.now() < turn) {
    db.prepare("INSERT INTO t (v) VALUES ('other')").run();
    sleep(20);
    db.exec("COMMIT; BEGIN IMMEDIATE");
  }
  db.exec("COMMIT");
  sleep(60);
}
db.close();
`;
  const p = spawn(process.execPath, ["-e", script, file, String(ms)]);
  const holding = new Promise<void>((resolve) => p.stdout.on("data", (d) => String(d).includes("holding") && resolve()));
  const done = new Promise<number | null>((resolve) => p.on("close", (code) => resolve(code)));
  return { holding, done };
}

describe("several statements in one exec run once (#438 review)", () => {
  it("runs them in one waited transaction, so a lock lost between them never runs the first one twice", async () => {
    const { file, db } = fresh(100);
    try {
      const other = grabber(file, 6000);
      await other.holding;
      // The first statement holds the lock while it counts (tens of ms), so the other process is
      // trying for the lock the moment it commits, and takes it before the second statement.
      const slow = (v: string) => `INSERT INTO t (v) SELECT '${v}' FROM (WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 200000) SELECT max(x) FROM n)`;
      for (let i = 0; i < 10; i++) db.exec(`${slow(`a${i}`)}; INSERT INTO t (v) VALUES ('b${i}')`);
      expect(await other.done).toBe(0);
      const twice = db.prepare("SELECT v, COUNT(*) AS n FROM t WHERE v <> 'other' GROUP BY v HAVING n <> 1").all();
      expect(twice).toEqual([]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM t WHERE v <> 'other'").get()).toEqual({ n: 20 });
    } finally {
      db.close();
    }
  }, budget(30_000, "starts a node process that keeps taking the write lock"));
});

describe("a write's wait has limits (#438 review)", () => {
  it(`gives up after ${LOCK_WAIT_WINDOWS} busy timeouts in a row while another writer never lets the lock go`, async () => {
    const { file, db } = fresh(50);
    const other = holder(file, 20_000, true);
    try {
      await other.holding;
      // The other writer frees the lock only between two statements of one call, so a try that
      // lands there is rare, and then that write rightly succeeds: try again, up to five times.
      let refused: Error | undefined;
      for (let i = 0; i < 5 && !refused; i++) {
        const start = Date.now();
        try {
          db.prepare("INSERT INTO t (v) VALUES ('me')").run();
        } catch (err) {
          refused = err as Error;
          const took = Date.now() - start;
          expect(took).toBeGreaterThanOrEqual(LOCK_WAIT_WINDOWS * 50 - 50);
          expect(took).toBeLessThan(LOCK_WAIT_WINDOWS * 50 * 4);
        }
      }
      expect(refused?.message).toMatch(new RegExp(`^database is locked: waited ${LOCK_WAIT_WINDOWS} busy timeouts`));
      expect(db.inTransaction).toBe(false);
    } finally {
      other.stop();
      await other.done;
      db.close();
    }
  }, budget(20_000, "starts a node process that holds the write lock"));

  it("stops at a caller's deadline (waitingUntil), as withLease's wait needs", async () => {
    const { file, db } = fresh(100);
    const other = holder(file, 20_000, true);
    try {
      await other.holding;
      // As above, a try that lands between the other writer's statements rightly succeeds: try again.
      let refused: Error | undefined;
      for (let i = 0; i < 5 && !refused; i++) {
        const start = performance.now();
        try {
          waitingUntil(start + 250, () => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())());
        } catch (err) {
          refused = err as Error;
          const took = performance.now() - start;
          expect(took).toBeGreaterThanOrEqual(250);
          expect(took).toBeLessThan(LOCK_WAIT_WINDOWS * 100);
        }
      }
      // SQLite's own error, not the cap's: the deadline came first.
      expect(refused?.message).toBe("database is locked");
      expect(inWriteTransaction()).toBe(false);
    } finally {
      other.stop();
      await other.done;
      db.close();
    }
  }, budget(20_000, "starts a node process that holds the write lock"));

  it("a PRAGMA that writes waits too", async () => {
    const { file, db } = fresh();
    try {
      const other = holder(file, 750, true);
      await other.holding;
      db.pragma("user_version = 3");
      expect(db.pragma("user_version", { simple: true })).toBe(3);
      expect((await other.done).code).toBe(0);
    } finally {
      db.close();
    }
  }, budget(20_000, "starts a node process that holds the write lock"));
});

describe("get and all only read (#438 review)", () => {
  const WRITES_THROUGH_A_READ = [
    "INSERT INTO t (v) VALUES ('x')",
    "UPDATE t SET v = 'y'",
    "DELETE FROM t",
    "REPLACE INTO t (id, v) VALUES (1, 'x')",
    "INSERT INTO t (v) VALUES ('x') RETURNING id",
    "WITH n AS (SELECT 1) INSERT INTO t (v) SELECT 'x' FROM n",
    "with recursive n(i) as (select 1) update t set v = 'z'",
    "  /* a comment */ insert into t (v) values ('x')",
    "CREATE TABLE u (a)",
    "DROP TABLE IF EXISTS u",
    "PRAGMA user_version = 3",
    "PRAGMA main.user_version = 3",
    "PRAGMA user_version(3)",
    "PRAGMA wal_checkpoint",
    "PRAGMA wal_checkpoint(TRUNCATE)",
    "PRAGMA optimize",
    "VACUUM",
    "ANALYZE",
    "SELECT 1; INSERT INTO t (v) VALUES ('x')",
  ];
  const READS = [
    "SELECT * FROM t",
    "select 'INSERT INTO t' AS s -- DELETE FROM t",
    "SELECT \"insert\" FROM (SELECT 1 AS \"insert\")",
    "WITH n AS (SELECT 1 AS a) SELECT a FROM n",
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT i FROM n",
    "VALUES (1), (2)",
    "EXPLAIN QUERY PLAN INSERT INTO t (v) VALUES ('x')",
    "SELECT replace(v, 'a', 'b') AS r FROM t",
    "PRAGMA user_version",
    "PRAGMA main.user_version",
    "PRAGMA table_info(t)",
    "PRAGMA main.table_info(t)",
    "PRAGMA data_version",
  ];

  it("refuses each form of a write through get or all, before it runs", () => {
    const { db } = fresh();
    try {
      for (const sql of WRITES_THROUGH_A_READ) {
        expect(sqlShape(sql).reads, sql).toBe(false);
        expect(() => db.prepare(sql).get(), sql).toThrow(/only read/);
        expect(() => db.prepare(sql).all(), sql).toThrow(/only read/);
      }
      expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 0 });
      expect(db.pragma("user_version", { simple: true })).toBe(0);
    } finally {
      db.close();
    }
  });

  it("lets each form of a read through", () => {
    const { db } = fresh();
    try {
      for (const sql of READS) {
        expect(sqlShape(sql).reads, sql).toBe(true);
        expect(() => db.prepare(sql).all(), sql).not.toThrow();
      }
    } finally {
      db.close();
    }
  });

  it("counts statements past strings and comments", () => {
    expect(sqlShape("SELECT ';' AS s -- ; not a statement").statements).toBe(1);
    expect(sqlShape("INSERT INTO t (v) VALUES ('a'); INSERT INTO t (v) VALUES ('b');").statements).toBe(2);
    expect(sqlShape("/* ; */ SELECT 1 ;  ").statements).toBe(1);
    expect(sqlShape("COMMIT").transactionControl).toBe(true);
  });
});

describe("the driver stays inside Database (#438 review)", () => {
  it("is private: no module reaches it, so the compiler keeps every write on the waiting methods", () => {
    const { db } = fresh();
    try {
      expect((db as unknown as { raw?: unknown }).raw).toBeUndefined();
      expect(Object.keys(db)).not.toContain("raw");
    } finally {
      db.close();
    }
  });

  it("a deferred transaction whose query_only switch throws leaks neither the transaction nor the count", () => {
    const { db } = fresh();
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, sql: string) {
      if (sql === "PRAGMA query_only = ON") throw new Error("query_only failed");
      return exec.call(this, sql);
    });
    try {
      expect(() => db.transaction(() => db.prepare("SELECT 1 AS a").get()).deferred()).toThrow("query_only failed");
      expect(inWriteTransaction()).toBe(false);
      expect(db.inTransaction).toBe(false);
    } finally {
      spy.mockRestore();
      db.close();
    }
  });
});
