import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { budget, budgetProblem, defaultBudget, guardAction, GUARD_SHARE, hookBudget, suiteWorkers, withinBudget } from "../time-budget.js";
import { bareTimeouts, type BareTimeout } from "../timeout-check.js";

const testDir = path.join(import.meta.dirname, "..");
const root = path.join(testDir, "..");

/** The check reads the whole TypeScript program of src and test once, for both tests below. */
const CHECK_BUDGET = budget(30_000, "starts the TypeScript compiler on the whole program of src and test");

/** Test files the check reads as if they were on disk: each form of a timeout, bare and through budget(). */
const FIXTURE_PREFIX = "test/env/timeout-forms-";
const FIXTURES: Record<string, string> = {
  "test/env/timeout-forms-1.test.ts": [
    'import { beforeAll, describe, it, test, vi } from "vitest";',
    'import { budget, DEFAULT_BUDGET_MS, defaultBudget } from "../time-budget.js";',
    "const fn = () => {};",
    "const SLOW = 30_000;",
    'const GOOD = budget(30_000, "a stated budget with its reason");',
    "const timeout = 30_000;",
    "const opts = { timeout: SLOW };",
    "const goodOpts = { timeout: GOOD };",
    'it("literal", fn, 30_000); // bad: a number literal',
    'it("literal ok", fn, budget(30_000, "a stated budget with its reason")); // ok: budget() in place',
    'it("own line", fn,',
    "  30_000, // bad: a number on its own line",
    ");",
    'it("own line ok", fn,',
    '  budget(30_000, "a stated budget with its reason"), // ok: budget() on its own line',
    ");",
    'it("constant", fn, SLOW); // bad: a named constant',
    'it("constant ok", fn, GOOD); // ok: a constant set from budget()',
    'it("product", fn, 30 * 1000); // bad: a product of numbers',
    'it("imported", fn, DEFAULT_BUDGET_MS); // bad: a constant imported from another file',
    'it("other call", fn, defaultBudget()); // bad: a call that is not budget()',
    'it("conditional", fn, process.env.X ? GOOD : 5_000); // bad: one branch of a conditional',
    'it("conditional ok", fn, process.env.X ? GOOD : budget(5_000, "a stated budget with its reason")); // ok: both branches',
    'it("options first", { timeout: 30_000 }, fn); // bad: an options object before the body',
    'it("options first ok", { timeout: GOOD }, fn); // ok: options object with budget()',
    'it("options last", fn, {',
    "  timeout:",
    "    30_000, // bad: timeout: on a line of its own",
    "});",
    'it("options last ok", fn, {',
    "  timeout:",
    "    GOOD, // ok: timeout: on a line of its own",
    "});",
    'it("options constant", opts, fn); // bad: an options object held in a constant',
    'it("options constant ok", goodOpts, fn); // ok: an options constant with budget()',
    'it("shorthand", { timeout }, fn); // bad: shorthand timeout',
    'it("spread", { ...opts }, fn); // bad: an options object spread in',
    'describe("suite", fn, 30_000); // bad: a suite',
    'describe("suite ok", fn, GOOD); // ok: a suite',
    'it.each([1])("each %s", fn, 30_000); // bad: it.each(...)(...)',
    'it.each([1])("each ok %s", fn, GOOD); // ok: it.each(...)(...)',
    'test.skipIf(false)("skipIf", fn, 30_000); // bad: a modifier with arguments',
    'test.skipIf(false)("skipIf ok", fn, GOOD); // ok: a modifier with arguments',
    "beforeAll(fn, 30_000); // bad: a hook",
    "beforeAll(fn, GOOD); // ok: a hook",
    "vi.setConfig({ testTimeout: 30_000 }); // bad: vi.setConfig",
    "vi.setConfig({ testTimeout: GOOD }); // ok: vi.setConfig",
    "setTimeout(fn, 10); // ok: a timer, not a test",
    "",
  ].join("\n"),
  // A function named budget is not the budget: only test/time-budget.ts's counts.
  "test/env/timeout-forms-2.test.ts": [
    'import { it } from "vitest";',
    'import { budget as real } from "../time-budget.js";',
    "const budget = (ms: number, _reason: string) => ms;",
    "const test = (_name: string, _a: unknown, _b: number) => {};",
    'it("fake budget", () => {}, budget(30_000, "a stated budget with its reason")); // bad: a budget() of its own',
    'it("renamed budget", () => {}, real(30_000, "a stated budget with its reason")); // ok: the real budget() renamed on import',
    'test("a helper named test", () => {}, 30_000); // ok: a local function named test, not vitest\'s',
    "",
  ].join("\n"),
};

