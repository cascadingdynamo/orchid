import { accountFromEnv } from "./account.js";
export const DEFAULT_USAGE = {
    mode: "pace",
    hardLimit: 0.9,
    pace: { ignoreBelow: 0.5, fixOnlyBelow: 0.5, curve: 1, boostStreams: 0, boostAt: 1.5, boostWithinHours: 24 },
    share: 1,
    priority: 0,
};
const HOUR = 3_600_000;
/** Window lengths by Claude Code's rateLimitType. */
export const WINDOW_MS = {
    five_hour: 5 * HOUR,
    seven_day: 168 * HOUR,
    seven_day_opus: 168 * HOUR,
    seven_day_sonnet: 168 * HOUR,
};
const pct = (x) => `${Math.round(x * 100)}%`;
function timeLeft(ms) {
    if (ms >= 24 * HOUR)
        return `${(ms / (24 * HOUR)).toFixed(1)} days`;
    if (ms >= HOUR)
        return `${(ms / HOUR).toFixed(1)} hours`;
    return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
}
/** The budget one reading allows, or undefined when it says nothing (stale, or no figure and no warning). */
export function readingBudget(r, usage, maxStreams, now) {
    if (r.resetsAt && r.resetsAt <= now)
        return undefined;
    const halfCap = Math.max(1, Math.floor(maxStreams / 2));
    const name = r.window ? r.window.replace(/_/g, "-") : "usage";
    const used = typeof r.utilization === "number" ? r.utilization : undefined;
    if (r.status === "rejected" || (used !== undefined && used >= usage.hardLimit)) {
        return { cap: 0, level: "hard", reason: `usage at the hard limit${used !== undefined ? ` (${pct(used)} of the ${name} window)` : ""}: no new streams` };
    }
    if (used === undefined) {
        return r.status === "allowed_warning" ? { cap: halfCap, level: "soft", fixOnly: true, reason: "Claude Code warns usage is high: half the cap, fix lane only" } : undefined;
    }
    const floor = usage.softLimit ?? (usage.mode === "fixed" ? 0.75 : undefined);
    const floorBudget = floor !== undefined && used >= floor ? { cap: halfCap, level: "soft", fixOnly: true, reason: `usage past the soft limit (${pct(used)} of the ${name} window): half the cap, fix lane only` } : undefined;
    const len = r.window ? WINDOW_MS[r.window] : undefined;
    if (usage.mode === "fixed" || !len || !r.resetsAt)
        return floorBudget;
    const msLeft = r.resetsAt - now;
    const left = Math.min(1, Math.max(msLeft / len, 1e-6));
    const pace = (1 - used) / left;
    const p = usage.pace;
    const where = `${pct(used)} used with ${timeLeft(msLeft)} left of the ${name} window`;
    if (floorBudget)
        return { ...floorBudget, pace };
    if (p.boostStreams > 0 && len > 5 * HOUR && msLeft <= p.boostWithinHours * HOUR && pace >= p.boostAt) {
        return { cap: maxStreams + p.boostStreams, level: "boost", pace, reason: `${where}: use it before it resets, ${p.boostStreams} extra stream${p.boostStreams === 1 ? "" : "s"}` };
    }
    if (pace >= 1 || used < p.ignoreBelow)
        return { cap: maxStreams, level: "ok", pace };
    const cap = Math.max(1, Math.floor(maxStreams * Math.pow(pace, p.curve)));
    const fixOnly = pace < p.fixOnlyBelow;
    return { cap, level: "soft", fixOnly, pace, reason: `${where}, ahead of an even pace (${pct(pace)} of it): ${cap} stream${cap === 1 ? "" : "s"}${fixOnly ? ", fix lane only" : ""}` };
}
const RANK = { limited: 0, hard: 1, soft: 2, ok: 3, boost: 4 };
/**
 * The latest reading for each window, saved by the supervisor. Falls back to the single
 * `usage.last`. With an account (several projects on one login), the newest reading of each
 * window from any project counts, so a quiet project paces by its busy neighbour's readings.
 */
export function usageReadings(ledger, account) {
    const rows = ledger.db.prepare("SELECT value FROM kv WHERE key LIKE 'usage.window.%'").all();
    const out = rows.map((r) => JSON.parse(r.value));
    if (!out.length) {
        const last = ledger.getSetting("usage.last");
        if (last)
            out.push(JSON.parse(last));
    }
    if (!account)
        return out;
    const by = new Map();
    for (const r of [...out, ...account.readings()]) {
        const key = r.window ?? "usage";
        const had = by.get(key);
        if (!had || (r.at ?? "") > (had.at ?? ""))
            by.set(key, r);
    }
    return [...by.values()];
}
/** Usage reserved for scheduled jobs (`orchid schedule`): a share of the limit, until the job runs. */
export function reservations(ledger, now) {
    const rows = ledger.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'usage.reserve:%'").all();
    return rows
        .map((r) => ({ job: r.key.slice("usage.reserve:".length), ...JSON.parse(r.value) }))
        .filter((r) => r.until + 6 * HOUR > now);
}
/** What the usage budget allows right now: the strictest of the windows. */
export function usageBudget(ledger, config, now = Date.now(), account = accountFromEnv()) {
    const max = config.maxStreams;
    if (ledger.getSetting("usage.limit"))
        return { cap: 0, level: "limited", reason: "waiting for the usage limit to reset" };
    const until = account?.limitedUntil(now);
    if (until)
        return { cap: 0, level: "limited", reason: `the account reached its usage limit (another project hit it); it resets ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC` };
    let best = { cap: max, level: "ok" };
    let boost;
    const reserved = reservations(ledger, now);
    for (const raw of usageReadings(ledger, account)) {
        // Usage the owner reserved for a scheduled job counts as used, so streams leave room for it.
        const held = reserved.filter((x) => !raw.resetsAt || x.until < raw.resetsAt).reduce((n, x) => n + x.share, 0);
        const r = held && typeof raw.utilization === "number" ? { ...raw, utilization: raw.utilization + held } : raw;
        const b = readingBudget(r, config.usage, max, now);
        if (!b)
            continue;
        if (b.level === "boost") {
            boost ??= b;
            continue;
        }
        if (RANK[b.level] < RANK[best.level] || (b.level === best.level && b.cap < best.cap))
            best = b;
        else if (b.fixOnly && best.level === "soft")
            best = { ...best, fixOnly: true };
    }
    // A boost needs every other window to be on pace.
    return best.level === "ok" && boost ? boost : best;
}
