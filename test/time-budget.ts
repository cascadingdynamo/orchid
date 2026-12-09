import os from "node:os";

/**
 * The test suite's time budget, in one place (#218, #336, #317 class 4).
 *
 * Every test has a budget: the one it states with budget(ms, reason) below, or, when it states
 * none, the suite's default. Vitest stops a test at its budget. The guard in
 * test/setup-env.ts fails it earlier, once it has used GUARD_SHARE of the budget, and says so: a
 * test that creeps toward its limit fails on the machine of whoever made it slower, with its numbers,
 * rather than as an intermittent timeout on CI later.
 *
 * Time on a loaded machine is the other half. Most slow tests run git and node one process after
 * another, so a test's time grows with how many runnable processes share the cores (a 3 s merge test
 * took 16 s at about 3 times oversubscription, #218). The suite therefore starts no more workers than
 * the machine has cores free when it starts (suiteWorkers).
 */

/** The default budget of a test that states none, on Linux and macOS. */
export const DEFAULT_BUDGET_MS = 15_000;

/**
 * Windows starts a process several times slower than Linux, and many tests start dozens of git and
 * node processes: the same work needs a larger budget there. Measured on CI (main, 2026-12-09): the
 * slowest test that states no budget took 6.7 s on Linux and 26.5 s on Windows.
 */
export const WINDOWS_FACTOR = 4;

/** The share of its budget a test may use before the guard fails it. */
export const GUARD_SHARE = 0.75;

/** The default budget on `platform`. */
export function defaultBudget(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? DEFAULT_BUDGET_MS * WINDOWS_FACTOR : DEFAULT_BUDGET_MS;
}

/**
 * A budget a test states, in milliseconds on Linux, with the reason it needs one: `it(name, fn,
 * budget(60_000, "starts a nested run of the suite"))`. On Windows it is WINDOWS_FACTOR times
 * larger, as the default is, so a stated budget never ends up below the default there. A guard
 * (test/env/time-budget.test.ts) refuses a bare number as a test's timeout: a budget above the
 * default must say why the cost is inherent, or the test should be made cheaper.
 */
export function budget(ms: number, reason: string, platform: NodeJS.Platform = process.platform): number {
  if (reason.trim().length < 10) throw new Error(`A stated test budget needs its reason, not "${reason}" (test/time-budget.ts).`);
  return platform === "win32" ? ms * WINDOWS_FACTOR : ms;
}

/**
 * How long a hook may take around a test whose budget is `testBudget` (#317 class 4): never less
 * than the default budget, and as long as the test's own when it states a larger one. Vitest's own
 * hook timeout is a fixed 10 s, which the cleanup after a large test can pass on Windows (removing
 * the temp folders of a 5,000-task ledger took longer than that there). vitest.config.ts sets
 * every hook's timeout to defaultBudget(); test/helpers.ts's cleanup hook times itself against this,
 * since vitest has no per-test hook timeout.
 */
export function hookBudget(testBudget: number | undefined, platform: NodeJS.Platform = process.platform): number {
  return Math.max(defaultBudget(platform), testBudget ?? 0);
}

/**
 * Run `fn` and fail if it takes longer than `limit` ms: when it is still pending then, or, for work
 * that never yields (a large synchronous folder removal), once it returns past `limit`.
 */
export async function withinBudget<T>(fn: () => T | Promise<T>, limit: number, what: string): Promise<T> {
  const over = () => new Error(`${what} took longer than ${(limit / 1000).toFixed(1)} s, the budget of its test (test/time-budget.ts hookBudget).`);
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(over()), Math.max(0, limit - (performance.now() - t0)));
      }),
    ]);
    if (performance.now() - t0 > limit) throw over();
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the guard does with a test past 75%: fail it on a developer's machine, where the change that
 * slowed it is made; on CI, print a warning annotation and let it pass. Windows runners have a long
 * tail: over 39 Windows jobs (main and PRs, 2026-12-09) single tests took 2.6 to 3.6 times their
 * 95th-percentile time once each, in different runs (gates.test.ts's walk: p95 20.8 s, once 54.4 s).
 * Failing on CI would fail on that host variance, not on drift; the job guard (75% of timeout-minutes)
 * and the timeout itself still fail there.
 */
export function guardAction(env: NodeJS.ProcessEnv = process.env): "fail" | "warn" {
  return onCI(env) ? "warn" : "fail";
}

/**
 * Whether this is a CI run: `CI` is `true` or `1`, or GitHub Actions is running it. A leftover
 * `CI=false` or `CI=0` in a developer's shell is not CI (#363).
 */
export function onCI(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(true|1)$/i.test(env.CI ?? "") || Boolean(env.GITHUB_ACTIONS);
}

/** Why a test that took `ms` of its `limit` fails the guard, or undefined. */
export function budgetProblem(ms: number, limit: number): string | undefined {
  if (!(limit > 0) || ms <= limit * GUARD_SHARE) return undefined;
  const s = (n: number) => `${(n / 1000).toFixed(1)} s`;
  return `This test took ${s(ms)} of its ${s(limit)} budget, past the ${GUARD_SHARE * 100}% guard (test/time-budget.ts): it would soon time out on a slower or busier machine. Make it cheaper (fewer git or node processes, a shared fixture, an in-process call), or, if the cost is inherent, state its budget with the reason: it(name, fn, budget(ms, "why")).`;
}

/**
 * How many test files to run at once: one per core free when the suite starts, never more than
 * vitest's own default (cores - 1) and never fewer than a quarter of the cores. `idle` is the share
 * of CPU time the machine was idle over a short sample. CI runners are the suite's alone: they keep
 * vitest's default, so CI timings stay comparable from run to run.
 */
export function suiteWorkers(cores: number, idle: number, ci: boolean): number {
  const most = Math.max(1, cores - 1);
  if (ci) return most;
  const least = Math.max(1, Math.floor(cores / 4));
  return Math.min(most, Math.max(least, Math.round(cores * idle)));
}

/** The share of CPU time this machine is idle, sampled over `ms`. */
export async function idleShare(ms = 300): Promise<number> {
  const sum = () => os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });
  const a = sum();
  await new Promise((r) => setTimeout(r, ms));
  const b = sum();
  const all = b.all - a.all;
  return all > 0 ? (b.idle - a.idle) / all : 1;
}