let found: BareTimeout[] | undefined;
/** The check's findings over the real test files and the fixtures, read once. */
function checked(): BareTimeout[] {
  found ??= bareTimeouts(root, Object.fromEntries(Object.entries(FIXTURES).map(([f, text]) => [path.join(root, f), text])));
  return found;
}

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
    // Read through the TypeScript program (test/timeout-check.ts), with the self-test's files below.
    expect(checked().filter((b) => !b.file.startsWith(FIXTURE_PREFIX))).toEqual([]);
  }, CHECK_BUDGET);

  // The check itself, mutation-style (#363; #317 class 4: a guard must not pass vacuously): each
  // form a timeout can take is written once bare (`// bad`) and once through budget() (`// ok`).
  // The line-by-line check this replaces caught only a literal on the line of `it(` or `}, 30_000);`:
  // a constant, `30 * 1000`, `timeout:` on its own line or an options object all passed it.
  it("finds every form of a bare timeout, and passes the same timeout given through budget()", () => {
    const found = checked().filter((b) => b.file.startsWith(FIXTURE_PREFIX));
    const marked = (file: string, mark: string) =>
      FIXTURES[file]!.split("\n").flatMap((l, i) => (l.includes(`// ${mark}:`) ? [`${file}:${i + 1} ${l.slice(l.indexOf(`// ${mark}:`) + mark.length + 4).trim()}`] : []));
    const expected = Object.keys(FIXTURES).flatMap((f) => marked(f, "bad"));
    const label = (b: BareTimeout) => expected.find((e) => e.startsWith(`${b.file}:${b.line} `)) ?? `${b.file}:${b.line} (not marked bad: ${b.text})`;
    expect(found.map(label).sort()).toEqual([...expected].sort());
    // Every bad form has its good twin, so each form is proven both ways.
    expect(expected.length).toBeGreaterThanOrEqual(15);
    expect(Object.keys(FIXTURES).flatMap((f) => marked(f, "ok")).length).toBeGreaterThanOrEqual(10);
    // The report says where the value comes from instead.
    expect(found.find((b) => b.text === "SLOW")?.why).toBe("SLOW: 30_000 is a number written in place, not budget()");
  }, CHECK_BUDGET);

  it("fails a slow test on a developer's machine and warns on CI", () => {
    expect(guardAction({})).toBe("fail");
    expect(guardAction({ CI: "true" })).toBe("warn");
    expect(guardAction({ CI: "1" })).toBe("warn");
    expect(guardAction({ GITHUB_ACTIONS: "true" })).toBe("warn");
    // A leftover CI=false or CI=0 in a developer's shell is not CI (#363).
    expect(guardAction({ CI: "false" })).toBe("fail");
    expect(guardAction({ CI: "0" })).toBe("fail");
  });

  it("never gives a hook less time than the default test budget on this platform (#317 class 4)", () => {
    for (const p of ["linux", "darwin", "win32"] as const) {
      expect(hookBudget(undefined, p)).toBe(defaultBudget(p));
      expect(hookBudget(1000, p)).toBe(defaultBudget(p));
      expect(hookBudget(budget(300_000, "a test that states a large budget", p), p)).toBe(budget(300_000, "a test that states a large budget", p));
    }
    // The live setting: every hook's timeout is at least this platform's default budget, not vitest's 10 s.
    const config = (globalThis as { __vitest_worker__?: { config?: { hookTimeout?: number } } }).__vitest_worker__?.config;
    expect(config?.hookTimeout).toBeGreaterThanOrEqual(defaultBudget());
  });

  it("times the cleanup hook against the test's budget, also when the work never yields", async () => {
    await expect(withinBudget(() => 7, 1000, "Quick work")).resolves.toBe(7);
    await expect(withinBudget(() => new Promise(() => {}), 20, "A hang")).rejects.toThrow(/^A hang took longer than 0\.0 s/);
    const busy = () => {
      const end = performance.now() + 30;
      while (performance.now() < end);
    };
    await expect(withinBudget(busy, 10, "Synchronous work")).rejects.toThrow(/Synchronous work took longer/);
    // test/helpers.ts's cleanup hook is the one timed this way, with no fixed vitest hook timeout.
    expect(readFileSync(path.join(testDir, "helpers.ts"), "utf8")).toMatch(/afterEach\(\(ctx\) => runOwnCleanups\(cleanups, hookBudget\(ctx\.task\.timeout\)\), 0\)/);
  });

  // The guard itself, live, where it fails a test: this test states a budget and uses 80% of it.
  const LIVE = budget(2000, "the live check of the guard sleeps 80% of this on purpose");
  (guardAction() === "fail" ? it.fails : it.skip)("is enforced on every test: one past 75% of the budget it states fails", async () => {
    await new Promise((r) => setTimeout(r, LIVE * 0.8));
  }, LIVE);
});
