import { repoRelative } from "../git/worktrees.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { activeDecisions, tokens } from "../docs/decisions.js";
import { streamNotesPath } from "../streams/next.js";
import { LINE_BREAK, readText } from "../text/lines.js";
function documents(ledger, config, root, orchidDir) {
    const docs = [];
    const cmd = config.hookCommand;
    for (const d of activeDecisions(root, config.docs)) {
        docs.push({ source: "decision", ref: d.file, when: /^(\d{4}-\d{2}-\d{2})/.exec(d.name)?.[1] ?? "", title: d.title, body: `${d.description ?? ""}\n${d.topic ?? ""}\n${d.body}`, more: `${cmd} docs find "${d.title.slice(0, 40)}"` });
    }
    for (const t of ledger.listTasks()) {
        docs.push({ source: "task", ref: t.id, when: t.updated_at, title: `${t.title} (${t.status})`, body: t.roadmap_ref ?? "", more: `${cmd} task show ${t.id}` });
        const plan = t.plan_path ? path.resolve(root, t.plan_path) : undefined;
        if (plan && existsSync(plan))
            docs.push({ source: "spec", ref: t.id, when: t.updated_at, title: `spec of ${t.id} ${t.title}`, body: readText(plan).slice(0, 20_000), more: t.plan_path });
    }
    for (const q of ledger.listQuestions()) {
        if (q.status !== "answered" || !q.answer)
            continue;
        docs.push({ source: "answer", ref: `#${q.id}`, when: q.answered_at ?? q.created_at, title: q.text, body: `answer: ${q.answer}`, more: `${cmd} recall --show answer:#${q.id}` });
    }
    const tasks = new Map(ledger.listTasks().map((t) => [t.id, t]));
    // Only the two kinds it indexes: reading every event would also read one row per Discord post.
    for (const e of [...ledger.eventsSince(0, "warning.overridden"), ...ledger.eventsSince(0, "run.finished")]) {
        const p = e.payload;
        if (e.kind === "warning.overridden") {
            docs.push({ source: "reason", ref: String(p.id ?? ""), when: e.ts, title: `${p.rule ?? "warning"} gone past${p.task ? ` on ${p.task}` : ""}`, body: `${p.reason ?? ""} ${p.message ?? ""} ${p.file ?? ""}`, more: `${cmd} recall --show reason:${p.id ?? ""}` });
        }
        else if (e.kind === "run.finished") {
            const t = p.task_id ? tasks.get(String(p.task_id)) : undefined;
            docs.push({ source: "run", ref: `run ${p.id}`, when: e.ts, title: `${p.kind} run ${p.exit_code === 0 ? "passed" : `failed (exit ${p.exit_code})`}${t ? ` for ${t.id} ${t.title}` : ""}`, body: `${p.kind} ${t?.title ?? ""}`, more: t ? `${cmd} task show ${t.id}` : `${cmd} recall --show run:run ${p.id}` });
        }
    }
    for (const id of ledger.db.prepare("SELECT id FROM checkpoints ORDER BY id DESC LIMIT 200").all()) {
        const c = ledger.getCheckpoint(id.id);
        if (c)
            docs.push({ source: "checkpoint", ref: `checkpoint ${c.id}`, when: c.ts, title: c.note.split(LINE_BREAK)[0].slice(0, 120), body: `${c.note}\n${c.decisions.join("\n")}\n${c.next_steps.join("\n")}`, more: `${cmd} recall --show "checkpoint:checkpoint ${c.id}"` });
    }
    for (const s of ledger.listStreams()) {
        const notes = streamNotesPath(orchidDir, s.id);
        const text = existsSync(notes) ? readText(notes).slice(-20_000) : "";
        docs.push({ source: "stream", ref: s.id, when: s.updated_at, title: `stream ${s.display_name} (${s.status})`, body: text, more: repoRelative(root, notes) });
    }
    return docs;
}
/** One entry in full (`orchid recall --show source:ref`), up to `max` characters. */
export function recallShow(ledger, config, root, orchidDir, spec, max = 4000) {
    const i = spec.indexOf(":");
    const source = spec.slice(0, i);
    const ref = spec.slice(i + 1);
    const d = documents(ledger, config, root, orchidDir).find((x) => x.source === source && x.ref === ref);
    return d ? `${d.title}${d.when ? ` (${d.when.slice(0, 10)})` : ""}\n${d.body.trim().slice(0, max)}` : undefined;
}
/** The line of `body` that best matches, trimmed to `width`. */
function snippet(body, want, width = 160) {
    let best = "";
    let bestScore = 0;
    for (const line of body.split(LINE_BREAK)) {
        const l = line.trim();
        if (!l)
            continue;
        const words = tokens(l);
        const score = want.filter((w) => words.has(w)).length;
        if (score > bestScore)
            (best = l), (bestScore = score);
    }
    return best.length > width ? `${best.slice(0, width - 1)}…` : best;
}
/** Entries about `topic`, best first. Every word counts; title words count most, then recency. */
export function recall(ledger, config, root, orchidDir, topic, options = {}) {
    const want = [...tokens(topic).keys()];
    if (!want.length)
        return [];
    const out = [];
    for (const d of documents(ledger, config, root, orchidDir)) {
        if (options.sources && !options.sources.includes(d.source))
            continue;
        const t = tokens(d.title);
        const b = tokens(d.body);
        const inTitle = want.filter((w) => t.has(w)).length;
        const inBody = want.filter((w) => b.has(w)).length;
        const covered = want.filter((w) => t.has(w) || b.has(w)).length / want.length;
        if (covered < (want.length > 2 ? 0.6 : 1))
            continue;
        const score = covered * 3 + inTitle * 1.5 + Math.min(inBody, want.length) * 0.5;
        const line = snippet(d.body, want);
        out.push({ source: d.source, ref: d.ref, when: d.when.slice(0, 10), text: line && inTitle < want.length ? `${d.title}: ${line}` : d.title, more: d.more, score });
    }
    return out.sort((a, b) => b.score - a.score || b.when.localeCompare(a.when)).slice(0, options.max ?? 8);
}
export function formatRecall(entries, topic) {
    if (!entries.length)
        return `Nothing recorded about "${topic}". Try other words, or orchid docs find "${topic}".`;
    return entries.map((e) => `[${e.source}] ${e.ref}${e.when ? ` (${e.when})` : ""}: ${e.text.slice(0, 220)}\n  more: ${e.more}`).join("\n");
}
