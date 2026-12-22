import { decisionSource } from "../authority/applied.js";
import { progressLine } from "../streams/work-state.js";
import { goalKey, listGoals, NEXT_RELEASE } from "./goals.js";
import { getPurpose } from "./purpose.js";
import { precision, precisionBadge } from "./record.js";
/**
 * `orchid roadmap`: the direction in one text view. The purpose, each release goal with how it
 * serves the purpose and its progress, then what waits in Next release for the owner.
 *
 * Progress is built, landed and verified as workState (src/streams/work-state.ts) decides them,
 * the one definition every surface uses, out of the goal's tasks that were not dropped.
 */
const WAITING_SHOWN = 10;
export function roadmapView(ledger) {
    const tasks = ledger.listTasks();
    const purpose = getPurpose(ledger);
    const out = [];
    if (purpose) {
        out.push(`Purpose: ${purpose.sentence} ${decisionSource(purpose)}`);
        if (purpose.test)
            out.push(`  Test: ${purpose.test}`);
    }
    else
        out.push("Purpose: not set. The owner sets it with orchid purpose set \"<one sentence>\".");
    out.push("", "Release goals:");
    const goals = listGoals(ledger);
    if (!goals.length)
        out.push("- None yet. Agent work waits in Next release until the owner sets one.");
    for (const g of goals) {
        const mine = tasks.filter((t) => t.status !== "dropped" && t.milestone && goalKey(t.milestone) === goalKey(g.name));
        out.push(`- ${g.name}${g.text ? `: ${g.text}` : ""} · ${progressLine(ledger, mine)}`);
        if (g.serves_purpose)
            out.push(`  Serves the purpose: ${g.serves_purpose}`);
    }
    const waiting = tasks.filter((t) => t.status === "inbox" && t.milestone === NEXT_RELEASE);
    out.push("", `${NEXT_RELEASE}, waiting for you to promote: ${waiting.length}`);
    for (const t of waiting.slice(0, WAITING_SHOWN))
        out.push(`- ${t.id}: ${t.title}`);
    if (waiting.length > WAITING_SHOWN)
        out.push(`- and ${waiting.length - WAITING_SHOWN} more`);
    const badge = precisionBadge(precision(ledger));
    if (badge)
        out.push("", `Precision of Orchid-found work: ${badge}`);
    return out.join("\n");
}
