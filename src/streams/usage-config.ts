/** Usage budget settings, kept apart from usage.ts so config.ts can load them without a cycle (#109). */

export interface UsageConfig {
  /**
   * "pace" scales with time left in the window; "fixed" uses softLimit alone, as before; "off"
   * throttles nothing, so only hardLimit stops new streams (#232).
   */
  mode: UsageMode;
  /** At or past this share of any window, no new streams. At most MAX_HARD_LIMIT. */
  hardLimit: number;
  /**
   * Optional. In fixed mode the throttle line (default 0.75). In pace mode a floor that
   * always throttles at or past it (half the cap, fix lane only), whatever the pace.
   */
  softLimit?: number;
  pace: {
    /** Below this share used, pace never throttles: early readings are too noisy. */
    ignoreBelow: number;
    /** Ahead of pace by more than this (pace under it), only the fix lane opens. */
    fixOnlyBelow: number;
    /** Shape of the cap curve: cap = maxStreams × pace^curve. 1 is linear, 2 throttles harder. */
    curve: number;
    /** Extra streams allowed over maxStreams near a reset when much of the window is unused. 0 turns it off. */
    boostStreams: number;
    /** The pace at or above which the boost applies (1.5: half again more quota left than time). */
    boostAt: number;
    /** The boost applies only this many hours or fewer before a 7-day reset (a 5-hour window never boosts). */
    boostWithinHours: number;
  };
  /** This project's weight when several projects share the account's slots (default 1). */
  share: number;
  /** Higher goes first for slots other projects leave free (default 0). */
  priority: number;
  /**
   * Optional. A saved reading older than this many hours no longer counts. Default: the
   * window's length (5 hours, 7 days), or 6 hours for a reading without a known window.
   */
  maxReadingAgeHours?: number;
  /** Streams across every project on this account. Default: the largest maxStreams of the running projects. */
  accountStreams?: number;
}

export const USAGE_MODES = ["pace", "fixed", "off"] as const;
export type UsageMode = (typeof USAGE_MODES)[number];

/**
 * The highest hardLimit Orchid accepts (#232). At 100% the account's own usage limit stops every
 * session until the reset, the orchestrator's included, so Orchid keeps a little room below it.
 */
export const MAX_HARD_LIMIT = 0.98;

export const DEFAULT_USAGE: UsageConfig = {
  mode: "pace",
  hardLimit: 0.9,
  pace: { ignoreBelow: 0.5, fixOnlyBelow: 0.5, curve: 1, boostStreams: 0, boostAt: 1.5, boostWithinHours: 24 },
  share: 1,
  priority: 0,
};
