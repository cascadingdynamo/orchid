import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import Database, { inWriteTransaction, LOCK_WAIT_WINDOWS, sqlShape, waitingUntil } from "../../src/db/sqlite.js";
import { tempDir } from "../helpers.js";
import { contend } from "./contend.js";
import { budget } from "../time-budget.js";

/**
 * #438 (#317): every connection and every write waits for another process's write lock instead of
 * answering "database is locked". SQLite's own busy wait gives up after the busy timeout in total,
 * even while other writers keep taking turns with the lock: a waiter polls, and a writer that just
 * committed takes the lock again at once. So the wait in src/db/sqlite.ts goes on while other
 * connections keep committing, and fails only when the holder is stuck.
 *
 * The contention is staged in this process (test/db/contend.ts), not left to another process's
 * schedule: whether another process commits within one busy timeout depends on how the machine
 * schedules it, and a loaded CI runner can stall it for longer (the first version of these tests
 * failed that way). A staged busy attempt behaves as SQLite's does: it fails with SQLITE_BUSY after
 * the whole statement string up to the busy one ran, and another connection commits in between
 * when the holder is making progress.
 */

function fresh(busyTimeoutMs = 150): { file: string; db: Database } {
  const file = path.join(tempDir(), "t.db");
  const db = new Database(file, { busyTimeoutMs });
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  return { file, db };
}

const mine = (db: Database) => (db.prepare("SELECT COUNT(*) AS n FROM t WHERE v = 'me'").get() as { n: number }).n;

/** Every way Database takes the write lock outside a transaction, so each must wait. */
const WRITES: Record<string, { match: RegExp; write: (db: Database) => void; check: (db: Database) => void }> = {
  "transaction() (BEGIN IMMEDIATE)": { match: /^BEGIN IMMEDIATE$/, write: (db) => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())(), check: (db) => expect(mine(db)).toBe(1) },
  "transaction().exclusive": { match: /^BEGIN EXCLUSIVE$/, write: (db) => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).exclusive(), check: (db) => expect(mine(db)).toBe(1) },
  "prepare().run on its own": { match: /VALUES \('me'\)/, write: (db) => db.prepare("INSERT INTO t (v) VALUES ('me')").run(), check: (db) => expect(mine(db)).toBe(1) },
  "exec on its own": { match: /VALUES \('me'\)/, write: (db) => db.exec("INSERT INTO t (v) VALUES ('me')"), check: (db) => expect(mine(db)).toBe(1) },
  "pragma() that writes": { match: /^PRAGMA user_version = 3$/, write: (db) => void db.pragma("user_version = 3"), check: (db) => expect(db.pragma("user_version", { simple: true })).toBe(3) },
};

