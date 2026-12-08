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
    // What a task serves is one of the facts its admission read: frozen once it is admitted (#286 D2),
    // checked in the write's own transaction (#317).
    ledger.transaction(() => {
        const frozen = admittedLock(ledger, taskId);
        if (frozen)
            throw new Error(`Refused: what ${taskId} serves is fixed, since ${frozen}.`);
        ledger.setSetting(KEY(taskId), JSON.stringify(rec));
        ledger.logEvent("task.serves", { task: taskId, ...rec }, actor);
    });
}
/** The event a follow-up admitted straight to planned work logs (#286 D2). */
export const TASK_ADMITTED = "task.admitted";
/**
 * Why `taskId`'s admission facts (serves.ts FROZEN_AFTER_ADMISSION) are frozen, or undefined when
 * it was never admitted. Every path that changes one of them asks this; only the owner may go on.
 */
export function admittedLock(ledger, taskId) {
    const e = ledger.eventsSince(0, TASK_ADMITTED).find((x) => x.payload.task === taskId);
    return e ? `it was admitted to planned work on proof of a failure (${String(e.payload.evidence ?? "forge CI")})` : undefined;
}
const EVIDENCE_CLAIM = (identity) => `admission.evidence:${identity}`;
/**
 * Let the evidence `identities` (evidence.ts evidenceIdentity: a stream's red commit) admit
 * `taskId`, unless one already admitted another task: one piece of evidence admits at most one
 * follow-up (#286 D2: admission must not scale past its evidence). The claim is keyed to the
 * evidence, not to a run, so every run recording the same red commit is the same claim (#317).
 * Checked and claimed in one write transaction; inside fileTask's, it rolls back with the rest.
 * Returns why not, or undefined when the evidence is now the task's.
 */
export function claimEvidence(ledger, identities, taskId) {
    return ledger.transaction(() => {
        for (const id of identities) {
            const by = ledger.getSetting(EVIDENCE_CLAIM(id));
            if (by && by !== taskId) {
                const [stream, sha] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
                return `the failure on ${sha.slice(0, 10)} in stream ${stream} already admitted ${by}`;
            }
        }
        for (const id of identities)
            ledger.setSetting(EVIDENCE_CLAIM(id), taskId);
        return undefined;
    });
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
        ...(input.lane ? { lane: input.lane } : {}),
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
    for (const t of ledger.listTasks()) {
        if (foundBy(ledger, t.id) !== "orchid")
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
