import { redactSecrets } from "./redact.js";
import { createHash } from "node:crypto";
import { LINE_BREAK } from "../text/lines.js";
const KEY = (id) => `warning:${id}`;
const INDEX = "warnings.index";
const spotHash = (w) => createHash("sha1").update(w.spot ?? w.message).digest("hex");
export function warningId(w) {
    return "W" + createHash("sha1").update([w.task ?? "-", w.rule, w.file ?? "-", spotHash(w)].join("\0")).digest("hex").slice(0, 6);
}
/**
 * Where a reason given on one task also covers the stream's later tasks (#636): keyed by the
 * stream, rule, file and spot (the text the finding is about, not its line number, which shifts
 * when lines above change). Only a finding at a file and line has one (the issue's scope). The rest
 * are about that task's own move, run or read, or a check that could not run, so each task is told
 * again: a move gate's "uncommitted changes" and a bare test run (no file), a whole-file doc read
 * (no line), a check that can't read the branch ("(branch)", line 0). A task outside any stream
 * has none either, so its reasons stay its own.
 */
function acceptedKey(ledger, w) {
    const stream = w.file && w.line && w.task ? ledger.getTask(w.task)?.stream_id : undefined;
    return stream ? `warning.accepted:${stream}:${createHash("sha1").update([w.rule, w.file ?? "-", spotHash(w)].join("\0")).digest("hex")}` : undefined;
}
export function getWarning(ledger, id) {
    const raw = ledger.getSetting(KEY(id));
    return raw ? JSON.parse(raw) : undefined;
}
function index(ledger) {
    return JSON.parse(ledger.getSetting(INDEX) ?? "[]");
}
/** Warnings, without resolved ones unless `resolved` is set. */
export function listWarnings(ledger, task, options = {}) {
    return index(ledger)
        .map((id) => getWarning(ledger, id))
        .filter((w) => !!w && (task === undefined || w.task === task) && (options.resolved || !w.resolvedAt));
}
const where = (w) => (w.file ? `${w.file}${w.line ? `:${w.line}` : ""}: ` : "");
export function formatWarning(w, hookCommand = "orchid") {
    return `Orchid warning ${w.id} [${w.rule}] ${where(w)}${w.message} Usual fix: ${w.fix} To go ahead anyway, give a one-line reason: ${hookCommand} warn ack ${w.id} "<reason>".`;
}
/**
 * Record a warning and say what to show. `show` is the full warning the first time; after a
 * reason was given it is a one-line note with that reason, shown once per agent; otherwise nothing.
 * When a reason accepted on another task of the stream covers it, nothing is stored (see `covered`).
 */
export function raiseWarning(ledger, w, options = {}) {
    const id = warningId(w);
    const known = getWarning(ledger, id);
    // A reason accepted earlier in this stream for the same rule, file and text: not a new event,
    // so nothing is stored under `id`; `covered` is the warning whose reason covers it. Only while
    // that reason stands: a resolved finding (the line went away) or one raised again without its
    // reason covers nothing.
    const accepted = known ? undefined : acceptedKey(ledger, w);
    const source = accepted ? ledger.getSetting(accepted) : undefined;
    const covered = source ? getWarning(ledger, source) : undefined;
    if (covered?.reason && !covered.resolvedAt)
        return { id, covered };
    // A resolved finding that is back is a new warning: its old reason was about code that changed since.
    if (!known || known.resolvedAt) {
        const stored = { ...w, id, at: new Date().toISOString() };
        // The agent needs its exact rerun line. The warning id already identifies the command.
        const saved = w.rule === "unwrapped_run" ? { ...stored, spot: undefined, fix: redactSecrets(stored.fix) } : stored;
        ledger.setSetting(KEY(id), JSON.stringify(saved));
        if (!known)
            ledger.setSetting(INDEX, JSON.stringify([...index(ledger), id]));
        ledger.logEvent("warning.raised", { id, rule: w.rule, task: w.task ?? null, file: w.file ?? null, line: w.line ?? null }, options.agent ?? "hook");
        if (options.agent)
            ledger.setSetting(`warning.seen:${options.agent}:${id}`, "1");
        return { id, show: formatWarning(stored, options.hookCommand) };
    }
    if (!options.agent || ledger.getSetting(`warning.seen:${options.agent}:${id}`))
        return { id };
    ledger.setSetting(`warning.seen:${options.agent}:${id}`, "1");
    if (known.reason)
        return { id, show: `Orchid: ${known.id} [${known.rule}] ${where(known)}was let through earlier on this task: "${known.reason}". Keep to that reason or fix it.` };
    // The caller's own fix: callers with no task share one row, and the advice differs per caller (#636).
    return { id, show: formatWarning({ ...known, fix: w.fix }, options.hookCommand) };
}
/**
 * After a check ran again: resolve the task's warnings in `scope` (from that check) that are not
 * in `current`, the ids it raised this time. Returns the resolved ones.
 */
