import { foundBy, isPromoted, servesOf } from "../direction/record.js";
import { isGeneratedId } from "./task-ids.js";
import { issueAuthor } from "../streams/verify.js";
/**
 * Priority inheritance: a task that other unfinished tasks depend on ranks at least as
 * high as the highest of them.
 */
export function effectivePriorities(tasks) {
    const open = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
    const eff = new Map(open.map((t) => [t.id, t.priority]));
    for (let changed = true, rounds = 0; changed && rounds < open.length + 1; rounds++) {
        changed = false;
        for (const t of open) {
            for (const dep of t.depends_on) {
                if (eff.has(dep) && eff.get(dep) < eff.get(t.id)) {
                    eff.set(dep, eff.get(t.id));
                    changed = true;
                }
            }
        }
    }
    return eff;
}
/**
 * The unfinished tasks that serve the owner's request or an accepted goal directly (#624):
 * - the owner filed it, in Orchid or as their own forge issue (issueAuthor: one Orchid filed is not); or
 * - its `serves` names a goal or an owner request (an issue it came from counts as one), it has no
 *   parent (a review finding or other follow-up) and never went through the inbox (promoted), whatever
 *   its `serves` says;
 * - a finish or merge-main task Orchid made for a stream holding such work: finishing authorized
 *   work is part of it (#428).
 * A task one of them depends on inherits it, like priority.
 */
export function objectiveTasks(ledger, tasks) {
    const open = new Map(tasks.filter((t) => t.status !== "done" && t.status !== "dropped").map((t) => [t.id, t]));
    // Read once per call, not per task.
    const promoted = new Set(ledger.db.prepare("SELECT json_extract(payload, '$.task') AS task FROM events WHERE kind = 'task.promoted' AND json_valid(payload)").all().map((r) => r.task));
    const direct = (t) => {
        // The owner filed it, here or as their own forge issue (one Orchid filed is not theirs).
        if (foundBy(ledger, t.id) === "owner" || (t.issue && issueAuthor(ledger, t.issue) === "owner"))
            return true;
        if (t.parent || t.status === "inbox")
            return false;
        const rec = servesOf(ledger, t.id);
        if (rec ? isPromoted(rec) || rec.kind === "bug" : !t.issue)
            return false;
        return !promoted.has(t.id);
    };
    const streams = new Map();
    const objectiveStream = (s) => {
        if (!streams.has(s))
            streams.set(s, ledger.streamTasks(s).some((t) => t.status !== "dropped" && direct(t)));
        return streams.get(s);
    };
    // Streams read once: isGeneratedId lists them per call, and they grow with history (#247).
    const allStreams = ledger.listStreams();
    const ids = { listStreams: () => allStreams };
    const finishing = (t) => !!t.stream_id && isGeneratedId(ids, t.id) && !/^(PRE|REV)-/.test(t.id) && objectiveStream(t.stream_id);
    const todo = [...open.values()].filter((t) => direct(t) || finishing(t));
    const out = new Set(todo.map((t) => t.id));
    for (let t = todo.pop(); t; t = todo.pop()) {
        for (const dep of t.depends_on) {
            const d = open.get(dep);
            if (d && !out.has(dep))
                out.add(dep), todo.push(d);
        }
    }
    return out;
}
/**
 * The order `orchid next` ranks work in, over `tasks` (which must hold every unfinished task, for
 * inheritance): critical first, then interrupted work, then work serving the owner's request or an
 * accepted goal before incidental improvements (#624), then effective priority, then the order
 * tasks were added. Priority orders within each group: agents set it, so it never overrides the
 * owner's precedence. Only a sort: work that cannot start (blocked, waiting on dependencies) is not
 * in the list it sorts, so what can start never waits behind it.
 */
export function taskOrder(tasks, ledger) {
    const eff = effectivePriorities(tasks);
    const objective = objectiveTasks(ledger, tasks);
    const rank = (t) => [
        t.severity === "critical" ? 0 : 1,
        t.status === "paused" ? 0 : 1, // interrupted work next (usage limit, stalls)
        objective.has(t.id) ? 0 : 1,
        -(eff.get(t.id) ?? t.priority),
        t.seq,
    ];
    return (a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        for (let i = 0; i < ra.length; i++)
            if (ra[i] !== rb[i])
                return ra[i] - rb[i];
        return 0;
    };
}
