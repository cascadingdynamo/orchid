import type { ApiBudget } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import type { Account } from "./account.js";

/**
 * Estimated API spend (#142). Claude Code reports each process's running total (the SDK's
 * total_cost_usd, an estimate, not the invoice); Orchid adds the change at every turn end to the
 * session, the project's month and the account's month. Months are calendar months in UTC.
 */

/** The month `now` falls in, as YYYY-MM in UTC. */
export function monthOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** The first moment of the month after `now`'s, UTC, in ms. */
export function nextMonthStart(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export interface SpendInput {
  ledger: Ledger;
  account?: Account;
  root: string;
  sessionId: string;
  /** The process's running total, as turn_end reported it. */
  cost: number;
  /** The last running total seen per session, kept by the caller for the life of the process. */
  last: Map<string, number>;
  now: number;
  /** How the session bills: kept apart, so only API-billed spend counts toward API budgets. */
  billing: "api" | "subscription";
}

/** A turn's recorded spend; `accountError` when the account database could not take it. */
export interface SpendResult {
  delta: number;
  accountError?: Error;
}

/**
 * Record a turn's spend and return it. The running total restarts at a new process, a /clear or
 * a crash result with zeroes; a total below the last one is a new count, so all of it is new spend.
 */
export function recordSpend(i: SpendInput): SpendResult {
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
  } catch (err) {
    return { delta, accountError: err instanceof Error ? err : new Error(String(err)) };
  }
  return { delta };
}

/** Dollars for a line: cents for spend, whole dollars for a whole budget. */
export function usd(n: number, cents = false): string {
  return `$${cents || !Number.isInteger(n) ? n.toFixed(2) : String(n)}`;
}

/** The one way spend against a budget is said: "API $12.40 of $50 this month". */
export function apiLine(spent: number, budget: number): string {
  return Number.isFinite(spent) ? `API ${usd(spent, true)} of ${usd(budget)} this month` : `API spend this month unreadable (budget ${usd(budget)})`;
}

/** How the supervisor's sessions bill, as it last started, for readers apart from it (`orchid status`). */
export const BILLING_KEY = "billing.kind";

/** `orchid status`'s line for API billing; nothing for a subscription. */
export function apiStatusLines(ledger: Ledger, budget: ApiBudget, now = Date.now()): string[] {
  return ledger.getSetting(BILLING_KEY) === "api" ? [`${apiLine(ledger.apiSpent(monthOf(now)), budget.monthlyUsd)}.`] : [];
}
