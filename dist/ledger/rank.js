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
 * The order `orchid next` ranks work in, over `tasks` (which must hold every unfinished task, for
 * priority inheritance): interrupted work first, then critical, then effective priority, then the
 * order tasks were added.
 */
export function taskOrder(tasks) {
    const eff = effectivePriorities(tasks);
    const rank = (t) => [
        t.status === "paused" ? 0 : 1, // interrupted work first (usage limit, stalls)
        t.severity === "critical" ? 0 : 1,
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
