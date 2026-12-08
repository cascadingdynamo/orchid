/** Usage budget settings, kept apart from usage.ts so config.ts can load them without a cycle (#109). */
export const DEFAULT_USAGE = {
    mode: "pace",
    hardLimit: 0.9,
    pace: { ignoreBelow: 0.5, fixOnlyBelow: 0.5, curve: 1, boostStreams: 0, boostAt: 1.5, boostWithinHours: 24 },
    share: 1,
    priority: 0,
};
