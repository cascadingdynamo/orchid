import { requireOwner, type Actor } from "../authority/index.js";
import type { Ledger } from "../ledger/ledger.js";
import type { Account } from "../streams/account.js";
import { weeklyReset } from "../streams/usage.js";
import { clearSpendFreely, setSpendFreely, spendFreely, type SpendFreely } from "../streams/usage-free.js";
import { enterIdle, ownerLeaveIdle, type HoursSource } from "./idle.js";

/**
 * The owner's Idle and resume, in one place: Discord's /orchid idle and /orchid resume and the
 * dashboard's state button all call these, so the two surfaces cannot drift apart (#167: one
 * action layer). Each surface words the outcome its own way.
 */

/** What these need of the supervisor (src/supervisor/supervisor.ts). */
export interface ResumableSupervisor {
  readonly state: string;
  readonly haltReason?: string;
  /** While stopped for the API budget: why a resume does not start it (#142). */
  readonly budgetReason?: string;
  noticeIdle?(): void;
  resume(): Promise<void>;
}

/** Turn Idle on and tell the orchestrator. False when it already was. */
export function ownerIdle(ledger: Ledger, sup: Pick<ResumableSupervisor, "noticeIdle"> | undefined, by: string): boolean {
  const entered = enterIdle(ledger, by);
  sup?.noticeIdle?.();
  return entered;
}

/**
 * - left-idle: Idle was on and the orchestrator was running (or there is none): that was all.
 * - no-supervisor: nothing to resume here.
 * - halted: the halt's cause still holds (its reason is `sup.haltReason`).
 * - pause-lifted: the pause is off, but a usage limit still holds; Orchid waits for the reset.
 * - trying: it was waiting for a usage limit; it tries now and pauses again if the limit holds.
 * - over-budget: stopped for the API budget, and still over it (its reason is `sup.budgetReason`).
 * - resumed: running again.
 */
export type ResumeOutcome = "left-idle" | "no-supervisor" | "halted" | "pause-lifted" | "trying" | "over-budget" | "resumed";

/**
 * Leave Idle and, unless the orchestrator is already running, resume it (#111, #120). `config`
 * carries the working hours: outside them the Resume lasts until the next window starts (#415).
 * `now` is when the Resume happens, judged against those hours; tests pass it so the wall clock
 * never decides the outcome (#516).
 */
export async function ownerResume(ledger: Ledger, sup: ResumableSupervisor | undefined, by: string, config?: HoursSource, now = new Date()): Promise<ResumeOutcome> {
  if (ownerLeaveIdle(ledger, by, config, now)) {
    sup?.noticeIdle?.();
    if (!sup || sup.state === "running") return "left-idle";
  }
  if (!sup) return "no-supervisor";
  const limited = sup.state === "limited";
  const budget = limited && sup.budgetReason !== undefined;
  await sup.resume();
  const after = sup.state;
  if (after === "halted") return "halted";
  if (budget) return after === "limited" ? "over-budget" : "resumed";
  if (!limited && after === "limited") return "pause-lifted";
  return limited ? "trying" : "resumed";
}

/**
 * The owner's "spend freely until the reset" (#232): pacing off until the next weekly reset.
 * Discord's /orchid usage and `orchid usage` call these; the dashboard's owner controls (#167)
 * hook in here too. Agents are refused in either role.
 * - on: turned on, ending at `state.until`. already: it was on (state is the running one).
 * - no-reset: no weekly reset time is known yet, so there is nothing for it to end at.
 */
/** A weekly window's length: the longest spending freely can last. */
const WEEK_MS = 7 * 24 * 3_600_000;

export type SpendFreelyOutcome = { kind: "on" | "already"; state: SpendFreely } | { kind: "no-reset" };

export function ownerSpendFreely(ledger: Ledger, who: Actor, now = Date.now(), account?: Account): SpendFreelyOutcome {
  requireOwner(who, "usage.free");
  const running = spendFreely(ledger, now);
  if (running) return { kind: "already", state: running };
  const reset = weeklyReset(ledger, now, account);
  if (!reset) return { kind: "no-reset" };
  // Readings are files an agent without the OS sandbox could write: never past one week from now.
  return { kind: "on", state: setSpendFreely(ledger, Math.min(reset, now + WEEK_MS), who.id, now) };
}

/** Back to paced before the reset. False when spending freely was not on. */
export function ownerSpendPaced(ledger: Ledger, who: Actor, now = Date.now()): boolean {
  requireOwner(who, "usage.free");
  return clearSpendFreely(ledger, who.id, now);
}

/** The reply for an outcome, the same words from the CLI and Discord. */
export function spendFreelyText(o: SpendFreelyOutcome, cmd = "orchid"): string {
  const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (o.kind === "no-reset") return "Not turned on: Orchid doesn't know when your weekly limit resets yet. Claude Code reports it with the first usage reading, so try again once a session has run.";
  if (o.kind === "already") return `Already spending freely until ${at(o.state.until)}.`;
  return `Spending freely until ${at(o.state.until)}, the next weekly reset: pacing is off, and usage.hardLimit still stops new streams. \`${cmd} usage paced\` ends it sooner.`;
}
