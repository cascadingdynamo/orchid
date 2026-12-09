import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { budget, budgetProblem, defaultBudget, guardAction, GUARD_SHARE, suiteWorkers } from "../time-budget.js";

const testDir = path.join(import.meta.dirname, "..");

describe("the suite's time budget (#218, #336)", () => {
  it("gives a test that states none 15 s, or 60 s on Windows", () => {
    expect(defaultBudget("linux")).toBe(15_000);
    expect(defaultBudget("darwin")).toBe(15_000);
    expect(defaultBudget("win32")).toBe(60_000);
  });

  it("fails a test past 75% of its budget, with its numbers and what to do", () => {
    expect(GUARD_SHARE).toBe(0.75);
    expect(budgetProblem(11_250, 15_000)).toBeUndefined();
    expect(budgetProblem(11_300, 15_000)).toMatch(/^This test took 11\.3 s of its 15\.0 s budget, past the 75% guard \(test\/time-budget\.ts\)/);
    expect(budgetProblem(11_300, 15_000)).toMatch(/Make it cheaper/);
    // A test with no timeout has no budget to guard.
    expect(budgetProblem(1e9, 0)).toBeUndefined();
  });

  it("starts one worker per free core, between a quarter of the cores and vitest's default", () => {
    expect(suiteWorkers(8, 1, false)).toBe(7);
    expect(suiteWorkers(8, 0.5, false)).toBe(4);
    expect(suiteWorkers(8, 0.05, false)).toBe(2);
    expect(suiteWorkers(4, 0, false)).toBe(1);
    expect(suiteWorkers(1, 1, false)).toBe(1);
    // CI runners are the suite's alone: vitest's default, whatever the sample said.
    expect(suiteWorkers(4, 0.1, true)).toBe(3);
  });

  it("scales a stated budget on Windows as the default is, and wants its reason", () => {
    expect(budget(30_000, "starts a real sandbox", "linux")).toBe(30_000);
    expect(budget(30_000, "starts a real sandbox", "win32")).toBe(120_000);
    expect(() => budget(30_000, "slow")).toThrow(/needs its reason/);
  });

  it("is stated only through budget(ms, reason): no test's timeout is a bare number", () => {
    const files = readdirSync(testDir, { recursive: true }).map(String).filter((f) => f.endsWith(".test.ts"));
    const bare: string[] = [];
    for (const f of files) {
      readFileSync(path.join(testDir, f), "utf8")
        .split("\n")
        .forEach((l, i) => {
          // `}, 30_000);` closing a test, or `{ timeout: 30_000 }` given to it/test/describe.
          if (/^\s*\}, [0-9][0-9_]*\);\s*$/.test(l) || (/\b(it|test|describe)(\.\w+)*\(/.test(l) && /\btimeout: [0-9]/.test(l))) bare.push(`test/${f.split(path.sep).join("/")}:${i + 1}: ${l.trim()}`);
        });
    }
    // test/db/ticks.test.ts's `}, 10);` closes a setInterval, not a test.
    expect(bare.filter((b) => !b.startsWith("test/db/ticks.test.ts:"))).toEqual([]);
  });

  it("fails a slow test on a developer's machine and warns on CI", () => {
    expect(guardAction({})).toBe("fail");
    expect(guardAction({ CI: "true" })).toBe("warn");
  });

  // The guard itself, live, where it fails a test: this test states a budget and uses 80% of it.
  const LIVE = budget(2000, "the live check of the guard sleeps 80% of this on purpose");
  (guardAction() === "fail" ? it.fails : it.skip)("is enforced on every test: one past 75% of the budget it states fails", async () => {
    await new Promise((r) => setTimeout(r, LIVE * 0.8));
  }, LIVE);
});
