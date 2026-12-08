import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { type ProcessProbe } from "../../src/jobs/queue.js";
import { Account, accountAllows, CLAIM_TTL_MS, fairShares, type ProjectClaim } from "../../src/streams/account.js";
import { canOpen } from "../../src/streams/next.js";
import { usageBudget } from "../../src/streams/usage.js";
import { onCleanup, tempDir, tempRepo, testProject, testQueue } from "../helpers.js";

const claim = (root: string, open: number, extra: Partial<ProjectClaim> = {}): ProjectClaim => ({ root, name: root, open, wanting: false, share: 1, priority: 0, maxStreams: 4, updated: "", ...extra });

describe("sharing the account's slots", () => {
  it("splits slots by weight among active projects", () => {
    const s = fairShares(6, [claim("a", 1), claim("b", 0, { wanting: true, share: 2 }), claim("idle", 0)]);
    expect(s.get("a")).toBe(2);
    expect(s.get("b")).toBe(4);
    expect(s.has("idle")).toBe(false);
  });

  it("lets a project below its share take a free slot, and stops everyone when the account is full", () => {
    expect(accountAllows(claim("a", 1), [claim("b", 2, { wanting: true })], 4).ok).toBe(true);
    const full = accountAllows(claim("a", 2), [claim("b", 2)], 4);
    expect(full.ok).toBe(false);
    expect(full.reason).toMatch(/account's 4 stream slots are all in use \(b 2, a 2\)/);
  });

  it("lets a project borrow beyond its share only while nobody else is waiting", () => {
    expect(accountAllows(claim("a", 2), [claim("b", 0)], 4).ok).toBe(true);
    const blocked = accountAllows(claim("a", 2), [claim("b", 1, { wanting: true })], 4);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toMatch(/1 of the account's 4 slots is free, and b \(1 of its 2.0-slot share\) is ahead of a/);
  });

  it("gives free slots to a higher priority first", () => {
    const r = accountAllows(claim("a", 2), [claim("b", 2, { wanting: true, priority: 1 })], 5);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/b \(higher priority\) is ahead of a/);
    expect(accountAllows(claim("b", 2, { priority: 1 }), [claim("a", 2, { wanting: true })], 5).ok).toBe(true);
    // With two free slots both get one.
    expect(accountAllows(claim("a", 2), [claim("b", 2, { wanting: true, priority: 1 })], 6).ok).toBe(true);
  });
});

/** An account database closed after the test (#178). */
function openAccount(file: string): Account {
  const a = new Account(file);
  onCleanup(() => a.close());
  return a;
}

describe("the account database", () => {
  it("keeps readings, a reached limit and fresh claims", () => {
    const a = openAccount(path.join(tempDir(), "account.db"));
    a.saveReading({ window: "seven_day", utilization: 0.4 });
    a.saveReading({ window: "seven_day", utilization: 0.6 });
    expect(a.readings()).toEqual([{ window: "seven_day", utilization: 0.6 }]);
    const now = Date.parse("2026-12-05T12:00:00Z");
    a.setLimit(now + 3_600_000);
    expect(a.limitedUntil(now)).toBe("2026-12-05T13:00:00.000Z");
    expect(a.limitedUntil(now + 7_200_000)).toBeUndefined();
    a.claim({ root: "/a", name: "a", open: 1, wanting: false, share: 1, priority: 0, maxStreams: 4 }, now);
    expect(a.claims(now).map((c) => c.root)).toEqual(["/a"]);
    expect(a.claims(now + CLAIM_TTL_MS + 1)).toEqual([]);
  });
});

describe("two projects on one account", () => {
  function projects(over: Partial<OrchidConfig> = {}) {
    const account = openAccount(path.join(tempDir(), "account.db"));
    const make = () => {
      const root = tempRepo();
      return { root, p: testProject(root) };
    };
    const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 4, lanes: {}, ...over };
    return { account, a: make(), b: make(), config };
  }

  it("caps both together, so a busy project cannot starve a waiting one", () => {
    const { account, a, b, config } = projects();
    for (const id of ["one", "two", "three"]) a.p.ledger.addStream({ id, status: "open" } as never);
    b.p.ledger.addTask({ id: "B1", title: "waiting work", status: "ready" } as never);
    // b announces it is waiting.
    expect(canOpen(b.p.ledger, config, "feature", { root: b.root, account }).ok).toBe(true);
    // One slot is left; b is furthest below its share, so it goes to b and a waits.
    const r = canOpen(a.p.ledger, config, "feature", { root: a.root, account });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/is ahead of/);
    // Without the account, a paces alone, as before.
    expect(canOpen(a.p.ledger, config, "feature").ok).toBe(true);
  });

  it("paces a quiet project by its neighbour's readings, and stops new streams when the account hit its limit", () => {
    const { account, a, config } = projects();
    const now = Date.now();
    account.saveReading({ window: "seven_day", utilization: 0.95, resetsAt: now + 3 * 86_400_000, at: new Date(now).toISOString() } as never);
    expect(usageBudget(a.p.ledger, config, now, account)).toMatchObject({ level: "hard", cap: 0 });
    expect(usageBudget(a.p.ledger, config, now).level).toBe("ok");
    const b = openAccount(path.join(tempDir(), "b.db"));
    b.setLimit(now + 3_600_000);
    expect(usageBudget(a.p.ledger, config, now, b)).toMatchObject({ level: "limited", cap: 0 });
  });

  it("shares one job queue, so two projects never run heavy jobs at once", () => {
    const probe: ProcessProbe = { startToken: (p) => `t${p}`, alive: () => true, killGroup: () => undefined, freeMb: () => 8000 };
    const file = path.join(tempDir(), "jobs.db");
    const fromA = testQueue(file, { probe });
    const fromB = testQueue(file, { probe });
    const heavy = (project: string, pid: number) => ({ pool: "heavy", slots: 1, kind: "build", project, command: "npm run build", cwd: project, pid });
    const a = fromA.enqueue(heavy("/other-project", 201));
    const b = fromB.enqueue(heavy("/orchid", 202));
    expect(fromA.tryAcquire(a)).toBe(true);
    expect(fromB.tryAcquire(b)).toBe(false);
    fromA.release(a, { durationMs: 1000 });
    expect(fromB.tryAcquire(b)).toBe(true);
  });
});
