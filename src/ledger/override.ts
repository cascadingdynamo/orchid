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
 * One question per `tag`: while it is open, a new key (the unchecked points changed) updates it
 * in place instead of asking again, so the owner sees one card per issue or commit.
 */
export function askOwnerOverride(ledger: Ledger, tag: string, key: string, text: string, recommend: "approve" | "reject", why: string): Question {
  const asked = ledger.listQuestions().filter((x) => overrideMatches(x, tag, key) && (x.status === "open" || x.answered_by === "owner")).at(-1);
  if (asked) return asked;
  // The key stays at the end of the text for the owner to read; matching uses override_key only.
  return ledger.askQuestion({ agent_id: tag, subject: tag, kind: "confirm", text: `${text} [${key}]`, recommend, why, override_key: key });
}
