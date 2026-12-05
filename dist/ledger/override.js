import { isYes, latestOwnerDecision } from "./answers.js";
/**
 * The owner's way past a gate that blocks by default (selfcheck, close_verify): a question with
 * Orchid's recommendation, about one exact thing (a commit, a list of unchecked points). An agent
 * never goes past these on its own reason; its reason only goes into the question.
 */
const matches = (q, tag, key) => q.agent_id === tag && q.text.includes(`[${key}]`);
/** Whether the owner said yes to going past `tag` for `key`. */
export function ownerOverride(ledger, tag, key) {
    return isYes(latestOwnerDecision(ledger, tag, (x) => matches(x, tag, key)));
}
/**
 * Ask the owner about `tag` and `key`, with Orchid's recommendation and why; returns the question.
 * One question per `tag`: while it is open, a new key (the unchecked points changed) updates it
 * in place instead of asking again, so the owner sees one card per issue or commit.
 */
export function askOwnerOverride(ledger, tag, key, text, recommend, why) {
    const asked = ledger.listQuestions().filter((x) => matches(x, tag, key) && (x.status === "open" || x.answered_by === "owner")).at(-1);
    if (asked)
        return asked;
    return ledger.askQuestion({ agent_id: tag, subject: tag, kind: "confirm", text: `${text} [${key}]`, recommend, why });
}
