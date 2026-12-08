/** Bug tracking settings, kept apart from bugs.ts so config.ts can load them without a cycle (#109). */
export const DEFAULT_BUGS = {
    rootCauseAt: 2,
    testPattern: String.raw `(^|/)(test|tests|__tests__|spec)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.(py|go)$`,
    reportDays: 7,
};
