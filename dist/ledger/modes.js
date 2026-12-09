import { consumeAnswer, isYes } from "./answers.js";
import { gateMode, WARN_BY_DEFAULT } from "../config.js";
export const RANK = { off: 0, warn: 1, block: 2, strict: 3 };
const tighter = (a, b) => (RANK[b] > RANK[a] ? b : a);
/** "all" names the stream's or task's default, for every gate without its own setting. */
export const ALL = "all";
const streamKey = (id) => `gates.stream:${id}`;
const taskKey = (id) => `gates.task:${id}`;
export const loosenTag = (stream, gate, mode) => `gates:${stream}:${gate}:${mode}`;
function read(ledger, key, empty) {
    const raw = ledger.getSetting(key);
    if (!raw)
        return empty;
    try {
        return { ...empty, ...JSON.parse(raw) };
    }
    catch {
        return empty;
    }
}
function setLevel(m, gate, mode) {
    if (gate === ALL)
        m.default = mode;
    else
        m.gates[gate] = mode;
}
/** A stream's modes, with any loosening the owner has since approved applied (and refusals dropped). */
export function streamModes(ledger, streamId) {
    const m = read(ledger, streamKey(streamId), { gates: {}, pending: [] });
    if (!m.pending.length)
        return m;
    let changed = false;
    for (const p of [...m.pending]) {
        const q = consumeAnswer(ledger, p.question);
        if (!q || q.status === "open")
            continue;
        m.pending = m.pending.filter((x) => x !== p);
        changed = true;
        if (isYes(q)) {
            const from = p.gate === ALL ? m.default : m.gates[p.gate];
            setLevel(m, p.gate, p.mode);
            ledger.logEvent("gates.changed", { stream: streamId, gate: p.gate, from: from ?? null, to: p.mode, by: p.by, approved: `question #${p.question}` }, "owner");
        }
        else {
            ledger.logEvent("gates.refused", { stream: streamId, gate: p.gate, to: p.mode, by: p.by, question: p.question }, "owner");
        }
    }
    if (changed)
        ledger.setSetting(streamKey(streamId), JSON.stringify(m));
    return m;
}
export function taskModes(ledger, taskId) {
    return read(ledger, taskKey(taskId), { gates: {} });
}
/** The mode a stream applies to `gate` (or its default, for "all"), before any task tightens it. */
export function streamMode(ledger, config, gate, streamId) {
    const base = gateMode(config, gate === ALL ? undefined : gate);
    if (base === "off" || !streamId)
        return base;
    const m = streamModes(ledger, streamId);
    return (gate !== ALL && m.gates[gate]) || m.default || base;
}
/** The mode for `gate` on this task: project, then stream, then the task's risk tier and its own setting. */
export function effectiveMode(ledger, config, gate, task, streamId) {
    const g = gate ?? ALL;
    const mode = layered(ledger, config, g, task, streamId);
    // Vanity metrics (file length, coverage, ...) only warn unless the project opts in (Marc, 2026-12-04).
    if (g === "ratchet_vanity" && !config.health?.blockVanity && RANK[mode] > RANK.warn)
        return "warn";
    return mode;
}
function layered(ledger, config, g, task, streamId) {
    let mode = streamMode(ledger, config, g, streamId ?? task?.stream_id);
    if (mode === "off" || !task)
        return mode;
    // Risk tiers tighten the gates that guard behaviour; the advisory ones (warn by default) stay advisory.
    if (g === ALL || !WARN_BY_DEFAULT.has(g)) {
        if (task.risk === "medium")
            mode = tighter(mode, "block");
        if (task.risk === "high")
            mode = tighter(mode, "strict");
    }
    const t = taskModes(ledger, task.id);
    const own = (g !== ALL && t.gates[g]) || t.default;
    if (own)
        mode = tighter(mode, own);
    return mode;
}
/**
 * Set a stream's mode for one gate or "all". Tightening applies at once. Loosening applies at
 * once for the owner (who ran it), and otherwise asks the owner a confirm question.
 */
export function setStreamMode(ledger, config, streamId, gate, mode, who) {
    if (!ledger.getStream(streamId))
        throw new Error(`No stream ${streamId}.`);
    if (!["off", "warn", "block"].includes(mode))
        throw new Error(`A stream's mode is off, warn or block. Strict is for one task: orchid gates set ${gate} strict --task <id>.`);
    const current = streamMode(ledger, config, gate, streamId);
    const m = streamModes(ledger, streamId);
    if (RANK[mode] < RANK[current] && !who.owner) {
        const open = m.pending.find((p) => p.gate === gate && p.mode === mode);
        if (open)
            return { applied: false, question: open.question, message: `Already waiting for the owner (question #${open.question}).` };
        const q = ledger.askQuestion({
            agent_id: loosenTag(streamId, gate, mode),
            kind: "confirm",
            text: `Loosen ${gate === ALL ? "every gate" : `the ${gate} gate`} in stream ${streamId} from ${current} to ${mode}? Asked by ${who.actor}.`,
            recommend: "reject",
            why: "A looser gate lets weaker work through; approve only if the gate is wrong for this stream.",
        });
        m.pending.push({ gate, mode, question: q.id, by: who.actor });
        ledger.setSetting(streamKey(streamId), JSON.stringify(m));
        ledger.logEvent("gates.requested", { stream: streamId, gate, from: current, to: mode, by: who.actor, question: q.id }, who.actor);
        return { applied: false, question: q.id, message: `Loosening needs the owner: asked question #${q.id}. It applies once they say yes.` };
    }
    setLevel(m, gate, mode);
    ledger.setSetting(streamKey(streamId), JSON.stringify(m));
    ledger.logEvent("gates.changed", { stream: streamId, gate, from: current, to: mode, by: who.actor }, who.actor);
    return { applied: true, message: `Stream ${streamId}: ${gate === ALL ? "every gate" : gate} is ${mode} (was ${current}).` };
}
/** Make one task stricter for one gate or "all". A task can never loosen. */
export function setTaskMode(ledger, config, taskId, gate, mode, actor) {
    const task = ledger.getTask(taskId);
    if (!task)
        throw new Error(`No task ${taskId}.`);
    if (mode !== "block" && mode !== "strict")
        throw new Error("A task can only be made stricter (block or strict). To loosen, set the stream's mode; that needs the owner.");
    const current = effectiveMode(ledger, config, gate === ALL ? undefined : gate, task);
    if (RANK[mode] <= RANK[current])
        return { applied: false, message: `${taskId} is already ${current} for ${gate === ALL ? "every gate" : gate}; a task can only tighten.` };
    const t = taskModes(ledger, taskId);
    setLevel(t, gate, mode);
    ledger.setSetting(taskKey(taskId), JSON.stringify(t));
    ledger.logEvent("gates.changed", { task: taskId, stream: task.stream_id, gate, from: current, to: mode, by: actor }, actor);
    return { applied: true, message: `${taskId}: ${gate === ALL ? "every gate" : gate} is ${mode} (was ${current}).` };
}
/** One line for a stream's board row: its default and any per-gate settings. */
export function describeStreamModes(ledger, config, streamId) {
    const m = streamModes(ledger, streamId);
    const parts = [`${m.default ?? config.enforcement}${m.default ? "" : " (project)"}`, ...Object.entries(m.gates).map(([g, v]) => `${g} ${v}`)];
    if (m.pending.length)
        parts.push(`${m.pending.length} loosening(s) waiting on you`);
    return parts.join(", ");
}
