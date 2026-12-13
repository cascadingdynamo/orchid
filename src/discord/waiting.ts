import type { Ledger, Question } from "../ledger/ledger.js";
import { actionLabel } from "../ledger/owner-actions.js";
import { SETTING_HELD_POST, SETTING_MERGE_POST, SETTING_REMINDED, type WaitingEntry } from "../owner/waiting.js";
import { LAND_APPROVED_PREFIX } from "../streams/local-land.js";
import { blockedReason } from "../streams/worker-status.js";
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

export { SETTING_HELD_POST, SETTING_MERGE_POST, SETTING_REMINDED };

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

/**
 * The pin's items: every entry of what waits on the owner (ownerWaiting, src/owner/snapshot.ts),
 * the same list whose count the bot's status, the board and /orchid status give (#539), so the pin
 * and its header never disagree with them. A halt is not an item: its alert is the notice, and the
 * owner's state is Blocked. Discord's own marks (a question's post, a merge's post, a reminder) are
 * read here as they are now, since the entries may be up to a sync old.
 */
export function waitingItems(entries: readonly WaitingEntry[], ledger: Ledger, links: Links, inboxId: string, orchestratorId: string, alertsId?: string): WaitingItem[] {
  return entries.flatMap((e): WaitingItem[] => {
    const q = e.question && ledger.getQuestion(e.question.id);
    if (q && (e.kind === "question" || e.kind === "approval")) {
      return [{
        key: e.key,
        action: `${verb(q)}: ${short(e.title)}`,
        where: links.message(`#${q.id}`, inboxId, q.discord_message_id),
        unblocks: e.unblocks ?? (e.task ? `**${e.task.title}** (${e.task.id})` : undefined),
        overdue: !!ledger.getSetting(SETTING_REMINDED(q.id)),
        since: e.since,
      }];
    }
    if (e.kind === "merge" && e.stream) {
      const post = ledger.getSetting(SETTING_MERGE_POST(e.stream.id));
      const unblocks = "its slot, and streams that wait for it";
      if (e.stream.held) {
        const alert = ledger.getSetting(SETTING_HELD_POST(e.stream.id));
        // Its #alerts post (a ✅'d merge held on the owner), else Discord's post saying it can't merge yet.
        return [{ key: e.key, action: `**${e.stream.name}** is not merged yet: ${e.stream.held}`, where: alert ? links.message("its alert", alertsId, alert) : post ? links.message("its post", orchestratorId, post) : ledger.getSetting(`${LAND_APPROVED_PREFIX}${e.stream.id}`) ? "#alerts" : "#orchestrator", unblocks, overdue: false, since: e.since }];
      }
      // Only a post with a ✅ shortcut is one to react to.
      if (post && ledger.getSetting(`react:${post}`)) return [{ key: e.key, action: `React ✅ to merge **${e.stream.name}**`, where: links.message("post", orchestratorId, post), unblocks, overdue: false, since: e.since }];
      return [{ key: e.key, action: `Merge **${e.stream.name}**: waiting for its post`, where: "#orchestrator", unblocks, overdue: false, since: e.since }];
    }
    if (e.kind === "blocked" && e.task) {
      const task = ledger.getTask(e.task.id);
      const worker = (task?.stream_id ? ledger.streamAgents(task.stream_id) : []).filter((a) => a.task_id === e.task!.id && a.role === "worker").at(-1);
      // A stream's task is discussed in the stream's thread; a task's own post moved there is archived.
      const streamThread = task?.stream_id ? ledger.getSetting(`forum:stream:${task.stream_id}`) : undefined;
      const own = ledger.getSetting(`forum:${e.task.id}:moved`) ? undefined : ledger.getSetting(`forum:${e.task.id}`);
      const where = streamThread ? links.thread("its stream's thread", streamThread) : own ? links.thread("its post", own) : "#orchestrator";
      return [{ key: e.key, action: `**${e.task.title}** (${e.task.id}) is blocked${worker ? blockedReason(worker) : ""}. The orchestrator clears it, or asks you here`, where, overdue: false, since: e.since }];
    }
    return [];
  });
}

/** The pin's text: its header counts the items, which are every thing that waits on the owner (waitingItems). */
export function waitingText(items: WaitingItem[], label: string): string {
  const head = `**Waiting on you**${label} · ${items.length}`;
  if (!items.length) return `${head}\nNothing needs you right now. Orchid keeps working.`;
  const lines = items.map((i) => {
    const when = `<t:${Math.floor(Date.parse(i.since) / 1000)}:R>`;
    return `${i.overdue ? "⏰ " : ""}${i.action} (${i.where}, ${when})${i.unblocks ? `\n   Unblocks ${i.unblocks}.` : ""}`;
  });
  return [head, ...lines.map((l, n) => `${n + 1}. ${l}`)].join("\n");
}
