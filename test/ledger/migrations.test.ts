import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../../src/ledger/schema.js";

/**
 * Migration numbers are positions in MIGRATIONS (PRAGMA user_version), so two branches that each
 * append "the next migration" would both take the same number and a ledger migrated by one would
 * skip the other's. The committed lock (test/ledger/migrations.lock) pins every migration's number,
 * name and SQL: two such branches conflict on the lock file, and the second renumbers on purpose.
 */
const LOCK = path.join(import.meta.dirname, "migrations.lock");

const hash = (sql: string) => createHash("sha256").update(sql).digest("hex").slice(0, 16);

function current(): string[] {
  return MIGRATIONS.map((m, i) => `${i + 1} ${m.name} ${hash(m.sql)}`);
}

function locked(): string[] {
  return readFileSync(LOCK, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

describe("migration lock", () => {
  it("names every migration once, in a short stable form", () => {
    const names = MIGRATIONS.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("matches the committed lock: no migration changed, moved, or appeared without its line", () => {
    const now = current();
    const lock = locked();
    // Every locked migration stays as it was, at its number.
    for (const [i, line] of lock.entries()) {
      expect(now[i], `Migration ${i + 1} differs from test/ledger/migrations.lock. Released migrations never change or move; append a new one instead. If another branch took this number first, renumber yours after it.`).toBe(line);
    }
    // And every migration is in the lock.
    expect(now.slice(lock.length), "A migration is missing from test/ledger/migrations.lock: append its line (number, name, hash) shown here.").toEqual([]);
  });
});
