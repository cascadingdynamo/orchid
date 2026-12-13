import { actionLabel } from "../ledger/owner-actions.js";
import { SETTING_MERGE_POST, SETTING_REMINDED, waitingOnOwner } from "../owner/waiting.js";
import { LINE_BREAK } from "../text/lines.js";
export { SETTING_MERGE_POST, SETTING_REMINDED };
function verb(q) {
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
function short(text, n = 90) {
    const line = text.split(LINE_BREAK)[0].trim();
    return line.length > n ? `${line.slice(0, n - 1)}…` : line;
}
/**
 * The pin's items: from waitingOnOwner (src/owner/waiting.ts), as the pin has always listed them:
 * questions, and finished streams with a post to react to, in the order they were collected. The
 * pin reads no root, so a merge is listed wherever its post is (adding blocked tasks, proposals or
 * the landsItself rule here would change the pin: the owner's choice, not this module's).
 */
export function waitingItems(ledger, links, inboxId, orchestratorId) {
    return waitingOnOwner({ ledger }).flatMap((e) => {
        const q = e.question;
        if (q && (e.kind === "question" || e.kind === "approval")) {
            return [{
                    key: e.key,
                    action: `${verb(q)}: ${short(e.title)}`,
                    where: links.message(`#${q.id}`, inboxId, q.discord_message_id),
                    unblocks: e.unblocks ?? (e.task ? `**${e.task.title}** (${e.task.id})` : undefined),
                    overdue: e.overdue,
                    since: e.since,
                }];
        }
        if (e.kind === "merge" && e.stream?.post) {
            return [{ key: e.key, action: `React ✅ to merge **${e.stream.name}**`, where: links.message("post", orchestratorId, e.stream.post), unblocks: "its slot, and streams that wait for it", overdue: false, since: e.since }];
        }
        return [];
    });
}
/** `blocked`: tasks blocked with nothing asked of the owner yet, as lines; the orchestrator clears each or asks. */
export function waitingText(items, label, blocked = []) {
    const head = `**Waiting on you**${label} · ${items.length}`;
    if (!items.length && blocked.length)
        return [head, ...blocked, "The orchestrator clears it, or asks you here."].join("\n");
    if (!items.length)
        return `${head}\nNothing needs you right now. Orchid keeps working.`;
    const lines = items.map((i) => {
        const when = `<t:${Math.floor(Date.parse(i.since) / 1000)}:R>`;
        return `${i.overdue ? "⏰ " : ""}${i.action} (${i.where}, ${when})${i.unblocks ? `\n   Unblocks ${i.unblocks}.` : ""}`;
    });
    return [head, ...lines.map((l, n) => `${n + 1}. ${l}`)].join("\n");
}
