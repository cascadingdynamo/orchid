import type { Ledger } from "../ledger/ledger.js";

/**
 * How much of the weekly limit a full 5-hour window is. Marc's observation (2026-12-05): about one
 * full 5-hour window a day, so a whole window is roughly 1/7 (14%) of the week. That is the start;
 * Orchid then measures it from how the weekly reading moves against the 5-hour one over the same
 * stretch, since Anthropic can change it. Used to translate between windows: a job's 5-hour cost in
 * weekly terms, and its weekly size in 5-hour terms.
 */

export const DEFAULT_RATIO = 1 / 7;
const KEY = "usage.ratio";
const LAST = "usage.ratio.last";

interface Snapshot {
  five: number;
  week: number;
  fiveReset?: number;
  weekReset?: number;
}

export function weekPerSession(ledger: Ledger): { ratio: number; samples: number } {
  const raw = ledger.getSetting(KEY);
  return raw ? (JSON.parse(raw) as { ratio: number; samples: number }) : { ratio: DEFAULT_RATIO, samples: 0 };
}

/**
 * Learn from the latest readings: when both windows moved without a reset in between, and the
 * 5-hour one moved enough to mean something, the weekly rise over the 5-hour rise is one sample.
 * Samples are blended slowly, so one odd stretch does not swing it.
 */
export function learnRatio(ledger: Ledger, five: { used: number; resetsAt?: number } | undefined, week: { used: number; resetsAt?: number } | undefined): number {
  const current = weekPerSession(ledger);
  if (!five || !week) return current.ratio;
  const now: Snapshot = { five: five.used, week: week.used, fiveReset: five.resetsAt, weekReset: week.resetsAt };
  const raw = ledger.getSetting(LAST);
  const last = raw ? (JSON.parse(raw) as Snapshot) : undefined;
  if (!last || last.fiveReset !== now.fiveReset || last.weekReset !== now.weekReset || now.five < last.five || now.week < last.week) {
    ledger.setSetting(LAST, JSON.stringify(now));
    return current.ratio;
  }
  const dFive = now.five - last.five;
  if (dFive < 0.1) return current.ratio;
  const sample = Math.min(0.5, Math.max(0.03, (now.week - last.week) / dFive));
  const ratio = current.samples ? current.ratio * 0.8 + sample * 0.2 : current.ratio * 0.5 + sample * 0.5;
  ledger.setSetting(KEY, JSON.stringify({ ratio, samples: current.samples + 1 }));
  ledger.setSetting(LAST, JSON.stringify(now));
  return ratio;
}

/** A share of one window in another's terms. */
export function translate(share: number, from: string, to: string, ratio: number): number {
  const isFive = (w: string) => w === "five_hour";
  if (isFive(from) === isFive(to)) return share;
  return isFive(from) ? share * ratio : Math.min(1, share / ratio);
}
