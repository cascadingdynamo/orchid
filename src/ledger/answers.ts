import { ownerAnswered } from "../authority/index.js";
import { ANSWER_USED_EVENT } from "../authority/applied.js";
import type { Ledger, Question } from "./ledger.js";

/** A yes from the owner: Approve, Approved, yes, y, ok. */
export const YES = /^(y|yes|approve|approved|ok)$/i;

/** The owner's yes: an answer from anyone else (or from before answered_by was kept) is no answer. */
export function isYes(q: Pick<Question, "status" | "answer" | "answered_by"> | undefined): boolean {
  return ownerAnswered(q) && YES.test((q!.answer ?? "").trim());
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
  // An answer that is not the owner's moves nothing: the consumer sees the question as unanswered.
  if (q?.status === "answered" && !ownerAnswered(q)) return { ...q, status: "open", answer: null };
  if (q?.status === "answered" && !q.acted_at) {
    ledger.markActed(q.id);
    // The daemon's watch checks the answer was one it applied: a forged answer that is put back
    // before the watch looks still leaves this record of being acted on (src/authority/watch.ts).
    ledger.logEvent(ANSWER_USED_EVENT, { question: q.id, answer: q.answer, answered_at: q.answered_at ?? null });
    return ledger.getQuestion(q.id);
  }
  return q;
}

/**
 * The latest question Orchid asked under `tag` that still counts: open, or answered by the owner.
 * Gates use it both to read the owner's answer and to tell whether to ask (again).
 */
export function latestOwnerDecision(ledger: Ledger, tag: string, also: (q: Question) => boolean = () => true): Question | undefined {
  const q = ledger.listQuestions().filter((x) => x.agent_id === tag && also(x) && (x.status === "open" || ownerAnswered(x))).at(-1);
  return consumeAnswer(ledger, q);
}
