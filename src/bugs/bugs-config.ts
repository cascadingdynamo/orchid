/** Bug tracking settings, kept apart from bugs.ts so config.ts can load them without a cycle (#109). */

export interface BugsConfig {
  /** Distinct tasks (or streams) a bug must show up in before it gets a root-cause task. */
  rootCauseAt: number;
  /** Files that count as tests, for the regression-test requirement (a regular expression). */
  testPattern: string;
  /** Days the bug report covers. */
  reportDays: number;
}

export const DEFAULT_BUGS: BugsConfig = {
  rootCauseAt: 2,
  testPattern: String.raw`(^|/)(test|tests|__tests__|spec)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.(py|go)$`,
  reportDays: 7,
};