describe("every write waits for another process's lock (#438)", () => {
  for (const [name, { match, write, check }] of Object.entries(WRITES)) {
    it(`${name} waits through busy timeouts while the other writer keeps committing`, () => {
      const { file, db } = fresh();
      try {
        const other = contend(file, { match, times: 3, progress: true });
        write(db);
        expect(other.busy).toBe(3);
        check(db);
      } finally {
        db.close();
      }
    });

    it(`${name} answers 'database is locked' after one busy timeout when the holder is stuck`, () => {
      const { file, db } = fresh();
      try {
        const other = contend(file, { match, times: 3, progress: false });
        expect(() => write(db)).toThrow(/^database is locked$/);
        expect(other.busy).toBe(1);
        expect(db.inTransaction).toBe(false);
        expect(inWriteTransaction()).toBe(false);
      } finally {
        db.close();
      }
    });
  }

  it("counts SQLITE_BUSY_SNAPSHOT (517) as busy: it waits while the other writer keeps committing", () => {
    const { file, db } = fresh();
    try {
      const other = contend(file, { match: /^BEGIN IMMEDIATE$/, times: 3, progress: true, errcode: 517 });
      WRITES["transaction() (BEGIN IMMEDIATE)"]!.write(db);
      expect(other.busy).toBe(3);
      expect(mine(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("SQLite's own busy wait: a real holder that never commits gets 'database is locked', not an endless wait", async () => {
    const { file, db } = fresh();
    // Holds BEGIN IMMEDIATE until killed: the write returning at all shows it did not wait for it.
    const script = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN IMMEDIATE");
process.stdout.write("holding\\n");
setInterval(() => {}, 1000);
`;
    const p = spawn(process.execPath, ["-e", script, file]);
    const exited = new Promise<void>((resolve) => p.on("exit", () => resolve()));
    try {
      await new Promise<void>((resolve) => p.stdout.on("data", (d) => String(d).includes("holding") && resolve()));
      expect(() => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())()).toThrow(/database is locked/);
      expect(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).toThrow(/database is locked/);
      expect(db.inTransaction).toBe(false);
    } finally {
      p.kill();
      await exited;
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

describe("several statements in one exec run once (#438 review)", () => {
  it("runs them in one waited transaction, so a lock lost between them never runs the first one twice", () => {
    const { file, db } = fresh();
    try {
      // Run one by one, the first statement commits; then the lock goes to another writer, which
      // keeps committing past a busy timeout, so the second statement fails busy.
      const first = "INSERT INTO t (v) VALUES ('a')";
      const other = contend(file, { match: /VALUES \('b'\)/, times: 1, progress: true, before: (sql) => (sql.startsWith(first) ? first : undefined) });
      db.exec(`${first}; INSERT INTO t (v) VALUES ('b')`);
      expect(other.busy).toBe(0); // in one transaction, no statement of it waits for the lock
      expect(db.prepare("SELECT v, COUNT(*) AS n FROM t WHERE v <> 'other' GROUP BY v ORDER BY v").all()).toEqual([
        { v: "a", n: 1 },
        { v: "b", n: 1 },
      ]);
    } finally {
      db.close();
    }
  });

  it("waits for the lock at the BEGIN of that transaction", () => {
    const { file, db } = fresh();
    try {
      const other = contend(file, { match: /^BEGIN IMMEDIATE$/, times: 2, progress: true });
      db.exec("INSERT INTO t (v) VALUES ('a'); INSERT INTO t (v) VALUES ('b')");
      expect(other.busy).toBe(2);
      expect(db.prepare("SELECT COUNT(*) AS n FROM t WHERE v <> 'other'").get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});

describe("a write's wait has limits (#438 review)", () => {
  it(`gives up after ${LOCK_WAIT_WINDOWS} busy timeouts in a row while another writer never lets the lock go`, () => {
    const { file, db } = fresh(50);
    try {
      // One busy attempt more than the cap is staged, so the write would get the lock on the next
      // try: it fails only because the wait stopped at the cap.
      const other = contend(file, { match: /VALUES \('me'\)/, times: LOCK_WAIT_WINDOWS + 1, progress: true });
      expect(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run()).toThrow(new RegExp(`^database is locked: waited ${LOCK_WAIT_WINDOWS} busy timeouts \\(${LOCK_WAIT_WINDOWS * 50} ms\\)`));
      expect(other.busy).toBe(LOCK_WAIT_WINDOWS);
      expect(mine(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("stops at a caller's deadline (waitingUntil), as withLease's wait needs", () => {
    const { file, db } = fresh();
    try {
      // Each busy attempt takes 50 ms on the clock contend drives, so a 120 ms deadline has passed
      // when the third one ends: the wait stops there, well short of the cap's ten.
      const other = contend(file, { match: /^BEGIN IMMEDIATE$/, times: Number.POSITIVE_INFINITY, progress: true, advanceMs: 50 });
      const start = performance.now();
      expect(() => waitingUntil(start + 120, () => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())())).toThrow(/^database is locked$/);
      expect(other.busy).toBe(3);
      expect(performance.now() - start).toBeCloseTo(150, 6);
      expect(inWriteTransaction()).toBe(false);
      // The deadline ends with the call: the next wait has none.
      expect(() => db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('me')").run())()).toThrow(new RegExp(`waited ${LOCK_WAIT_WINDOWS} busy timeouts`));
      expect(other.busy).toBe(3 + LOCK_WAIT_WINDOWS);
    } finally {
      db.close();
    }
  });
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
