import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "../../src/db/sqlite.js";
import { everyTick, isClosedDbError, runningTicks } from "../../src/db/ticks.js";

afterEach(() => {
  for (const t of runningTicks()) t.stop();
  vi.useRealTimers();
});

describe("everyTick", () => {
  it("knows SQLite's closed-database errors and nothing else", () => {
    const db = new Database(":memory:");
    db.close();
    let err: unknown;
    try {
      db.prepare("SELECT 1");
    } catch (e) {
      err = e;
    }
    expect(isClosedDbError(err)).toBe(true);
    expect(isClosedDbError(new Error("database is not open"))).toBe(true);
    expect(isClosedDbError(new Error("disk full"))).toBe(false);
    expect(isClosedDbError(undefined)).toBe(false);
  });

  it("runs until stopped, and is listed while it runs", () => {
    vi.useFakeTimers();
    let n = 0;
    const t = everyTick("count", () => n++, 10);
    vi.advanceTimersByTime(35);
    expect(n).toBe(3);
    expect(runningTicks()).toContain(t);
    t.stop();
    t.stop();
    vi.advanceTimersByTime(50);
    expect(n).toBe(3);
    expect(t.running).toBe(false);
    expect(runningTicks()).not.toContain(t);
  });

  it("stops itself, without running, once `live` says what it touches has closed", () => {
    vi.useFakeTimers();
    let open = true;
    let n = 0;
    const t = everyTick("live", () => n++, 10, { live: () => open });
    vi.advanceTimersByTime(10);
    open = false;
    vi.advanceTimersByTime(30);
    expect(n).toBe(1);
    expect(t.running).toBe(false);
  });

  it("stops itself instead of throwing when the database closed under a tick", () => {
    vi.useFakeTimers();
    const db = new Database(":memory:");
    const t = everyTick("db", () => db.prepare("SELECT 1").get(), 10);
    vi.advanceTimersByTime(10);
    db.close();
    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    expect(t.running).toBe(false);
  });

  it("stops itself when a promise the tick returned fails on a closed database", async () => {
    const t = everyTick("async", () => [Promise.resolve(), Promise.reject(Object.assign(new Error("database is not open"), { code: "ERR_INVALID_STATE" }))], 5);
    await vi.waitFor(() => expect(t.running).toBe(false));
  });

  it("still throws any other error", () => {
    vi.useFakeTimers();
    everyTick("boom", () => {
      throw new Error("boom");
    }, 10);
    expect(() => vi.advanceTimersByTime(10)).toThrow("boom");
  });
});
