/** Usage budget settings, kept apart from usage.ts so config.ts can load them without a cycle (#109). */
export const USAGE_MODES = ["pace", "fixed", "off"];
/**
 * The highest hardLimit Orchid accepts (#232). At 100% the account's own usage limit stops every
 * session until the reset, the orchestrator's included, so Orchid keeps a little room below it.
 */
export const MAX_HARD_LIMIT = 0.98;
export const DEFAULT_USAGE = {
    mode: "pace",
    hardLimit: 0.9,
    pace: { ignoreBelow: 0.5, fixOnlyBelow: 0.5, curve: 1, boostStreams: 0, boostAt: 1.5, boostWithinHours: 24 },
    share: 1,
    priority: 0,
};
