import { sessionOpen } from "../authority/session-record.js";
import { AGENT_STATUS_HOLDS_SESSION, TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { isBoundReviewer } from "./blind-review.js";
import { awaitingMerge } from "./next.js";
import { isCheckerFor } from "./verify.js";
/** Where noteBuilt (local-land.ts) keeps the commit a stream, and each task of it, was last called done at. */
export const builtKey = (stream) => `stream.built:${stream}`;
export const taskBuiltKey = (task) => `task.built:${task}`;
const unreadKey = (stream) => `task.unread:${stream}`;
/** An agent of a running Orchid called `task` done: the orchestrator has yet to read that and start a review or not. */
export function noteUnread(ledger, stream, task) {
    ledger.setSetting(unreadKey(stream), task);
}
/**
 * The orchestrator ended a turn with nothing more waiting for it: it has read every result, but that of
 * a worker whose session is still open (it calls its task done, and itself, before its last message).
 */
export function clearUnread(ledger) {
    for (const { key, value } of ledger.settingsWithPrefix(unreadKey(""))) {
        const working = ledger.streamAgents(key.slice(unreadKey("").length)).some((a) => a.kind === "implementer" && a.task_id === value && !!a.session_id && sessionOpen(ledger, a.session_id));
        if (!working)
            ledger.setSetting(key, undefined);
    }
}
export function reviewHold(ledger, stream) {
    const tasks = ledger.streamTasks(stream).filter((t) => t.status === "done");
    const reviews = new Map(tasks.map((t) => [t.id, ledger.listEvents({ kind: "task.reviewed", task: t.id, limit: 100_000 })]));
    const at = (t) => ledger.getSetting(taskBuiltKey(t.id)) ?? ledger.getSetting(builtKey(stream));
    const on = (t) => (at(t) ? ` at commit ${at(t).slice(0, 10)}` : "");
    const reviewers = ledger.streamAgents(stream).filter((a) => a.kind === "reviewer" && (!a.task_id || reviews.has(a.task_id)) && !isCheckerFor(ledger, a.id, a.task_id) && !isBoundReviewer(ledger, a.id));
    const by = (a) => tasks.flatMap((t) => reviews.get(t.id).filter((r) => r.actor === a.id).map((r) => ({ t, r })));
    for (const a of reviewers) {
        // Its verdict on this commit settles it: its session closes a moment later.
        if (TERMINAL_AGENT_STATUSES.includes(a.status) || by(a).some(({ t, r }) => coversBuilt(ledger, stream, t, r)))
            continue;
        const t = tasks.find((x) => x.id === a.task_id) ?? tasks.at(-1);
        if (!t)
            continue;
        const busy = AGENT_STATUS_HOLDS_SESSION[a.status];
        // Not running (never started, stalled): another's later verdict, or the task's own later run, takes its place.
        const last = reviews.get(t.id).at(-1);
        if (!busy && ((last && last.ts > a.started_at) || a.started_at < ledger.taskRunningSince(t)))
            continue;
        return { task: t.id, busy, why: busy ? `${a.id} is reviewing ${t.id}${on(t)}` : `${a.id} (${a.status}) has yet to review ${t.id}${on(t)}` };
    }
    for (const t of tasks) {
        const last = reviews.get(t.id).at(-1);
        const seen = last?.payload.commit ? `commit ${String(last.payload.commit).slice(0, 10)}` : "an unknown commit";
        if (last && last.payload.verdict !== "clean")
            return { task: t.id, busy: false, why: `the last review of ${t.id} (${seen}) asked for changes, and none has passed it since` };
        if (last && !coversBuilt(ledger, stream, t, last))
            return { task: t.id, busy: false, why: `${t.id} was last reviewed at ${seen}, not${on(t).replace(" commit", "")}` };
        // One that ran for this work and said nothing: a diagnoser of an earlier attempt, or one never started, does not count.
        const silent = reviewers.find((a) => (a.task_id ?? t.id) === t.id && !!a.session_id && TERMINAL_AGENT_STATUSES.includes(a.status) && !by(a).length && (!last || a.started_at > last.ts) && a.started_at >= ledger.taskRunningSince(t));
        if (silent)
            return { task: t.id, busy: false, why: `${silent.id} ended without a verdict on ${t.id}` };
        if (!last && ledger.getSetting(unreadKey(stream)) === t.id)
            return { task: t.id, busy: true, why: `the orchestrator has not read the result of ${t.id} yet, and may start a review of it` };
    }
    return undefined;
}
/**
 * Whether review `r` of `t` speaks for the commit that would land: it was of the commit `t` was called
 * done at, or of the stream's built one, or of one between them, made while a later task was under way.
 */
function coversBuilt(ledger, stream, t, r) {
    const own = ledger.getSetting(taskBuiltKey(t.id));
    // Finished before Orchid kept each task's commit: its verdict stands, as it did then.
    if (!own || r.payload.commit === own || r.payload.commit === ledger.getSetting(builtKey(stream)))
        return true;
    const since = new Set(ledger.eventsSince(r.id, "task.updated").filter((e) => e.payload.to?.status === "done").map((e) => String(e.payload.id)));
    return !since.has(t.id) && ledger.streamTasks(stream).some((x) => since.has(x.id));
}
/** Every finished stream whose merge waits for a review of its tasks. */
export function reviewHolds(ledger) {
    return ledger.listStreams().flatMap((s) => {
        const hold = awaitingMerge(ledger, s) ? reviewHold(ledger, s.id) : undefined;
        return hold ? [{ stream: s.id, hold }] : [];
    });
}
