import { consumeAnswer, isYes } from "../ledger/answers.js";
import type { Ledger } from "../ledger/ledger.js";
import type { UpdateCheck } from "./update.js";

/**
 * A new Orchid release is offered to the owner as a confirm question, never applied on its own.
 * One question per release, in the first project's #inbox. Approving it requests the update,
 * which the supervisor applies at the next task boundary (checkpoint, restart, rollback on failure).
 */

export const updateTag = (tag: string) => `orchid-update:${tag}`;
const HANDLED = (tag: string) => `update.offer.handled:${tag}`;

/** Ask about a newer release, once. Returns the question id when one was asked. */
export function offerUpdate(ledger: Ledger, check: UpdateCheck): number | undefined {
  if (!check.available || !check.latest) return undefined;
  const tag = updateTag(check.latest);
  if (ledger.listQuestions().some((q) => q.agent_id === tag)) return undefined;
  const q = ledger.askQuestion({
    agent_id: tag,
    kind: "confirm",
    text: `Orchid ${check.latest} is out (you run ${check.current}).${check.url ? ` What changed: ${check.url}` : ""} Update now? It applies at the next task boundary: the orchestrator checkpoints, Orchid restarts on the new version, and rolls back if that fails. Ledgers are backed up first.`,
    recommend: "approve",
    why: "It waits for a task boundary and rolls back if the new version fails to start.",
  });
  ledger.logEvent("orchid.update_offered", { tag: check.latest, question: q.id }, "supervisor");
  return q.id;
}

/** The release the owner approved and that has not been acted on yet. Marks refusals handled too. */
export function approvedUpdate(ledger: Ledger): string | undefined {
  for (const q of ledger.listQuestions()) {
    if (!q.agent_id?.startsWith("orchid-update:") || q.status === "open") continue;
    const tag = q.agent_id.slice("orchid-update:".length);
    if (ledger.getSetting(HANDLED(tag))) continue;
    ledger.setSetting(HANDLED(tag), new Date().toISOString());
    if (isYes(consumeAnswer(ledger, q))) return tag;
  }
  return undefined;
}
