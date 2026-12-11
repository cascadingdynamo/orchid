import { isPromoted, servesOf } from "../direction/record.js";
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
 * The unfinished tasks that serve the owner's request or an accepted goal directly (#624): their
 * `serves` names a goal or an owner request (an issue they came from counts as one), and they are
 * not a follow-up (a review finding or anything else filed under a parent) or an improvement the
 * owner promoted from the inbox. A task one of them depends on inherits it, like priority.
 */
export function objectiveTasks(ledger, tasks) {
    const open = new Map(tasks.filter((t) => t.status !== "done" && t.status !== "dropped").map((t) => [t.id, t]));
    const direct = (t) => {
        if (t.parent)
            return false;
        const rec = servesOf(ledger, t.id);
        if (!rec)
            return !!t.issue;
        return rec.kind === "goal" || (rec.kind === "request" && !isPromoted(rec));
    };
    const todo = [...open.values()].filter(direct);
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
 * inheritance): critical first, then interrupted work, then effective priority, then work serving
 * the owner's request or an accepted goal before incidental improvements (#624), then the order
 * tasks were added. Only a sort: work that cannot start (blocked, waiting on dependencies) is not
 * in the list it sorts, so what can start never waits behind it.
 */
export function taskOrder(tasks, ledger) {
    const eff = effectivePriorities(tasks);
    const objective = objectiveTasks(ledger, tasks);
    const rank = (t) => [
        t.severity === "critical" ? 0 : 1,
        t.status === "paused" ? 0 : 1, // interrupted work next (usage limit, stalls)
        -(eff.get(t.id) ?? t.priority),
        objective.has(t.id) ? 0 : 1,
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