export function settleWarnings(ledger, task, scope, current, by = "hook") {
    const keep = new Set(current);
    const gone = listWarnings(ledger, task).filter((w) => scope(w) && !keep.has(w.id));
    const at = new Date().toISOString();
    for (const w of gone) {
        ledger.setSetting(KEY(w.id), JSON.stringify({ ...w, resolvedAt: at }));
        ledger.logEvent("warning.resolved", { id: w.id, rule: w.rule, task }, by);
    }
    return gone;
}
/** Open warnings (no reason, not resolved) per rule, and how many went ahead with a reason, for one-line summaries. */
export function warningCounts(ledger, tasks) {
    const open = {};
    let overridden = 0;
    for (const w of listWarnings(ledger)) {
        if (tasks && !tasks.has(w.task ?? ""))
            continue;
        if (w.reason)
            overridden++;
        else
            open[w.rule] = (open[w.rule] ?? 0) + 1;
    }
    return { open, overridden };
}
/** "Warnings: 3 open (modularity 2, comments 1), 5 gone past", or undefined when there are none. */
export function describeWarningCounts(c) {
    const rules = Object.entries(c.open).sort((a, b) => b[1] - a[1]);
    const total = rules.reduce((n, [, k]) => n + k, 0);
    if (!total && !c.overridden)
        return undefined;
    return `Warnings: ${total} open${total ? ` (${rules.map(([r, k]) => `${r} ${k}`).join(", ")})` : ""}${c.overridden ? `, ${c.overridden} gone past with a reason` : ""}.`;
}
/** Warning counts per gate on tasks still being worked on, in one line: boards and status show counts, not each warning. */
export function warningLine(ledger) {
    // In SQL (#247): every status refresh and spawn reads this, and the warnings of finished tasks
    // (most of them, over time) are never parsed. Same counts as warningCounts over the live tasks.
    const rows = ledger.db
        .prepare(`SELECT w.value AS value FROM kv w JOIN tasks t ON t.id = json_extract(w.value, '$.task')
       WHERE w.key >= 'warning:' AND w.key < 'warning;' AND json_valid(w.value)
         AND t.status NOT IN ('done', 'dropped') AND json_extract(w.value, '$.resolvedAt') IS NULL`)
        .all();
    const open = {};
    let overridden = 0;
    for (const w of rows.map((r) => JSON.parse(r.value))) {
        if (w.reason)
            overridden++;
        else
            open[w.rule] = (open[w.rule] ?? 0) + 1;
    }
    return describeWarningCounts({ open, overridden });
}
export function acknowledge(ledger, id, reason, by) {
    const w = getWarning(ledger, id);
    if (!w)
        throw new Error(`No warning ${id}. \`orchid warn list\` shows them.`);
    const line = reason.trim().split(LINE_BREAK)[0];
    if (line.length < 8)
        throw new Error("Give a real reason, in one line: why is going ahead right here?");
    const done = { ...w, reason: line, by, reasonAt: new Date().toISOString() };
    ledger.setSetting(KEY(id), JSON.stringify(done));
    const accepted = acceptedKey(ledger, w);
    if (accepted)
        ledger.setSetting(accepted, id);
    ledger.logEvent("warning.overridden", { id, rule: w.rule, task: w.task ?? null, reason: line }, by);
    return done;
}
/** Warnings on a task that nobody gave a reason for: the done move lists them. */
export function openWarnings(ledger, task) {
    return listWarnings(ledger, task).filter((w) => !w.reason);
}
/** Rules by how often they were overridden, for the owner. */
export function overrideReport(ledger) {
    const by = new Map();
    for (const w of listWarnings(ledger, undefined, { resolved: true })) {
        const r = by.get(w.rule) ?? { rule: w.rule, raised: 0, overridden: 0, reasons: [] };
        r.raised++;
        if (w.reason) {
            r.overridden++;
            if (r.reasons.length < 3)
                r.reasons.push(w.reason);
        }
        by.set(w.rule, r);
    }
    return [...by.values()].sort((a, b) => b.overridden - a.overridden || b.raised - a.raised);
}
/** The usual fix for each gate, for warnings raised from a gate result. */
export const GATE_FIX = {
    plan: "write the plan file with Scope, Done when (at least one testable bullet), Risk, Test plan and Files.",
    spec: "add the spec sections to the plan (orchid spec template).",
    acceptance: "put each AC id in the name or a comment of the test that checks it.",
    repro: "register an orchid:verifier worker with orchid agent register --role worker --kind reviewer --reproduce <task> (its own worktree on the default branch), have it reproduce the issue there and record it with orchid task repro.",
    selfcheck: "record a self-check: each Done when line with its test, likely failure modes with tests (or none credible: <why>), changed docs' new or changed promises with tests (orchid task selfcheck <id> --template).",
    evidence: "commit, then run the tests through orchid run on that commit.",
    evidence_command: "run the project's test command (release.checks) through orchid run on that commit.",
    docs: 'update the doc that covers the code, or add a commit trailer "Docs: unaffected — <reason>".',
    redo_better: 'add a "## Redo-better candidates" section to the plan ("None found" is an answer).',
    identity: "record a search note for the new asset, run the look tests, or post before and after screenshots.",
    ratchet: "fix the type or lint errors, plan the regression and get it approved, or ask the owner for an exception.",
    ratchet_vanity: "a worse number needs a one-line reason, not necessarily a fix: give it (orchid ratchet allow ... --reason), or plan the regression.",
    modularity: "reuse the existing code, import the other area through its public entry, or record a decision for the new interface.",
    comments: "say why, not what or when; delete commented-out code; link the TODO to an issue.",
    doc_read: "read only the section you need (offset and limit), or orchid docs find <topic>.",
    unwrapped_run: "run it through orchid run <kind> --task <id> -- <command>.",
    dependency: "use the library only with the owner's approval and never write it by hand to get around that requirement.",
    deps: "finish the tasks it depends on first.",
    order: "move the task through each stage in order.",
};
