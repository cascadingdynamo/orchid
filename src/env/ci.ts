/**
 * Whether this is a CI run: `CI` is `true` or `1` (any case), or GitHub Actions is running it. A
 * leftover `CI=false` or `CI=0` in a developer's shell is not CI (#363, #402).
 *
 * The one reading of `CI` in Orchid and its tests (#317 class 5): `orchid run` skips the machine-wide
 * job queue on CI, and the test suite's time-budget guard warns there instead of failing. A guard
 * (test/env/ci-read.test.ts) refuses any other read of `CI` from an environment.
 */
export function onCI(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(true|1)$/i.test(env.CI ?? "") || Boolean(env.GITHUB_ACTIONS);
}
