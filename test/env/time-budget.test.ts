import { describe, expect, it } from "vitest";
import { budgetProblem, defaultBudget, GUARD_SHARE, suiteWorkers } from "../time-budget.js";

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

  // The guard itself, live: this test states a 2 s budget and uses 1.6 s of it.
  it.fails("is enforced on every test: one past 75% of the budget it states fails", async () => {
    await new Promise((r) => setTimeout(r, 1600));
  }, 2000);
});
