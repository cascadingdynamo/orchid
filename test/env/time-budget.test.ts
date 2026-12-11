import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { budget, budgetProblem, defaultBudget, guardAction, GUARD_SHARE, hardTimeout, hookBudget, nominalBudget, onCI, SLOWDOWN_FACTOR, SLOWDOWN_ROOM_MS, slowdownRoom, suiteWorkers, WINDOWS_FACTOR, withinBudget } from "../time-budget.js";
import { checkTimeouts, type BareTimeout, type StatedBudget } from "../timeout-check.js";

const testDir = path.join(import.meta.dirname, "..");
const root = path.join(testDir, "..");

/** The check reads the whole TypeScript program of src and test once, for both tests below. */
const CHECK_BUDGET = budget(30_000, "starts the TypeScript compiler on the whole program of src and test");

/** Test files the check reads as if they were on disk: each form of a timeout, bare and through budget(). */
const FIXTURE_PREFIX = "test/env/timeout-forms-";
const FIXTURES: Record<string, string> = {
  "test/env/timeout-forms-1.test.ts": [
    'import { beforeAll, describe, it, test, vi } from "vitest";',
    'import { budget, DEFAULT_BUDGET_MS, defaultBudget, hardTimeout } from "../time-budget.js";',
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
    'it("hard timeout", fn, hardTimeout(30_000)); // bad: hardTimeout() is not budget(), it states no reason',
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
  // #412: whether a budget's test runs on Windows, read from its own and its describe's modifiers.
  "test/env/timeout-forms-3.test.ts": [
    'import { beforeAll, describe, it, vi } from "vitest";',
    'import { budget } from "../time-budget.js";',
    "const fn = () => {};",
    'const WIN = process.platform === "win32";',
    'const POSIX = process.platform !== "win32";',
    'const SHARED = budget(1_001, "a stated budget with its reason"); // windows: yes, one of its tests runs there',
    'const SKIPPED_ONLY = budget(1_002, "a stated budget with its reason"); // windows: no, its only test is skipped there',
    'it("plain", fn, budget(1_003, "a stated budget with its reason")); // windows: yes',
    'it.skipIf(process.platform === "win32")("skipIf", fn, budget(1_004, "a stated budget with its reason")); // windows: no',
    'it.skipIf("win32" == process.platform)("skipIf reversed", fn, budget(1_005, "a stated budget with its reason")); // windows: no',
    'it.runIf(process.platform !== "win32")("runIf", fn, budget(1_006, "a stated budget with its reason")); // windows: no',
    'it.runIf(!WIN)("runIf a negated constant", fn, budget(1_007, "a stated budget with its reason")); // windows: no',
    'it.skipIf(POSIX)("skipped off Windows", fn, budget(1_008, "a stated budget with its reason")); // windows: yes',
    'it.runIf(WIN)("runs only on Windows", fn, budget(1_009, "a stated budget with its reason")); // windows: yes',
    'it.skipIf(process.platform === "darwin")("skipped on macOS", fn, budget(1_010, "a stated budget with its reason")); // windows: yes',
    'it.skipIf((process.platform as string) === "win32").each([1])("each %s", fn, budget(1_011, "a stated budget with its reason")); // windows: no',
    'it("shared, runs", fn, SHARED);',
    'it.skipIf(WIN)("shared, skipped", fn, SHARED);',
    'it.skipIf(WIN)("skipped only", fn, SKIPPED_ONLY);',
    'describe.skipIf(WIN)("a suite skipped on Windows", () => {',
    '  beforeAll(fn, budget(1_012, "a stated budget with its reason")); // windows: no',
    '  it("inner", fn, budget(1_013, "a stated budget with its reason")); // windows: no',
    '  describe("nested", () => {',
    '    it("deeper", fn, budget(1_014, "a stated budget with its reason")); // windows: no',
    "  });",
    '}, budget(1_015, "a stated budget with its reason")); // windows: no',
    'let MUT = process.platform === "win32";',
    "MUT = false;",
    'it.skipIf(MUT)("a let, set again before the test reads it", fn, budget(1_017, "a stated budget with its reason")); // windows: yes',
    'describe.skipIf(WIN)("a skipped suite whose body vitest still runs while collecting", () => {',
    '  vi.setConfig({ testTimeout: budget(1_018, "a stated budget with its reason") }); // windows: yes',
    "});",
    'describe("a suite that runs", () => {',
    '  it("inner", fn, budget(1_016, "a stated budget with its reason")); // windows: yes',
    "});",
    "",
  ].join("\n"),
};

let found: { bare: BareTimeout[]; stated: StatedBudget[] } | undefined;
/** The check's findings over the real test files and the fixtures, read once. */
function checkedAll(): { bare: BareTimeout[]; stated: StatedBudget[] } {
  found ??= checkTimeouts(root, Object.fromEntries(Object.entries(FIXTURES).map(([f, text]) => [path.join(root, f), text])));
  return found;
}
function checked(): BareTimeout[] {
  return checkedAll().bare;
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
    expect(budget(30_000, "starts a real sandbox", "linux", {})).toBe(30_000);
    expect(budget(30_000, "starts a real sandbox", "win32", {})).toBe(120_000);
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

  // #412: a Windows runner's short slowdowns made tests that do not hang pass the 60 s timeout. The
  // hard timeout vitest stops a test at and the budget the 75% guard measures are two numbers.
  const WIN_CI = { GITHUB_ACTIONS: "true" };
  it("gives a test on Windows CI its budget plus room for a runner slowdown, at most SLOWDOWN_ROOM_MS (#412)", () => {
    // The worst slowdown seen added about 96 s to a test (104 s for an 8 s test).
    expect(SLOWDOWN_ROOM_MS).toBeGreaterThanOrEqual(100_000);
    expect(hardTimeout(defaultBudget("win32"), "win32", WIN_CI)).toBe(180_000);
    expect(hardTimeout(20_000, "win32", WIN_CI)).toBe(60_000);
    expect(budget(300_000, "builds the prompt from large ledgers", "win32", WIN_CI)).toBe(1_200_000 + SLOWDOWN_ROOM_MS);
    for (const n of [1, 1000, 59_999, 60_000, 60_001, 240_000, 2_400_000]) {
      const room = hardTimeout(n, "win32", WIN_CI) - n;
      expect(room).toBe(Math.min(SLOWDOWN_FACTOR * n, SLOWDOWN_ROOM_MS));
      expect(room).toBeLessThanOrEqual(SLOWDOWN_ROOM_MS);
    }
    // Linux, macOS and every local run get no room: the budget is the hard timeout.
    for (const [p, env] of [["linux", WIN_CI], ["darwin", WIN_CI], ["linux", {}], ["win32", {}]] as const) {
      expect(slowdownRoom(p, env)).toBe(false);
      expect(hardTimeout(defaultBudget(p), p, env)).toBe(defaultBudget(p));
    }
    // The live setting: vitest.config.ts gives tests and hooks the hard timeout of the default budget.
    const config = (globalThis as { __vitest_worker__?: { config?: { testTimeout?: number; hookTimeout?: number } } }).__vitest_worker__?.config;
    expect(config?.testTimeout).toBe(hardTimeout(defaultBudget()));
    expect(config?.hookTimeout).toBe(hardTimeout(defaultBudget()));
    // The same, read from the file, so a run off Windows CI (no room) still sees it is wired.
    const vitestConfig = readFileSync(path.join(root, "vitest.config.ts"), "utf8");
    expect(vitestConfig).toMatch(/^\s*testTimeout: hardTimeout\(defaultBudget\(\)\),$/m);
    expect(vitestConfig).toMatch(/^\s*hookTimeout: hardTimeout\(defaultBudget\(\)\),$/m);
  });

  it("gets every budget back out of its hard timeout, exactly (#412)", () => {
    const budgets = new Set<number>();
    for (let n = 0; n <= 200_000; n++) budgets.add(n);
    for (let n = 200_000; n <= 3_600_000 * WINDOWS_FACTOR; n += 997) budgets.add(n);
    for (const b of checkedAll().stated) budgets.add(b.ms * WINDOWS_FACTOR).add(b.ms);
    for (const [p, env] of [["win32", WIN_CI], ["win32", {}], ["linux", WIN_CI], ["darwin", {}]] as const) {
      const wrong = [...budgets].filter((n) => nominalBudget(hardTimeout(n, p, env), p, env) !== n);
      expect(wrong.slice(0, 5), `${p} ${JSON.stringify(env)}`).toEqual([]);
    }
  });

  it("knows which budgets belong to a test that runs on Windows: skipIf, runIf and a skipped describe (#412)", () => {
    const file = "test/env/timeout-forms-3.test.ts";
    const lines = FIXTURES[file]!.split("\n");
    const marked = lines.flatMap((l, i) => (/\/\/ windows: (yes|no)/.test(l) ? [`${i + 1} ${/\/\/ windows: yes/.test(l)}`] : []));
    const found = checkedAll().stated.filter((b) => b.file === file).map((b) => `${b.line} ${b.windows}`);
    expect(found.sort()).toEqual([...marked].sort());
    expect(marked.filter((m) => m.endsWith(" false")).length).toBeGreaterThanOrEqual(8);
    expect(marked.filter((m) => m.endsWith(" true")).length).toBeGreaterThanOrEqual(5);
  }, CHECK_BUDGET);

  /** The share of the Windows test job's timeout-minutes any one test's hard timeout may take. */
  const JOB_SHARE = 0.25;
  /**
   * Tests whose Windows budget alone (4 times the Linux one) is already past JOB_SHARE of the job's
   * timeout, before any room for slowdowns: the room did not put them there, and it adds at most
   * SLOWDOWN_ROOM_MS to them. Pinned so the list only shrinks: each needs a smaller budget or a
   * cheaper test (#421). One entry per budget() call: a second call with the same budget in the
   * same file is a second entry, so it cannot hide behind the first.
   */
  const OVER_BEFORE_ROOM = [
    "test/cli/parallel-writes.test.ts 120000",
    "test/env/isolation.test.ts 120000",
    "test/git/nested-repos.test.ts 120000",
    "test/git/nested-repos.test.ts 300000",
    "test/ledger/history-scale.test.ts 120000",
    "test/ledger/history-scale.test.ts 600000",
    "test/module-load.test.ts 120000",
    "test/orchestrator/prompt-size.test.ts 300000",
    "test/orchestrator/prompt-size.test.ts 3600000",
  ];
  /** The over-share budget() calls as the pinned list names them: one key per call, duplicates kept. */
  const pinnedKeys = (over: StatedBudget[]) => over.map((b) => `${b.file} ${b.ms}`).sort();
  it("counts every over-share budget() call: a second one in a pinned file fails the list (#412)", () => {
    const listed = OVER_BEFORE_ROOM.map((k) => {
      const at = k.lastIndexOf(" ");
      return { file: k.slice(0, at), line: 1, ms: Number(k.slice(at + 1)), windows: true };
    });
    expect(pinnedKeys(listed)).toEqual(OVER_BEFORE_ROOM);
    expect(pinnedKeys([...listed, { file: "test/env/isolation.test.ts", line: 999, ms: 120_000, windows: true }])).not.toEqual(OVER_BEFORE_ROOM);
  });

  it("keeps every hard timeout on Windows CI within a quarter of the Windows job's timeout, so a hang fails as a named test (#412)", () => {
    // The job timeouts live in the CI plan (#339 P4). Each test file is held to the job that runs
    // it: the terminal journeys (test/journeys/*.journey.test.ts) to the journeys job, the rest to
    // the test jobs. The shortest Windows timeout of that job is the limit.
    const plan = JSON.parse(readFileSync(path.join(root, ".github", "ci-plan.json"), "utf8")) as { test: { os: string; timeout: number }[]; journeys?: { run: { os: string; timeout: number }[] } };
    const shortest = (jobs: { os: string; timeout: number }[], what: string) => {
      const windows = jobs.filter((t) => t.os === "windows-latest").map((t) => t.timeout);
      expect(windows.length, `the Windows ${what} in .github/ci-plan.json`).toBeGreaterThan(0);
      expect(windows.every(Number.isFinite), `every Windows ${what} names its timeout`).toBe(true);
      return Math.min(...windows) * 60_000 * JOB_SHARE;
    };
    const testLimit = shortest(plan.test, "test jobs");
    const journeyLimit = shortest(plan.journeys?.run ?? [], "journey jobs");
    const isJourney = (file: string) => /^test\/journeys\/.*\.journey\.test\.ts$/.test(file);
    const limitOf = (file: string) => (isJourney(file) ? journeyLimit : testLimit);
    expect(hardTimeout(defaultBudget("win32"), "win32", WIN_CI)).toBeLessThanOrEqual(Math.min(testLimit, journeyLimit));
    const stated = checkedAll().stated.filter((b) => !b.file.startsWith(FIXTURE_PREFIX));
    expect(stated.length).toBeGreaterThan(20);
    expect(stated.filter((b) => isJourney(b.file)).length, "the journeys' budgets are read and held to their own job").toBeGreaterThan(0);
    expect(stated.filter((b) => !Number.isFinite(b.ms))).toEqual([]);
    // A test skipped on Windows never starts there: its hard timeout takes nothing from that job.
    const over = stated.filter((b) => b.windows && budget(b.ms, "a stated budget, checked here", "win32", WIN_CI) > limitOf(b.file));
    expect(stated.filter((b) => !b.windows).length, "tests skipped on Windows, read by test/timeout-check.ts").toBeGreaterThan(0);
    expect(pinnedKeys(over)).toEqual(OVER_BEFORE_ROOM);
    for (const b of over) expect(b.ms * WINDOWS_FACTOR, `${b.file}:${b.line}`).toBeGreaterThan(limitOf(b.file));
  }, CHECK_BUDGET);

  it("reads CI once, when the budget file loads: a test that stubs CI changes neither its timeout nor the guard (#412)", () => {
    const before = { hard: hardTimeout(60_000, "win32"), action: guardAction() };
    const wasCI = onCI();
    if (wasCI) {
      vi.stubEnv("CI", "");
      vi.stubEnv("GITHUB_ACTIONS", "");
    } else vi.stubEnv("GITHUB_ACTIONS", "true");
    try {
      expect(onCI()).toBe(!wasCI);
      expect(hardTimeout(60_000, "win32")).toBe(before.hard);
      expect(guardAction()).toBe(before.action);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reaches vitest as the hard timeout, from the config or from budget(), and the budget comes back out (#412)", (ctx) => {
    expect(ctx.task.timeout).toBe(hardTimeout(defaultBudget()));
    expect(nominalBudget(ctx.task.timeout)).toBe(defaultBudget());
  });
  const STATED = budget(20_000, "a stated budget, to see what reaches vitest");
  it("hands vitest the hard timeout of a stated budget (#412)", (ctx) => {
    expect(ctx.task.timeout).toBe(STATED);
    expect(nominalBudget(ctx.task.timeout)).toBe(process.platform === "win32" ? 80_000 : 20_000);
  }, STATED);

  it("measures drift against the budget, not the hard timeout (#412)", () => {
    // On Windows CI a test with the default budget runs to 180 s, but 50 s is still past 75% of 60 s.
    const hard = hardTimeout(defaultBudget("win32"), "win32", WIN_CI);
    expect(budgetProblem(50_000, nominalBudget(hard, "win32", WIN_CI))).toMatch(/took 50\.0 s of its 60\.0 s budget/);
    expect(budgetProblem(50_000, hard)).toBeUndefined(); // what reading the hard timeout would miss
    // test/setup-env.ts gives the guard the budget behind ctx.task.timeout, in its one call.
    const setup = readFileSync(path.join(testDir, "setup-env.ts"), "utf8");
    const calls = setup.match(/budgetProblem\([^;]*\)(?=;)/g) ?? [];
    expect(calls).toEqual(["budgetProblem(performance.now() - started, nominalBudget(ctx.task.timeout))"]);
  });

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
    for (const env of [{}, { CI: "true" }]) {
      for (const p of ["linux", "darwin", "win32"] as const) {
        expect(hookBudget(undefined, p, env)).toBe(hardTimeout(defaultBudget(p), p, env));
        expect(hookBudget(1000, p, env)).toBe(hardTimeout(defaultBudget(p), p, env));
        expect(hookBudget(budget(300_000, "a test that states a large budget", p, env), p, env)).toBe(budget(300_000, "a test that states a large budget", p, env));
      }
    }
    expect(hookBudget(undefined, "win32", {})).toBe(defaultBudget("win32"));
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
    await new Promise((r) => setTimeout(r, nominalBudget(LIVE) * 0.8));
  }, LIVE);
});
