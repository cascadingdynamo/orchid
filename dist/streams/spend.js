/**
 * Estimated API spend (#142). Claude Code reports each process's running total (the SDK's
 * total_cost_usd, an estimate, not the invoice); Orchid adds the change at every turn end to the
 * session, the project's month and the account's month. Months are calendar months in UTC.
 */
/** The month `now` falls in, as YYYY-MM in UTC. */
export function monthOf(now) {
    return new Date(now).toISOString().slice(0, 7);
}
/** The first moment of the month after `now`'s, UTC, in ms. */
export function nextMonthStart(now) {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
/**
 * Record a turn's spend and return it. The running total restarts at a new process, a /clear or
 * a crash result with zeroes; a total below the last one is a new count, so all of it is new spend.
 */
export function recordSpend(i) {
    const before = i.last.get(i.sessionId) ?? 0;
    const delta = Math.max(0, i.cost >= before ? i.cost - before : i.cost);
    if (delta <= 0) {
        i.last.set(i.sessionId, i.cost);
        return { delta: 0 };
    }
    const month = monthOf(i.now);
    i.ledger.transaction(() => {
        i.ledger.setSessionCost(i.sessionId, (i.ledger.getSession(i.sessionId)?.cost_usd ?? 0) + delta);
        i.ledger.addSpent(month, i.billing, delta);
    });
    // Only once the ledger has it: a failed write leaves the turn to be counted with the next total.
    i.last.set(i.sessionId, i.cost);
    // The account database is shared and may fail; the project's own record and budget check go on without it.
    try {
        i.account?.addSpend(i.root, month, delta, i.billing);
    }
    catch (err) {
        return { delta, accountError: err instanceof Error ? err : new Error(String(err)) };
    }
    return { delta };
}
/** Dollars for a line: cents for spend, whole dollars for a whole budget. */
export function usd(n, cents = false) {
    return `$${cents || !Number.isInteger(n) ? n.toFixed(2) : String(n)}`;
}
/** The one way spend against a budget is said: "API $12.40 of $50 this month". */
export function apiLine(spent, budget) {
    return Number.isFinite(spent) ? `API ${usd(spent, true)} of ${usd(budget)} this month` : `API spend this month unreadable (budget ${usd(budget)})`;
}
/** How the supervisor's sessions bill, as it last started, for readers apart from it (`orchid status`). */
export const BILLING_KEY = "billing.kind";
/** `orchid status`'s line for API billing; nothing for a subscription. */
export function apiStatusLines(ledger, budget, now = Date.now()) {
    return ledger.getSetting(BILLING_KEY) === "api" ? [`${apiLine(ledger.apiSpent(monthOf(now)), budget.monthlyUsd)}.`] : [];
}
