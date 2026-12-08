import type { Ledger } from "../ledger/ledger.js";

/**
 * The owner's "spend freely until the reset" switch (#232): pacing is off, as with
 * `usage.mode: "off"`, until the next 7-day reset, then it ends by itself. Only
 * `usage.hardLimit` still stops new streams. It is a ledger setting stored with its end time,
 * so every process sees it and nobody has to remember to undo it. Set and cleared only through
 * the owner actions in src/actors/owner-state.ts, which check that the caller is the owner.
 */

const KEY = "usage.free";

export interface SpendFreely {
  /** When it ends: the 7-day reset it was set for, ms since the epoch. */
  until: number;
  /** ISO time it was turned on. */
  since: string;
  /** Who turned it on: "owner" or "owner (Discord)". */
  by: string;
}

function read(ledger: Ledger): SpendFreely | undefined {
  const raw = ledger.getSetting(KEY);
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<SpendFreely>;
    return typeof v.until === "number" && Number.isFinite(v.until) ? { until: v.until, since: String(v.since ?? ""), by: String(v.by ?? "unknown") } : undefined;
  } catch {
    return undefined;
  }
}

/** The switch while it is on; undefined when it is off or has reached its end time. */
export function spendFreely(ledger: Ledger, now = Date.now()): SpendFreely | undefined {
  const v = read(ledger);
  return v && v.until > now ? v : undefined;
}

/** Turn it on until `until`. Callers check the owner first (owner-state.ts). */
export function setSpendFreely(ledger: Ledger, until: number, by: string, now = Date.now()): SpendFreely {
  const v: SpendFreely = { until, since: new Date(now).toISOString(), by };
  ledger.transaction(() => {
    ledger.setSetting(KEY, JSON.stringify(v));
    ledger.logEvent("usage.free.on", { until: new Date(until).toISOString() }, by);
  });
  return v;
}

/** Turn it off. False when it was not on (or had already ended). */
export function clearSpendFreely(ledger: Ledger, by: string, now = Date.now()): boolean {
  const was = read(ledger);
  if (!was) return false;
  ledger.transaction(() => {
    ledger.setSetting(KEY, undefined);
    if (was.until > now) ledger.logEvent("usage.free.off", { until: new Date(was.until).toISOString() }, by);
  });
  return was.until > now;
}
