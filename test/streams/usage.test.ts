import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { DEFAULT_USAGE, readingBudget, usageBudget, type UsageConfig } from "../../src/streams/usage.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 11, 4, 12);
const week = (used: number, left: number) => ({ status: "allowed", utilization: used, window: "seven_day", resetsAt: now + left });
const usage = (over: Partial<UsageConfig> = {}, pace: Partial<UsageConfig["pace"]> = {}): UsageConfig => ({ ...DEFAULT_USAGE, ...over, pace: { ...DEFAULT_USAGE.pace, ...pace } });

describe("usage pacing", () => {
  it("weighs what is used against the time left before the reset", () => {
    // 90% used with 1 day of 7 left: a little ahead of even pace.
    expect(readingBudget(week(0.85, 1 * DAY), usage(), 4, now)).toMatchObject({ level: "ok", cap: 4 });
    const close = readingBudget(week(0.89, 1 * DAY), usage({ hardLimit: 0.95 }), 4, now)!;
    expect(close).toMatchObject({ level: "soft", cap: 3, fixOnly: false });
    expect(close.reason).toBe("89% used with 1.0 days left of the seven-day window, ahead of an even pace (77% of it): 3 streams");
    // 80% used with 4 days left: far ahead of pace, so one stream and fixes only.
    expect(readingBudget(week(0.8, 4 * DAY), usage(), 4, now)).toMatchObject({ level: "soft", cap: 1, fixOnly: true });
    // Half used with 4 days left: slightly ahead.
    expect(readingBudget(week(0.5, 4 * DAY), usage(), 4, now)).toMatchObject({ level: "soft", cap: 3, fixOnly: false });
    // Behind pace, or too early to tell: the full cap.
    expect(readingBudget(week(0.4, 3 * DAY), usage(), 4, now)).toMatchObject({ level: "ok", cap: 4 });
    expect(readingBudget(week(0.2, 6.9 * DAY), usage(), 4, now)).toMatchObject({ level: "ok", cap: 4 });
    // Below ignoreBelow (50% by default) pace does not matter: 45% with 6 days left runs everything.
    expect(readingBudget(week(0.45, 6 * DAY), usage(), 4, now)).toMatchObject({ level: "ok", cap: 4 });
    expect(readingBudget(week(0.45, 6 * DAY), usage({}, { ignoreBelow: 0.3 }), 4, now)).toMatchObject({ level: "soft", cap: 2 });
  });

  it("keeps the hard limit, a softLimit floor, and fixed mode", () => {
    expect(readingBudget(week(0.92, 1 * DAY), usage(), 4, now)).toMatchObject({ level: "hard", cap: 0 });
    // On pace, but past the owner's soft limit: throttled anyway.
    expect(readingBudget(week(0.86, 6 * HOUR), usage({ softLimit: 0.85 }), 4, now)).toMatchObject({ level: "soft", cap: 2, fixOnly: true });
    // Fixed mode ignores time: 80% is past its default 0.75 line even with hours left.
    expect(readingBudget(week(0.8, 6 * HOUR), usage({ mode: "fixed" }), 4, now)).toMatchObject({ level: "soft", cap: 2 });
    expect(readingBudget(week(0.7, 4 * DAY), usage({ mode: "fixed" }), 4, now)).toBeUndefined();
    // A reading whose window has reset says nothing.
    expect(readingBudget(week(0.99, -1), usage(), 4, now)).toBeUndefined();
  });

  it("bends the curve and boosts near a reset when asked to", () => {
    expect(readingBudget(week(0.89, 1 * DAY), usage({ hardLimit: 0.95 }, { curve: 2 }), 4, now)).toMatchObject({ cap: 2 });
    const boost = readingBudget(week(0.3, 12 * HOUR), usage({}, { boostStreams: 2 }), 4, now)!;
    expect(boost).toMatchObject({ level: "boost", cap: 6 });
    expect(boost.reason).toContain("use it before it resets, 2 extra streams");
    expect(readingBudget(week(0.3, 3 * DAY), usage({}, { boostStreams: 2 }), 4, now)).toMatchObject({ level: "ok", cap: 4 });
  });

  it("takes the strictest window, and boosts only when every window is on pace", () => {
    const ledger = new Ledger(":memory:");
    const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 4, usage: usage({}, { boostStreams: 1 }) };
    ledger.setSetting("usage.window.seven_day", JSON.stringify(week(0.3, 12 * HOUR)));
    expect(usageBudget(ledger, config, now)).toMatchObject({ level: "boost", cap: 5 });
    // Each window has its own floor: 40% of the 5-hour window in its first hour is ignored.
    ledger.setSetting("usage.window.five_hour", JSON.stringify({ status: "allowed", utilization: 0.4, window: "five_hour", resetsAt: now + 4 * HOUR }));
    expect(usageBudget(ledger, config, now)).toMatchObject({ level: "boost", cap: 5 });
    // The 5-hour window is burning fast: 80% used with 4 of 5 hours left.
    ledger.setSetting("usage.window.five_hour", JSON.stringify({ status: "allowed_warning", utilization: 0.8, window: "five_hour", resetsAt: now + 4 * HOUR }));
    expect(usageBudget(ledger, config, now)).toMatchObject({ level: "soft", cap: 1, fixOnly: true });
    ledger.setSetting("usage.limit", "{}");
    expect(usageBudget(ledger, config, now).level).toBe("limited");
    ledger.close();
  });
});
