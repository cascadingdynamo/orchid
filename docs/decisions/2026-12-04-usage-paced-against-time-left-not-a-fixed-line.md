---
description: Usage paced against time left, not a fixed line. Marc: "90% with 1 day remaining is different than 80% with 4 days remaining." This replaces the fixed soft limit in the design doc's usage section...
topic: usage paced against time left
status: active
---
# 2026-12-04: Usage paced against time left, not a fixed line

Marc: "90% with 1 day remaining is different than 80% with 4 days remaining." This
replaces the fixed soft limit in the design doc's usage section (part 4 above).

- **Pace.** For each window Claude Code reports (5-hour and 7-day), Orchid keeps the latest
  reading (`usage.window.<name>` in the ledger) and computes
  `pace = (1 − used) / (share of the window's time left)`. 1 is an even pace: the quota
  left would last exactly until the reset. Below 1 is ahead of pace.
- **Cap.** At pace 1 or more, or below `usage.pace.ignoreBelow` (0.5, per window) used, the full
  `maxStreams`. Ahead of pace, `cap = max(1, floor(maxStreams × pace^curve))` with `curve` 1
  (linear) by default, and below `fixOnlyBelow` (0.5) only the fix lane opens. Examples with
  4 streams: 89% used with 1 day of 7 left is pace 0.77, so 3 streams; 80% with 4 days left
  is pace 0.35, so 1 stream, fixes only; 40% with 3 days left is behind pace, so 4.
- **Use it or lose it.** `usage.pace.boostStreams` (default 0, off) adds streams over
  `maxStreams` within `boostWithinHours` (24) of a 7-day reset when pace is at least
  `boostAt` (1.5), and only if no other window is ahead of pace. Off by default because
  `maxStreams` is the owner's cap; turn it on to spend a light week's leftover quota.
- **Strictest window wins.** The 5-hour window is paced the same way (no boost), and the
  budget is the strictest of the windows.
- **Kept.** `usage.hardLimit` (0.9) still stops new streams in any window, and `rejected`
  or a usage-limit pause still opens nothing. `usage.softLimit` is now optional: in pace
  mode it is a floor that always throttles at or past it (half the cap, fix lane only);
  `usage.mode: "fixed"` restores the old behaviour, with softLimit defaulting to 0.75.
  Readings without a reset time or a known window length fall back to those lines, and a
  bare `allowed_warning` with no figure still halves the cap.
- `stream list`, `/streams` and the dashboard show the reason, such as "89% used with 1.0
  days left of the seven-day window, ahead of an even pace (77% of it): 3 streams".
