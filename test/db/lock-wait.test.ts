import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import Database from "../../src/db/sqlite.js";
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
    db.exec("COMMIT");
    db.exec("BEGIN IMMEDIATE");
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
  return { holding, done };
}

function fresh(): { file: string; db: Database } {
  const file = path.join(tempDir(), "t.db");
  const db = new Database(file, { busyTimeoutMs: 150 });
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
 * Source guard: a module that reaches the driver under Database (`db.raw.exec`, `db.raw.prepare`)
 * skips the wait and the transaction count, and a `RETURNING` statement writes through `get`/`all`,
 * which are reads and do not wait for the write lock. Both are kept out of src/ but for
 * src/db/sqlite.ts. Opening a connection is guarded by test/authority/supervised-ledger.test.ts.
 */
const SRC = path.resolve(import.meta.dirname, "../../src");
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const DRIVER = Object.getOwnPropertyNames(DatabaseSync.prototype).filter((m) => m !== "constructor").concat("isOpen", "isTransaction");
const RAW = new RegExp(String.raw`\.\s*raw\s*\.\s*(?:${DRIVER.join("|")})\b`, "g");

export function bypasses(text: string): string[] {
  const out = [...text.matchAll(RAW)].map((m) => m[0]);
  // Comments are prose ("never returning it"); a URL's "//" is not a comment.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  for (const m of code.matchAll(/\bRETURNING\b/gi)) out.push(m[0]);
  return out;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

describe("no module writes around Database's lock wait (#438)", () => {
  it("only src/db/sqlite.ts touches the driver, and no statement writes through a read", () => {
    const found: string[] = [];
    for (const file of sources(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      if (rel === "db/sqlite.ts") continue;
      for (const hit of bypasses(readFileSync(file, "utf8"))) found.push(`${rel}: ${hit}`);
    }
    expect(found).toEqual([]);
    // The entry point itself still reaches the driver, so the scan sees the form it looks for.
    expect(bypasses(readFileSync(path.join(SRC, "db/sqlite.ts"), "utf8")).length).toBeGreaterThan(0);
  });

  it("catches each bypass form and leaves look-alikes alone", () => {
    for (const bad of [
      `ledger.db.raw.exec("INSERT INTO t VALUES (1)")`,
      `this.db.raw.prepare(sql).run()`,
      `db.raw .exec(x)`,
      `db\n  .raw\n  .prepare(x)`,
      `if (db.raw.isTransaction) return`,
      `db.raw.function("f", f)`,
      `db.prepare("INSERT INTO t (v) VALUES (?) RETURNING id").get(v)`,
      "db.prepare(`DELETE FROM t returning *`).all()",
      `fetch("https://example.invalid/x"); db.prepare("UPDATE t SET v = 1 RETURNING v").get()`,
    ]) expect(bypasses(bad), bad).not.toEqual([]);
    for (const ok of [
      "String.raw`^[\\t >#*-]*`",
      `const r = held ? { ...raw, utilization: 1 } : raw`,
      `fileLines(l.raw)`,
      `eq(a.raw, b.raw)`,
      `db.prepare("SELECT returned FROM t").get()`,
      `/** Write the link, never returning it. */`,
      `// returning early when closed`,
    ]) expect(bypasses(ok), ok).toEqual([]);
  });
});
