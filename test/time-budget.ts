import os from "node:os";

/**
 * The test suite's time budget, in one place (#218, #336, #317 class 4).
 *
 * Every test has a budget: the one it states with budget(ms, reason) below, or, when it states
 * none, the suite's default. Vitest stops a test at its hard timeout: the budget itself, except on
 * Windows CI, where it adds room for runner slowdowns (hardTimeout, #412). The guard in test/setup-env.ts
 * fails it earlier, once it has used GUARD_SHARE of the budget (never of the hard timeout), and says
 * so: a test that creeps toward its limit fails on the machine of whoever made it slower, with its
 * numbers, rather than as an intermittent timeout on CI later.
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
 * larger, as the default is, so a stated budget never ends up below the default there. It returns
 * the hard timeout vitest gets (hardTimeout: larger again on Windows CI, #412). A guard
 * (test/env/time-budget.test.ts) refuses a bare number as a test's timeout: a budget above the
 * default must say why the cost is inherent, or the test should be made cheaper.
 */
export function budget(ms: number, reason: string, platform: NodeJS.Platform = process.platform, env?: NodeJS.ProcessEnv): number {
  if (reason.trim().length < 10) throw new Error(`A stated test budget needs its reason, not "${reason}" (test/time-budget.ts).`);
  return hardTimeout(platform === "win32" ? ms * WINDOWS_FACTOR : ms, platform, env);
}

/**
 * The most extra time a test gets on Windows CI to ride out a runner slowdown (#412). The hard
 * timeout is there to catch a real hang; the budget is what the 75% guard measures drift against.
 * With one number doing both jobs, a GitHub Windows runner's short slowdowns failed tests that do
 * not hang: for a minute or two, every test running at that moment, in every worker, runs 4 to 15
 * times slower than usual (job logs of 2026-12-09). Seen in absolute time: tests that usually take 3
 * to 12 s took 65 to 74 s; sandbox.test.ts:245, with a 21 to 23 s median, took 64 s; the worst, an
 * 8 s test, took 104 s, about 96 s more than usual. A slowdown lasts a fixed stretch of time, not a
 * share of the test, so the room it needs is a fixed amount: 120 s covers every slowdown seen, the
 * 96 s one included. A test with a small budget gets at most twice its budget on top
 * (SLOWDOWN_FACTOR), so a hang in a short test is still reported soon. Linux and macOS runners showed
 * no such slowdowns in the same runs (24 green Windows jobs had 1 to 6 tests at more than 4 times
 * their median; Linux and macOS none), so they get no extra time, and neither do local runs.
 */
export const SLOWDOWN_ROOM_MS = 120_000;

/** A test's extra time on Windows CI is at most this many times its budget, and at most SLOWDOWN_ROOM_MS. */
export const SLOWDOWN_FACTOR = 2;

/**
 * Whether this run was CI when this file loaded. Read once, so a test that stubs `CI` or
 * `GITHUB_ACTIONS` cannot change its own timeout or loosen the guard (#412).
 */
const CI_AT_LOAD = onCI(process.env);

/** Whether `env` is CI; with no `env`, what CI_AT_LOAD read when this file loaded. */
function isCI(env?: NodeJS.ProcessEnv): boolean {
  return env ? onCI(env) : CI_AT_LOAD;
}

/** Whether a test gets extra time for runner slowdowns: on Windows CI only. */
export function slowdownRoom(platform: NodeJS.Platform = process.platform, env?: NodeJS.ProcessEnv): boolean {
  return platform === "win32" && isCI(env);
}

/**
 * The hard timeout vitest gets for a test whose budget is `nominal` (vitest.config.ts, budget()): the
 * budget itself, or on Windows CI the budget plus min(SLOWDOWN_FACTOR times it, SLOWDOWN_ROOM_MS).
 * 180 s for a Windows test that states no budget (60 s).
 */
export function hardTimeout(nominal: number, platform: NodeJS.Platform = process.platform, env?: NodeJS.ProcessEnv): number {
  return slowdownRoom(platform, env) ? nominal + Math.min(SLOWDOWN_FACTOR * nominal, SLOWDOWN_ROOM_MS) : nominal;
}

/**
 * The budget behind a hard timeout: the exact inverse of hardTimeout(), the one place the 75% guard
 * (test/setup-env.ts) reads a test's budget from. Vitest only knows the hard timeout
 * (`ctx.task.timeout`: vitest.config.ts's testTimeout, or the value budget() returned where the test
 * states one), and the guard must measure against the budget, so 75% of 60 s still warns on Windows CI.
 * hardTimeout() is three times the budget up to the budget where the room reaches SLOWDOWN_ROOM_MS,
 * and the budget plus SLOWDOWN_ROOM_MS past it, so each hard timeout has one budget.
 */
export function nominalBudget(hard: number, platform: NodeJS.Platform = process.platform, env?: NodeJS.ProcessEnv): number {
  if (!slowdownRoom(platform, env)) return hard;
  const knee = SLOWDOWN_ROOM_MS / SLOWDOWN_FACTOR;
  return hard <= knee * (1 + SLOWDOWN_FACTOR) ? hard / (1 + SLOWDOWN_FACTOR) : hard - SLOWDOWN_ROOM_MS;
}

/**
 * How long a hook may take around a test whose hard timeout is `testTimeout` (#317 class 4): never
 * less than the default hard timeout, and as long as the test's own when it states a larger budget.
 * Vitest's own hook timeout is a fixed 10 s, which the cleanup after a large test can pass on Windows
 * (removing the temp folders of a 5,000-task ledger took longer than that there). vitest.config.ts
 * sets every hook's timeout to hardTimeout(defaultBudget()); test/helpers.ts's cleanup hook times
 * itself against this, since vitest has no per-test hook timeout.
 */
export function hookBudget(testTimeout: number | undefined, platform: NodeJS.Platform = process.platform, env?: NodeJS.ProcessEnv): number {
  return Math.max(hardTimeout(defaultBudget(platform), platform, env), testTimeout ?? 0);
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
 * and the timeout itself still fail there. Like the timeouts, it uses whether the run was CI when
 * this file loaded, so a test that stubs `CI` cannot turn its own failure into a warning.
 */
export function guardAction(env?: NodeJS.ProcessEnv): "fail" | "warn" {
  return isCI(env) ? "warn" : "fail";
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
