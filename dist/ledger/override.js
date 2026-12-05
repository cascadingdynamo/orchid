import { consumeAnswer, isYes } from "./answers.js";
/**
 * The owner's way past a gate that blocks by default (selfcheck, close_verify): a question with
 * Orchid's recommendation, about one exact thing (a commit, a list of unchecked points). An agent
 * never goes past these on its own reason; its reason only goes into the question.
 */
const matches = (q, tag, key) => q.agent_id === tag && q.text.includes(`[${key}]`);
/** Whether the owner said yes to going past `tag` for `key`. */
export function ownerOverride(ledger, tag, key) {
    const q = ledger.listQuestions().filter((x) => matches(x, tag, key)).at(-1);
    return isYes(consumeAnswer(ledger, q));
}
/** Ask the owner once per `tag` and `key`, with Orchid's recommendation and why; returns the question, new or already asked. */
export function askOwnerOverride(ledger, tag, key, text, recommend, why) {
    const asked = ledger.listQuestions().filter((x) => matches(x, tag, key)).at(-1);
    if (asked)
        return asked;
    return ledger.askQuestion({ agent_id: tag, kind: "confirm", text: `${text} [${key}]`, recommend, why });
}
