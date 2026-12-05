import type { Ledger, Question } from "./ledger.js";

/** A yes from the owner: Approve, Approved, yes, y, ok. */
export const YES = /^(y|yes|approve|approved|ok)$/i;

export function isYes(q: Pick<Question, "status" | "answer"> | undefined): boolean {
  return !!q && q.status === "answered" && YES.test((q.answer ?? "").trim());
}

/**
 * Read a question in order to act on its answer. Every consumer of an answer goes through here
 * (the supervisor's relay, the daemon's loops, the gates), so an answered question is marked
 * acted on the moment anything uses it. A change inside questions.changeWindowMinutes then goes
 * to the orchestrator as an undo request instead of quietly replacing an answer that already did
 * something. Reading for display (recall, Discord) does not count.
 */
export function consumeAnswer(ledger: Ledger, ref: number | Question | undefined): Question | undefined {
  if (ref === undefined) return undefined;
  const q = typeof ref === "number" ? ledger.getQuestion(ref) : ledger.getQuestion(ref.id);
  if (q?.status === "answered" && !q.acted_at) {
    ledger.markActed(q.id);
    return ledger.getQuestion(q.id);
  }
  return q;
}
