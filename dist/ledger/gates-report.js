import { gateMode, WARN_BY_DEFAULT } from "../config.js";
import { ALL, streamMode } from "./modes.js";
/**
 * Per-gate promotion (research round 2): each gate starts in warn mode, and the report says
 * which ones have been quiet long enough to move to block, and which still fire and why.
 */
export const KNOWN_GATES = [
    "promote",
    "docs",
    "plan",
    "approval",
    "order",
    "deps",
    "evidence",
    "regression",
    "unwrapped_run",
    "editor",
    "slots",
    "reuse",
    "patterns",
    "duplicates",
    "boundaries",
    "pr_links",
    "review",
    "ratchet",
    "redo_better",
];
/** The gate an event belongs to. Older events carry no `gate` field; infer it from their shape. */
export function eventGate(e) {
    const p = e.payload;
    if (typeof p.gate === "string" && p.gate)
        return p.gate;
    if (p.rule === "unwrapped_run")
        return "unwrapped_run";
    if (p.rule === "search_before_create")
        return "reuse";
    if (p.lane !== undefined && p.stream !== undefined)
        return "slots";
    if (p.tool !== undefined && p.stream !== undefined)
        return "editor";
    if (p.to === "done")
        return "evidence";
    if (p.to === "ready")
        return "plan";
    return "other";
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What a gate event was about, with task ids, shas and numbers masked so alike reasons group (round 4: BUG-1 and QE did not). */
function what(e, taskIds) {
    const p = e.payload;
    if (typeof p.rule === "string" && p.rule !== p.gate)
        return p.rule;
    if (typeof p.reason !== "string")
        return "";
    let r = p.reason;
    if (taskIds)
        r = r.replace(taskIds, "<task>");
    return r
        .replace(/\b[A-Z][A-Z0-9]*-?\d+\b/g, "<task>")
        .replace(/[0-9a-f]{10,}/g, "<sha>")
        .replace(/#\d+/g, "#<n>")
        .slice(0, 80);
}
export function gatesReport(ledger, config, days, now = Date.now()) {
    const since = now - days * 86_400_000;
    const recent = (kind) => ledger.listEvents({ kind, limit: 100_000 }).filter((e) => Date.parse(e.ts) >= since);
    const would = recent("gate.would_block");
    const blocked = recent("gate.blocked");
    const forced = recent("gate.forced");
    const gates = new Set([...KNOWN_GATES, ...Object.keys(config.gates ?? {})]);
    for (const e of [...would, ...blocked, ...forced])
        gates.add(eventGate(e));
    const ids = ledger.listTasks().map((t) => t.id).sort((a, b) => b.length - a.length);
    const taskIds = ids.length ? new RegExp(`(?<![\\w-])(${ids.map(escape).join("|")})(?![\\w-])`, "g") : undefined;
    const rows = [];
    for (const gate of gates) {
        const mine = (list) => list.filter((e) => eventGate(e) === gate);
        const w = mine(would);
        const b = mine(blocked);
        const f = mine(forced);
        const counts = new Map();
        for (const e of [...w, ...b]) {
            const k = what(e, taskIds);
            if (k)
                counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        const top = [...counts].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k, n]) => ({ what: k, count: n }));
        const all = [...w, ...b, ...f].map((e) => e.ts).sort();
        const mode = gateMode(config, gate);
        const advice = mode === "off"
            ? "off"
            : mode === "block"
                ? f.length > b.length && f.length > 2
                    ? `forced past ${f.length} times: check the rule still fits`
                    : "in block mode"
                : w.length === 0
                    ? WARN_BY_DEFAULT.has(gate) && !config.gates?.[gate]
                        ? `quiet for ${days} days; it warns by default, a mechanism that informs, so it is not suggested for block (#140)`
                        : `ready for block: nothing would have been refused in ${days} days (set "gates": { "${gate}": "block" })`
                    : `keep warning: block mode would have refused ${w.length} time${w.length === 1 ? "" : "s"}`;
        rows.push({ gate, mode, wouldBlock: w.length, blocked: b.length, forced: f.length, top, last: all.at(-1), advice });
    }
    return rows.sort((a, c) => c.wouldBlock + c.blocked - (a.wouldBlock + a.blocked) || a.gate.localeCompare(c.gate));
}
/**
 * Per stream: a stream still in warn whose tasks finished without a single would-have-blocked
 * event in the window is ready for block (`orchid gates set all block --stream <id>`).
 */
export function streamPromotions(ledger, config, days, now = Date.now()) {
    const since = now - days * 86_400_000;
    const tasks = new Map(ledger.listTasks().map((t) => [t.id, t]));
    const would = ledger.listEvents({ kind: "gate.would_block", limit: 100_000 }).filter((e) => Date.parse(e.ts) >= since);
    const done = ledger.listEvents({ kind: "task.updated", limit: 100_000 }).filter((e) => Date.parse(e.ts) >= since && e.payload.to?.status === "done");
    return ledger
        .listStreams()
        .filter((s) => s.status !== "dropped" && s.status !== "merged")
        .map((s) => {
        const mode = streamMode(ledger, config, ALL, s.id);
        const mine = (taskId) => tasks.get(String(taskId))?.stream_id === s.id;
        const w = would.filter((e) => mine(e.payload.task)).length;
        const d = new Set(done.filter((e) => mine(e.payload.id ?? e.payload.task)).map((e) => String(e.payload.id ?? e.payload.task))).size;
        const advice = mode !== "warn"
            ? `in ${mode} mode`
            : w === 0 && d > 0
                ? `ready for block: ${d} task(s) done, nothing would have been refused (orchid gates set all block --stream ${s.id})`
                : w === 0
                    ? "no finished tasks yet to judge by"
                    : `keep warning: block mode would have refused ${w} time${w === 1 ? "" : "s"}`;
        return { stream: s.id, mode, wouldBlock: w, tasksDone: d, advice };
    });
}
export function formatGatesReport(rows, days, streams = []) {
    const lines = [`Gates, last ${days} days:`];
    for (const r of rows) {
        lines.push(`- ${r.gate} (${r.mode}): ${r.advice}.${r.blocked ? ` Refused ${r.blocked}.` : ""}${r.forced ? ` Forced ${r.forced}.` : ""}`);
        for (const t of r.top)
            lines.push(`    ${t.count}× ${t.what}`);
    }
    if (streams.length) {
        lines.push("", "Streams (warn, block; strict is set per task, and high risk is always strict):");
        for (const s of streams)
            lines.push(`- ${s.stream} (${s.mode}): ${s.advice}.`);
    }
    return lines.join("\n");
}
