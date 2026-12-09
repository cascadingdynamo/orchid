import os from "node:os";

/**
 * The test suite's time budget, in one place (#218, #336, #317 class 4).
 *
 * Every test has a budget: the one it states (`it(name, fn, ms)` or `{ timeout }`) or, when it
 * states none, the suite's default below. Vitest stops a test at its budget. The guard in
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

/** Why a test that took `ms` of its `budget` fails the guard, or undefined. */
export function budgetProblem(ms: number, budget: number): string | undefined {
  if (!(budget > 0) || ms <= budget * GUARD_SHARE) return undefined;
  const s = (n: number) => `${(n / 1000).toFixed(1)} s`;
  return `This test took ${s(ms)} of its ${s(budget)} budget, past the ${GUARD_SHARE * 100}% guard (test/time-budget.ts): it would soon time out on a slower or busier machine. Make it cheaper (fewer git or node processes, a shared fixture, an in-process call), or, if it really needs the time, state a budget for it with the reason (it(name, fn, ms)).`;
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
