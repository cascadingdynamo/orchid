import { consumeAnswer, isYes } from "./answers.js";
import type { Ledger, Question } from "./ledger.js";

/**
 * The owner's way past a gate that blocks by default (selfcheck, close_verify): a question with
 * Orchid's recommendation, about one exact thing (a commit, a list of unchecked points). An agent
 * never goes past these on its own reason; its reason only goes into the question.
 */

const matches = (q: Question, tag: string, key: string) => q.agent_id === tag && q.text.includes(`[${key}]`);

/** Whether the owner said yes to going past `tag` for `key`. */
export function ownerOverride(ledger: Ledger, tag: string, key: string): boolean {
  const q = ledger.listQuestions().filter((x) => matches(x, tag, key)).at(-1);
  return isYes(consumeAnswer(ledger, q));
}

/** Ask the owner once per `tag` and `key`, with Orchid's recommendation and why; returns the question, new or already asked. */
export function askOwnerOverride(ledger: Ledger, tag: string, key: string, text: string, recommend: "approve" | "reject", why: string): Question {
  const asked = ledger.listQuestions().filter((x) => matches(x, tag, key)).at(-1);
  if (asked) return asked;
  return ledger.askQuestion({ agent_id: tag, kind: "confirm", text: `${text} [${key}]`, recommend, why });
}
