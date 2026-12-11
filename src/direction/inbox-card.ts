import type { Ledger, Task } from "../ledger/ledger.js";
import { findingEvidence, type FindingRelevance } from "../streams/blind-review.js";
import { foundBy } from "./record.js";

/**
 * What an inbox item's card says beyond its title (#623), the same in Discord and the terminal:
 * how it relates to the owner's request and its practical impact (a review finding's own words),
 * and the orchestrator's recommendation with one reason. A card without a recommendation says so;
 * nothing is made up for it.
 */

export const RECOMMENDATIONS = ["promote", "note", "drop"] as const;
export type Recommendation = (typeof RECOMMENDATIONS)[number];

/** The event the orchestrator's recommendation is logged as; Discord re-draws the card on it. */
export const TASK_RECOMMENDED = "task.recommended";

const KEY = (task: string) => `task.recommend:${task}`;

/** The orchestrator's recommendation on an inbox item, with the same recommend and why a question has. */
export function recommendInbox(ledger: Ledger, taskId: string, recommend: string, why: string, by: string): void {
  const t = ledger.getTask(taskId);
  if (!t) throw new Error(`No task with id ${taskId}`);
  if (t.status !== "inbox") throw new Error(`${taskId} is not in the inbox; a recommendation is for the owner's Promote or Drop.`);
  if (!(RECOMMENDATIONS as readonly string[]).includes(recommend)) throw new Error(`--recommend is ${RECOMMENDATIONS.join(", ")}.`);
  if (!why.trim()) throw new Error("--why gives the one reason for the recommendation.");
  ledger.setSetting(KEY(taskId), JSON.stringify({ recommend, why: why.trim().replace(/\s+/g, " "), by }));
  ledger.logEvent(TASK_RECOMMENDED, { task: taskId, recommend, why: why.trim() }, by);
}

export function inboxRecommendation(ledger: Ledger, taskId: string): { recommend: Recommendation; why: string } | undefined {
  try {
    return (JSON.parse(ledger.getSetting(KEY(taskId)) ?? "null") as { recommend: Recommendation; why: string } | null) ?? undefined;
  } catch {
    return undefined;
  }
}

const RELEVANCE: Record<FindingRelevance, string> = {
  request: "your request is not met",
  plan: "breaks the accepted plan",
  security: "a security defect",
  improvement: "an improvement you did not ask for",
  outside: "outside your request",
};

const ACTION: Record<Recommendation, string> = { promote: "Promote", note: "Keep as a note (leave it here)", drop: "Drop" };

/** The card's lines: relevance and impact when known, then the recommendation or that there is none yet. */
export function inboxLines(ledger: Ledger, task: Task): string[] {
  const e = findingEvidence(ledger, task.id);
  const rec = inboxRecommendation(ledger, task.id);
  const lines = [
    ...(e?.relevance ? [`Relevance: ${RELEVANCE[e.relevance]}.`] : []),
    ...(e?.impact ? [`Impact: ${e.impact}`] : []),
    // Findings joined to this one by their root cause: the owner sees each.
    ...(e?.also ?? []).map((x) => `Same cause: ${x.title}`),
  ];
  // The owner's own items need no advice; Orchid's always say whether there is any.
  if (rec) lines.push(`Orchestrator recommends: ${ACTION[rec.recommend]}. ${rec.why}`);
  else if (foundBy(ledger, task.id) === "orchid" || e) lines.push("No recommendation from the orchestrator yet.");
  return lines;
}
