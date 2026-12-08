import type { Ledger } from "../ledger/ledger.js";
import { enterIdle, leaveIdle } from "./idle.js";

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

/** Leave Idle and, unless the orchestrator is already running, resume it (#111, #120). */
export async function ownerResume(ledger: Ledger, sup: ResumableSupervisor | undefined, by: string): Promise<ResumeOutcome> {
  if (leaveIdle(ledger, by)) {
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
