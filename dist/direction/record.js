import { laneFor } from "../streams/lane.js";
import { workState } from "../streams/work-state.js";
import { NEXT_RELEASE } from "./goals.js";
const KEY = (task) => `task.serves:${task}`;
const FOUND = (task) => `task.found:${task}`;
export function setFoundBy(ledger, taskId, by) {
    ledger.setSetting(FOUND(taskId), by);
}
export function foundBy(ledger, taskId) {
    return ledger.getSetting(FOUND(taskId));
}
export function recordServes(ledger, taskId, rec, actor) {
    ledger.setSetting(KEY(taskId), JSON.stringify(rec));
    ledger.logEvent("task.serves", { task: taskId, ...rec }, actor);
}
export function servesOf(ledger, taskId) {
    const raw = ledger.getSetting(KEY(taskId));
    return raw ? JSON.parse(raw) : undefined;
}
/**
 * Work Orchid generated itself (a sweep's finding, a recurring bug, a follow-up): into the inbox,
 * in Next release, recorded as Orchid's, and never started until the owner promotes it.
 */
export function addFoundTask(ledger, input, serves) {
    const task = ledger.addTask({
        id: input.id,
        title: input.title,
        status: "inbox",
        milestone: NEXT_RELEASE,
        lane: laneFor({ lane: input.lane, wording: [input.title], serves }),
        ...(input.stream_id ? { stream_id: input.stream_id } : {}),
        ...(input.roadmap_ref ? { roadmap_ref: input.roadmap_ref } : {}),
        ...(input.parent ? { parent: input.parent } : {}),
        ...(input.severity ? { severity: input.severity } : {}),
    });
    setFoundBy(ledger, task.id, "orchid");
    recordServes(ledger, task.id, serves, "orchid");
    return task;
}
/** Record a finding as a note: it shows in the weekly report, never in the inbox or as a poll. */
export function noteFinding(ledger, note) {
    ledger.logEvent("finding.noted", { ...note }, note.by);
}
export function notesSince(ledger, sinceIso) {
    return ledger
        .listEvents({ kind: "finding.noted", limit: 100_000 })
        .filter((e) => e.ts >= sinceIso)
        .map((e) => ({ at: e.ts, by: String(e.payload.by ?? e.actor), text: String(e.payload.text ?? ""), why: String(e.payload.why ?? ""), source: String(e.payload.source ?? "") }));
}
/** How many of the issues and tasks Orchid found itself were worth fixing. */
export function precision(ledger) {
    const p = { fixed: 0, dropped: 0, open: 0 };
    // Only the tasks Orchid found, by their task.found keys: not a pass over every task (#248).
    for (const { key, value } of ledger.settingsWithPrefix(FOUND(""))) {
        if (value !== "orchid")
            continue;
        const t = ledger.getTask(key.slice(FOUND("").length));
        if (!t)
            continue;
        const state = workState(ledger, t);
        if (state === "landed" || state === "verified")
            p.fixed++;
        else if (t.status === "dropped")
            p.dropped++;
        else
            p.open++;
    }
    return p;
}
/** The badge: "🎯 70% (7 fixed, 3 dropped)", or undefined before anything Orchid found was settled. */
export function precisionBadge(p) {
    const settled = p.fixed + p.dropped;
    if (!settled)
        return undefined;
    return `🎯 ${Math.round((p.fixed / settled) * 100)}% (${p.fixed} fixed, ${p.dropped} dropped)`;
}
