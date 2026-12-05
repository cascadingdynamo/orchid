import type { OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { accountFromEnv, type Account } from "./account.js";

/**
 * The usage budget: how many streams may run, from Claude Code's rate-limit readings.
 *
 * In "pace" mode (the default) it compares how much of a window is left with how much
 * time is left before it resets. 90% used with one day left of seven is close to even
 * pace; 80% used with four days left is far ahead of it. The stream cap scales with that
 * ratio, so a heavy week slows down early and a light week can use what is left before
 * it resets. The hard limit always stops new streams.
 */

export type UsageLevel = "ok" | "boost" | "soft" | "hard" | "limited";

export interface Budget {
  /** The cap Orchid enforces now. Pace can lower maxStreams, or raise it near a reset when boostStreams is set. */
  cap: number;
  level: UsageLevel;
  /** Only the fix lane may open new streams. */
  fixOnly?: boolean;
  reason?: string;
  /** Remaining quota share over remaining time share, for the window that decided: 1 is even pace. */
  pace?: number;
  /** Saved readings left out because they are too old to trust, one line each. */
  stale?: string[];
}

export interface UsageConfig {
  /** "pace" scales with time left in the window; "fixed" uses softLimit alone, as before. */
  mode: "pace" | "fixed";
  /** At or past this share of any window, no new streams. */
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

export const DEFAULT_USAGE: UsageConfig = {
  mode: "pace",
  hardLimit: 0.9,
  pace: { ignoreBelow: 0.5, fixOnlyBelow: 0.5, curve: 1, boostStreams: 0, boostAt: 1.5, boostWithinHours: 24 },
  share: 1,
  priority: 0,
};

const HOUR = 3_600_000;
/** Window lengths by Claude Code's rateLimitType. */
export const WINDOW_MS: Record<string, number> = {
  five_hour: 5 * HOUR,
  seven_day: 168 * HOUR,
  seven_day_opus: 168 * HOUR,
  seven_day_sonnet: 168 * HOUR,
};

export interface UsageReading {
  status?: string;
  utilization?: number;
  window?: string;
  /** ms since the epoch. */
  resetsAt?: number;
}

/** A reading as the supervisor saves it: when it was taken and by which project. */
export interface SavedReading extends UsageReading {
  /** ISO time the reading arrived. */
  at?: string;
  /** The project whose session reported it. */
  from?: string;
}

/**
 * How long a refusal without a reset time holds new streams before one probe session may try.
 * The supervisor's first back-off step uses the same wait.
 */
export const LIMIT_RETRY_MS = 15 * 60_000;
/** Allowed clock skew before a reading counts as dated in the future. */
const SKEW_MS = 5 * 60_000;

const pct = (x: number) => `${Math.round(x * 100)}%`;
function timeLeft(ms: number): string {
  if (ms >= 24 * HOUR) return `${(ms / (24 * HOUR)).toFixed(1)} days`;
  if (ms >= HOUR) return `${(ms / HOUR).toFixed(1)} hours`;
  return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
}

const windowName = (r: UsageReading) => (r.window ? r.window.replace(/_/g, "-") : "usage");
const takenAt = (r: SavedReading) => (r.at ? Date.parse(r.at) : NaN);
const ageText = (ms: number) => (ms < 60_000 ? "under a minute" : timeLeft(ms));
const sourceText = (r: SavedReading) => (r.from ? `from ${r.from}` : "source not recorded");

/** How old a saved reading may be and still count. */
export function maxReadingAge(r: UsageReading, usage: UsageConfig): number {
  if (usage.maxReadingAgeHours !== undefined) return usage.maxReadingAgeHours * HOUR;
  return (r.window ? WINDOW_MS[r.window] : undefined) ?? 6 * HOUR;
}

/**
 * Why a saved reading is too old to trust, or undefined when it still counts. A reading
 * without a time is judged by its reset time alone, as before readings carried one.
 * Old readings must not block: while nothing runs, no session reports a newer one.
 */
export function staleReading(r: SavedReading, usage: UsageConfig, now: number): string | undefined {
  const t = takenAt(r);
  if (!Number.isFinite(t)) return undefined;
  if (t > now + SKEW_MS) return `${windowName(r)} reading dated ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC, in the future (${sourceText(r)}): ignored`;
  if (now - t > maxReadingAge(r, usage)) return `${windowName(r)} reading ${ageText(now - t)} old (${sourceText(r)}): stale, ignored`;
  return undefined;
}

/** The budget one reading allows, or undefined when it says nothing (its window reset, or no figure and no warning). */
export function readingBudget(r: SavedReading, usage: UsageConfig, maxStreams: number, now: number): Budget | undefined {
  // Past its reset time the window has started over: nothing of it is used.
  if (r.resetsAt && r.resetsAt <= now) return undefined;
  const halfCap = Math.max(1, Math.floor(maxStreams / 2));
  const name = windowName(r);
  const used = typeof r.utilization === "number" ? r.utilization : undefined;
  if (r.status === "rejected" && !r.resetsAt) {
    // No reset time to wait for: hold briefly, then let one session try, so a fresh reading replaces this one.
    const ago = now - takenAt(r);
    if (ago < LIMIT_RETRY_MS) {
      return { cap: 0, level: "hard", reason: `Claude Code refused a session and gave no reset time: no new streams for ${timeLeft(LIMIT_RETRY_MS - ago)}` };
    }
    return { cap: 1, level: "soft", reason: `Claude Code refused a session${Number.isFinite(ago) ? ` ${ageText(ago)} ago` : ""} and gave no reset time: one probe session to get a fresh reading` };
  }
  if (r.status === "rejected" || (used !== undefined && used >= usage.hardLimit)) {
    return { cap: 0, level: "hard", reason: `usage at the hard limit${used !== undefined ? ` (${pct(used)} of the ${name} window)` : ""}: no new streams` };
  }
  if (used === undefined) {
    return r.status === "allowed_warning" ? { cap: halfCap, level: "soft", fixOnly: true, reason: "Claude Code warns usage is high: half the cap, fix lane only" } : undefined;
  }
  const floor = usage.softLimit ?? (usage.mode === "fixed" ? 0.75 : undefined);
  const floorBudget: Budget | undefined =
    floor !== undefined && used >= floor ? { cap: halfCap, level: "soft", fixOnly: true, reason: `usage past the soft limit (${pct(used)} of the ${name} window): half the cap, fix lane only` } : undefined;
  const len = r.window ? WINDOW_MS[r.window] : undefined;
  if (usage.mode === "fixed" || !len || !r.resetsAt) return floorBudget;

  const msLeft = r.resetsAt - now;
  const left = Math.min(1, Math.max(msLeft / len, 1e-6));
  const pace = (1 - used) / left;
  const p = usage.pace;
  const where = `${pct(used)} used with ${timeLeft(msLeft)} left of the ${name} window`;
  if (floorBudget) return { ...floorBudget, pace };
  if (p.boostStreams > 0 && len > 5 * HOUR && msLeft <= p.boostWithinHours * HOUR && pace >= p.boostAt) {
    return { cap: maxStreams + p.boostStreams, level: "boost", pace, reason: `${where}: use it before it resets, ${p.boostStreams} extra stream${p.boostStreams === 1 ? "" : "s"}` };
  }
  if (pace >= 1 || used < p.ignoreBelow) return { cap: maxStreams, level: "ok", pace };
  const cap = Math.max(1, Math.floor(maxStreams * Math.pow(pace, p.curve)));
  const fixOnly = pace < p.fixOnlyBelow;
  return { cap, level: "soft", fixOnly, pace, reason: `${where}, ahead of an even pace (${pct(pace)} of it): ${cap} stream${cap === 1 ? "" : "s"}${fixOnly ? ", fix lane only" : ""}` };
}

const RANK: Record<UsageLevel, number> = { limited: 0, hard: 1, soft: 2, ok: 3, boost: 4 };

/**
 * The latest reading for each window, saved by the supervisor. Falls back to the single
 * `usage.last`. With an account (several projects on one login), the newest reading of each
 * window from any project counts, so a quiet project paces by its busy neighbour's readings.
 * Readings `unusable` flags (stale, future-dated) lose to any usable one of their window, so a bad
 * reading never hides a good one; a window with only unusable readings keeps its newest, to be reported.
 */
export function usageReadings(ledger: Ledger, account?: Pick<Account, "readings">, unusable: (r: SavedReading) => boolean = () => false): SavedReading[] {
  const rows = ledger.db.prepare("SELECT value FROM kv WHERE key LIKE 'usage.window.%'").all() as { value: string }[];
  const out = rows.map((r) => JSON.parse(r.value) as SavedReading);
  if (!out.length) {
    const last = ledger.getSetting("usage.last");
    if (last) out.push(JSON.parse(last) as SavedReading);
  }
  const by = new Map<string, { r: SavedReading; ok: boolean }>();
  for (const r of [...out, ...((account?.readings() ?? []) as SavedReading[])]) {
    const key = r.window ?? "usage";
    const ok = !unusable(r);
    const had = by.get(key);
    if (!had || (ok && !had.ok) || (ok === had.ok && (r.at ?? "") > (had.r.at ?? ""))) by.set(key, { r, ok });
  }
  return [...by.values()].map((x) => x.r);
}

/** Usage reserved for scheduled jobs (`orchid schedule`): a share of the limit, until the job runs. */
export function reservations(ledger: Ledger, now: number): { job: string; share: number; until: number }[] {
  const rows = ledger.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'usage.reserve:%'").all() as { key: string; value: string }[];
  return rows
    .map((r) => ({ job: r.key.slice("usage.reserve:".length), ...(JSON.parse(r.value) as { share: number; until: number }) }))
    .filter((r) => r.until + 6 * HOUR > now);
}

/** What the usage budget allows right now: the strictest of the windows. */
export function usageBudget(ledger: Ledger, config: OrchidConfig, now = Date.now(), account: Account | undefined = accountFromEnv()): Budget {
  const max = config.maxStreams;
  if (ledger.getSetting("usage.limit")) return { cap: 0, level: "limited", reason: "waiting for the usage limit to reset" };
  const until = account?.limitedUntil(now);
  if (until) return { cap: 0, level: "limited", reason: `the account reached its usage limit (another project hit it); it resets ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC` };
  let best: Budget = { cap: max, level: "ok" };
  let boost: Budget | undefined;
  const stale: string[] = [];
  const reserved = reservations(ledger, now);
  for (const raw of usageReadings(ledger, account, (r) => staleReading(r, config.usage, now) !== undefined)) {
    const old = staleReading(raw, config.usage, now);
    if (old) {
      stale.push(old);
      continue;
    }
    // Usage the owner reserved for a scheduled job counts as used, so streams leave room for it.
    const held = reserved.filter((x) => !raw.resetsAt || x.until < raw.resetsAt).reduce((n, x) => n + x.share, 0);
    const r = held && typeof raw.utilization === "number" ? { ...raw, utilization: raw.utilization + held } : raw;
    const found = readingBudget(r, config.usage, max, now);
    if (!found) continue;
    // Name the reading behind a slowdown, so the owner can tell a real reading from a leftover one.
    const t = takenAt(raw);
    const b = found.reason && found.level !== "boost" ? { ...found, reason: `${found.reason} (reading ${Number.isFinite(t) ? `${ageText(now - t)} old` : "time not recorded"}, ${sourceText(raw)})` } : found;
    if (b.level === "boost") {
      boost ??= b;
      continue;
    }
    if (RANK[b.level] < RANK[best.level] || (b.level === best.level && b.cap < best.cap)) best = b;
    else if (b.fixOnly && best.level === "soft") best = { ...best, fixOnly: true };
  }
  // A boost needs every other window to be on pace.
  const out = best.level === "ok" && boost ? boost : best;
  return stale.length ? { ...out, stale } : out;
}

/** What the usage budget says, for `orchid status` and `orchid stream list`: nothing when all is well. */
export function usageLines(b: Budget): string[] {
  const lines = b.level !== "ok" && b.reason ? [`Usage: ${b.reason}.`] : [];
  return [...lines, ...(b.stale ?? []).map((x) => `Usage: ${x}.`)];
}
