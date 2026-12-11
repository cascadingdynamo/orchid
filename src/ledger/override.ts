import { isYes, latestOwnerDecision } from "./answers.js";
import type { Ledger, Question } from "./ledger.js";

/**
 * The owner's way past a gate that blocks by default (selfcheck, close_verify): a question with
 * Orchid's recommendation, about one exact thing (a commit, a list of unchecked points). An agent
 * never goes past these on its own reason; its reason only goes into the question.
 */

/**
 * The one test for whether a question is the override for `tag` and `key`: both are fields Orchid
 * set, compared exactly. Never the text: it quotes the worker's reason, and a reason naming
 * another commit's key would stretch one yes to a commit the owner never saw (#451).
 */
export const overrideMatches = (q: Pick<Question, "agent_id" | "override_key">, tag: string, key: string): boolean => q.agent_id === tag && q.override_key === key;

/** Whether the owner said yes to going past `tag` for `key`. */
export function ownerOverride(ledger: Ledger, tag: string, key: string): boolean {
  return isYes(latestOwnerDecision(ledger, tag, (x) => overrideMatches(x, tag, key)));
}

/**
 * Ask the owner about `tag` and `key`, with Orchid's recommendation and why; returns the question.
 * One open question per `tag`. A question's key never changes: when the key moves (a new commit,
 * the unchecked points changed), the open question for the old key is cancelled, so its card shows
 * as cancelled, and a new one is asked. An answer to the old card never counts for the new key (#451).
 */
export function askOwnerOverride(ledger: Ledger, tag: string, key: string, text: string, recommend: "approve" | "reject", why: string): Question {
  const mine = ledger.listQuestions().filter((x) => x.agent_id === tag);
  const asked = mine.filter((x) => overrideMatches(x, tag, key) && (x.status === "open" || x.answered_by === "owner")).at(-1);
  if (asked) return asked;
  for (const old of mine) if (old.status === "open") ledger.cancelQuestion(old.id);
  // The key stays at the end of the text for the owner to read; matching uses override_key only.
  return ledger.askQuestion({ agent_id: tag, subject: tag, kind: "confirm", text: `${text} [${key}]`, recommend, why, override_key: key });
}
