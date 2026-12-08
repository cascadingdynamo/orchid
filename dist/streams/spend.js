import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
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
 * Where spend the ledger or the account database refused waits, beside the ledger (#142). It is a
 * plain file so it does not depend on the database that failed. An entry leaves it only once both
 * the ledger and the account have taken it.
 *
 * It assumes one writer: the project's one Supervisor, which the supervisor.json lock guards. Two
 * writers could each read, fold and rewrite it, and count an entry twice.
 */
export function pendingSpendFile(dir) {
    return path.join(dir, "spend-pending.json");
}
/** The pending entries; none when there is no file. Throws when the file cannot be read or parsed. */
function readPending(file) {
    if (!file)
        return [];
    let text;
    try {
        text = readFileSync(file, "utf8");
    }
    catch (err) {
        if (err.code === "ENOENT")
            return [];
        throw err;
    }
    const entries = JSON.parse(text);
    const ok = (e) => {
        const p = e;
        return typeof p === "object" && p !== null && typeof p.sessionId === "string" && typeof p.month === "string" && (p.billing === "api" || p.billing === "subscription") && Number.isFinite(p.usd) && p.usd >= 0;
    };
    if (!Array.isArray(entries) || !entries.every(ok))
        throw new Error(`${file} is not a list of pending spend`);
    return entries;
}
/** Replace the pending entries, atomically (written beside it, then renamed over it); none removes the file. */
function writePending(file, entries) {
    if (!entries.length) {
        rmSync(file, { force: true });
        return;
    }
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries));
    renameSync(tmp, file);
}
/**
 * The pending spend for a month and billing, that the ledger (or, for "account", the account total)
 * does not have yet; NaN when the file cannot be read, so a budget check fails closed.
 */
export function pendingSpent(file, month, billing, missingFrom = "ledger") {
    try {
        return readPending(file)
            .filter((e) => e.month === month && e.billing === billing && (missingFrom === "account" || !e.inLedger))
            .reduce((s, e) => s + e.usd, 0);
    }
    catch {
        return Number.NaN;
    }
}
/**
 * Write entries to the ledger in one transaction (throws if it refuses), then each to the account.
 * Returns what the account did not take, marked as in the ledger, and the account's error.
 */
function commit(i, entries) {
    const toLedger = entries.filter((e) => !e.inLedger);
    if (toLedger.length) {
        i.ledger.transaction(() => {
            for (const e of toLedger) {
                i.ledger.setSessionCost(e.sessionId, (i.ledger.getSession(e.sessionId)?.cost_usd ?? 0) + e.usd);
                i.ledger.addSpent(e.month, e.billing, e.usd);
            }
        });
    }
    // The account database is shared and may fail: what it does not take stays pending for it alone.
    for (let k = 0; k < entries.length; k++) {
        const e = entries[k];
        try {
            i.account?.addSpend(i.root, e.month, e.usd, e.billing);
        }
        catch (err) {
            return { left: entries.slice(k).map((x) => ({ ...x, inLedger: true })), accountError: err instanceof Error ? err : new Error(String(err)) };
        }
    }
    return { left: [] };
}
/** Fold pending spend into the ledger and the account. Throws while the ledger still refuses it (the file stays). */
export function foldPendingSpend(i) {
    const held = readPending(i.pending);
    if (!held.length)
        return { delta: 0 };
    const { left, accountError } = commit(i, held);
    writePending(i.pending, left);
    const delta = held.reduce((s, e) => s + e.usd, 0);
    return accountError ? { delta, accountError } : { delta };
}
/**
 * Record a turn's spend, with any pending spend, and return the turn's. The running total restarts
 * at a new process, a /clear or a crash result with zeroes; a total below the last one is a new
 * count, so all of it is new spend. When the ledger refuses the write, the turn goes to the pending
 * file (if there is one) and the error is thrown: it is counted once the ledger takes writes again,
 * even from another session. Without a pending file, the next total of the same session counts it.
 */
export function recordSpend(i) {
    const before = i.last.get(i.sessionId) ?? 0;
    const delta = Math.max(0, i.cost >= before ? i.cost - before : i.cost);
    const held = readPending(i.pending);
    const turn = delta > 0 ? [{ sessionId: i.sessionId, month: monthOf(i.now), billing: i.billing, usd: delta }] : [];
    if (!held.length && !turn.length) {
        i.last.set(i.sessionId, i.cost);
        return { delta: 0 };
    }
    let done;
    try {
        done = commit(i, [...held, ...turn]);
    }
    catch (err) {
        if (i.pending && turn.length) {
            writePending(i.pending, [...held, ...turn]);
            // The pending file has it now: the next total counts from this one.
            i.last.set(i.sessionId, i.cost);
        }
        throw err;
    }
    // Only once the ledger has it: a failed write leaves the turn to be counted later.
    i.last.set(i.sessionId, i.cost);
    // What the account did not take waits for it; without a pending file, the account total misses it.
    if (i.pending && (held.length || done.left.length))
        writePending(i.pending, done.left);
    return done.accountError ? { delta, accountError: done.accountError } : { delta };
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
