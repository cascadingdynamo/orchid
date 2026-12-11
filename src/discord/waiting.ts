import type { Ledger, Question } from "../ledger/ledger.js";
import { actionLabel } from "../ledger/owner-actions.js";
import { questionTaskId } from "../ledger/questions.js";
import { awaitingMerge } from "../streams/next.js";
import type { Links } from "./links.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * "Waiting on you": one pinned message in #inbox, edited in place, listing only what blocks on
 * the owner right now (first real run: "it was hard to know when it was stuck on something that
 * needed me, and what exactly it was"). Each item is the exact action, what it unblocks, and a
 * jump link to where to do it.
 */

export interface WaitingItem {
  /** "q:7" or "merge:web", stable across edits. */
  key: string;
  /** What to do, starting with the verb. */
  action: string;
  /** Where to do it, linked. */
  where: string;
  unblocks?: string;
  /** Reminded once: it has waited past questionReminderMinutes. */
  overdue: boolean;
  since: string;
}

export const SETTING_REMINDED = (id: number) => `remind:${id}`;
export const SETTING_MERGE_POST = (stream: string) => `merge-wait:${stream}`;

function verb(q: Question): string {
  switch (q.kind) {
    case "action":
      return `Press **${actionLabel(q.action ?? [])}**`;
    case "confirm":
      return "Approve or reject";
    case "choose":
      return "Pick one";
    case "text":
      return "Type an answer";
    case "poll":
      return "Vote";
  }
}

function short(text: string, n = 90): string {
  const line = text.split(LINE_BREAK)[0]!.trim();
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
}

export function waitingItems(ledger: Ledger, links: Links, inboxId: string, orchestratorId: string): WaitingItem[] {
  const items: WaitingItem[] = [];
  for (const q of ledger.listQuestions("open")) {
    const taskId = questionTaskId(q, (a) => ledger.getAgent(a)?.task_id);
    const task = taskId ? ledger.getTask(taskId) : undefined;
    items.push({
      key: `q:${q.id}`,
      action: `${verb(q)}: ${short(q.text)}`,
      where: links.message(`#${q.id}`, inboxId, q.discord_message_id),
      unblocks: q.unblocks ?? (task ? `**${task.title}** (${task.id})` : undefined),
      overdue: !!ledger.getSetting(SETTING_REMINDED(q.id)),
      since: q.created_at,
    });
  }
  for (const s of ledger.listStreams()) {
    const post = ledger.getSetting(SETTING_MERGE_POST(s.id));
    if (!post || !awaitingMerge(ledger, s)) continue;
    items.push({
      key: `merge:${s.id}`,
      action: `React ✅ to merge **${s.display_name}**`,
      where: links.message("post", orchestratorId, post),
      unblocks: "its slot, and streams that wait for it",
      overdue: false,
      since: s.updated_at,
    });
  }
  return items;
}

/** `blocked`: tasks blocked with nothing asked of the owner yet, as lines; the orchestrator clears each or asks. */
export function waitingText(items: WaitingItem[], label: string, blocked: string[] = []): string {
  const head = `**Waiting on you**${label} · ${items.length}`;
  if (!items.length && blocked.length) return [head, ...blocked, "The orchestrator clears it, or asks you here."].join("\n");
  if (!items.length) return `${head}\nNothing needs you right now. Orchid keeps working.`;
  const lines = items.map((i) => {
    const when = `<t:${Math.floor(Date.parse(i.since) / 1000)}:R>`;
    return `${i.overdue ? "⏰ " : ""}${i.action} (${i.where}, ${when})${i.unblocks ? `\n   Unblocks ${i.unblocks}.` : ""}`;
  });
  return [head, ...lines.map((l, n) => `${n + 1}. ${l}`)].join("\n");
}
