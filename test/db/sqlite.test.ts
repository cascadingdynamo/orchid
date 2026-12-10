import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import Database, { inWriteTransaction } from "../../src/db/sqlite.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "orchid-sqlite-"));
  db = new Database(path.join(dir, "t.db"), { busyTimeoutMs: 5000 });
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const count = () => (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;

describe("sqlite wrapper", () => {
  it("prepares each SQL text once and reuses the statement (#248)", () => {
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
    for (let i = 0; i < 5; i++) db.prepare("INSERT INTO t (v) VALUES (?)").run(String(i));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(count()).toBe(5);
    // A statement only ever runs to completion (no iterate), so a reused one can't be caught mid-read.
    expect("iterate" in db.prepare("SELECT v FROM t")).toBe(false);
    spy.mockRestore();
  });

  it("keeps the statement cache bounded, and a closed database drops it", () => {
    for (let i = 0; i < 1000; i++) expect(db.prepare(`SELECT ${i} AS n`).get()).toEqual({ n: i });
    expect(db.cachedStatements).toBeLessThanOrEqual(256);
    db.close();
    expect(db.cachedStatements).toBe(0);
  });

  it("has no bare open: the shared options are a required argument (#174)", () => {
    // @ts-expect-error a bare open skips the busy timeout and WAL, so it does not compile
    expect(() => new Database(path.join(dir, "bare.db"))).toThrow();
  });

  it("binds positional and bare named parameters", () => {
    db.prepare("INSERT INTO t (v) VALUES (?)").run("a");
    db.prepare("INSERT INTO t (v) VALUES (@v)").run({ v: "b" });
    expect((db.prepare("SELECT v FROM t ORDER BY id").all() as { v: string }[]).map((r) => r.v)).toEqual(["a", "b"]);
    expect(db.prepare("SELECT v FROM t WHERE id = ?").get(99)).toBeUndefined();
  });

  it("takes the write lock when a transaction begins, so a read then a write never meets a stale snapshot (#317)", () => {
    // Two openers of one file, as two orchid processes are. A deferred BEGIN would read first, let
    // the other writer commit, then fail at once with "database is locked" (no busy wait helps).
    const file = path.join(dir, "shared.db");
    const a = new Database(file, { busyTimeoutMs: 50 });
    const b = new Database(file, { busyTimeoutMs: 50 });
    try {
      a.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
      const blocked: string[] = [];
      a.transaction(() => {
        a.prepare("SELECT COUNT(*) FROM t").get();
        try {
          b.prepare("INSERT INTO t (v) VALUES ('b')").run();
        } catch (err) {
          blocked.push((err as Error).message);
        }
        a.prepare("INSERT INTO t (v) VALUES ('a')").run();
      })();
      // The other writer waited (and here, single-threaded, gave up); this transaction's write went in.
      expect(blocked).toHaveLength(1);
      expect(blocked[0]).toMatch(/locked|busy/i);
      expect((a.prepare("SELECT v FROM t").all() as { v: string }[]).map((r) => r.v)).toEqual(["a"]);
    } finally {
      a.close();
      b.close();
    }
  });

  it("commits a transaction and returns its value", () => {
    const out = db.transaction((v: string) => {
      db.prepare("INSERT INTO t (v) VALUES (?)").run(v);
      return 7;
    })("x");
    expect(out).toBe(7);
    expect(count()).toBe(1);
    expect(db.inTransaction).toBe(false);
  });

  it("rolls back everything when the transaction throws", () => {
    expect(() =>
      db.transaction(() => {
        db.prepare("INSERT INTO t (v) VALUES ('x')").run();
        throw new Error("boom");
      })(),
    ).toThrow("boom");
    expect(count()).toBe(0);
    expect(db.inTransaction).toBe(false);
  });

  it("nests with savepoints: an inner throw caught outside keeps the outer work", () => {
    db.transaction(() => {
      db.prepare("INSERT INTO t (v) VALUES ('outer')").run();
      try {
        db.transaction(() => {
          db.prepare("INSERT INTO t (v) VALUES ('inner')").run();
          throw new Error("inner");
        })();
      } catch {
        /* expected */
      }
      db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('inner2')").run())();
    })();
    expect((db.prepare("SELECT v FROM t ORDER BY id").all() as { v: string }[]).map((r) => r.v)).toEqual(["outer", "inner2"]);
  });

  it("an outer throw undoes committed inner work", () => {
    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.prepare("INSERT INTO t (v) VALUES ('inner')").run())();
        throw new Error("outer");
      })(),
    ).toThrow("outer");
    expect(count()).toBe(0);
  });

  it("keeps the original error when the inner work already ended the transaction", () => {
    expect(() =>
      db.transaction(() => {
        db.transaction(() => {
          db.exec("ROLLBACK"); // as SQLITE_FULL or an interrupt would
          throw new Error("original");
        })();
      })(),
    ).toThrow("original");
    expect(db.inTransaction).toBe(false);
  });

  it("immediate takes the write lock up front", () => {
    // The driver itself, so the attempt does not wait (Database always does: #438).
    const other = new DatabaseSync(path.join(dir, "t.db"));
    try {
      db.transaction(() => {
        expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
      }).immediate();
    } finally {
      other.close();
    }
  });

  it("counts every transaction as a write from its start, deferred ones too (#379)", () => {
    // A deferred transaction takes the write lock at its first write, so it counts from BEGIN.
    for (const mode of ["deferred", "immediate", "exclusive"] as const) {
      expect(db.transaction(() => inWriteTransaction())[mode]()).toBe(true);
      expect(inWriteTransaction()).toBe(false);
    }
    expect(db.transaction(() => db.transaction(() => inWriteTransaction()).deferred())()).toBe(true);
    expect(() =>
      db.transaction(() => {
        throw new Error("boom");
      }).deferred(),
    ).toThrow("boom");
    expect(inWriteTransaction()).toBe(false);
  });

  it("refuses a transaction opened outside transaction(), so none escapes the count (#379)", () => {
    for (const open of [() => db.exec("BEGIN IMMEDIATE"), () => db.exec("  begin\n deferred "), () => db.prepare("SAVEPOINT x").run(), () => db.prepare("begin").get()]) {
      expect(open).toThrow(/transaction\(\)/);
      expect(db.inTransaction).toBe(false);
      expect(inWriteTransaction()).toBe(false);
    }
    // Several statements with a BEGIN among them are refused before any runs (#438), so nothing is
    // left open and nothing written.
    expect(() => db.exec("BEGIN; INSERT INTO missing VALUES (1)")).toThrow(/transaction\(\)/);
    expect(() => db.exec("INSERT INTO t (v) VALUES ('early'); BEGIN")).toThrow(/transaction\(\)/);
    expect(db.inTransaction).toBe(false);
    expect(count()).toBe(0);
    // Statements that open nothing still run.
    db.exec("INSERT INTO t (v) VALUES ('x')");
    expect(count()).toBe(1);
  });

  it("pragma returns rows, or one value with simple", () => {
    db.pragma("user_version = 3");
    expect(db.pragma("user_version", { simple: true })).toBe(3);
    expect(db.pragma("user_version")).toEqual([{ user_version: 3 }]);
  });

  it("close is safe to call twice", () => {
    db.close();
    expect(db.open).toBe(false);
    expect(() => db.close()).not.toThrow();
  });
});

describe("afterCommit (#506 review L1: an in-memory note of a write rolled back must not stay)", () => {
  it("runs at once outside a transaction, after the outer commit inside one, and never for work rolled back", () => {
    const ran: string[] = [];
    db.afterCommit(() => ran.push("now"));
    expect(ran).toEqual(["now"]);
    db.transaction(() => {
      db.afterCommit(() => ran.push("outer"));
      db.transaction(() => db.afterCommit(() => ran.push("released")))();
      expect(() =>
        db.transaction(() => {
          db.afterCommit(() => ran.push("savepoint rolled back"));
          throw new Error("no");
        })(),
      ).toThrow("no");
      expect(ran).toEqual(["now"]);
    })();
    expect(ran).toEqual(["now", "outer", "released"]);
    expect(() =>
      db.transaction(() => {
        db.afterCommit(() => ran.push("rolled back"));
        throw new Error("no");
      })(),
    ).toThrow("no");
    expect(ran).toEqual(["now", "outer", "released"]);
  });
});
