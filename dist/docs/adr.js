import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { ADR_LABEL } from "../github/roadmap.js";
import { activeDecisions, readDecisions, setFields } from "./decisions.js";
import { decisionTopic } from "./lean.js";
/** Where an issue body records the topic and the task (adrBody writes both). */
const bodyTopic = (body = "") => /^\*\*Topic:\*\* (.+)$/m.exec(body)?.[1];
const bodyTask = (body = "") => /^- Task (\S+)/m.exec(body)?.[1];
/** Task and topic per filed record, from the ledger (records filed before the body carried them). */
function filedIndex(ledger) {
    const issue = new Map();
    const file = new Map();
    for (const e of ledger.listEvents({ kind: "adr.filed", limit: 100_000 })) {
        const task = typeof e.payload.task === "string" ? e.payload.task : undefined;
        const topic = typeof e.payload.topic === "string" ? e.payload.topic : undefined;
        if (typeof e.payload.issue === "number")
            issue.set(e.payload.issue, { task, topic });
        if (typeof e.payload.file === "string")
            file.set(e.payload.file, { task });
    }
    return { issue, file };
}
/** Open records on the forge (when `source` is given) or active decision files, for this task or topic. */
export async function openAdrsFor(input) {
    const topic = decisionTopic(input.topic);
    const index = filedIndex(input.ledger);
    const match = (task, t) => input.task && task === input.task ? { task: input.task } : t !== undefined && decisionTopic(t) === topic ? { topic } : undefined;
    const out = [];
    if (input.source) {
        for (const i of await input.source.list(ADR_LABEL)) {
            if (i.state !== "open")
                continue;
            const known = index.issue.get(i.number);
            const why = match(bodyTask(i.body) ?? known?.task, bodyTopic(i.body) ?? known?.topic);
            if (why)
                out.push({ ref: String(i.number), label: `ADR #${i.number}`, title: i.title, issue: i.number, why });
        }
        return out;
    }
    for (const d of activeDecisions(input.root, input.docs)) {
        const why = match(index.file.get(d.file)?.task, d.topic ?? d.title);
        if (why)
            out.push({ ref: d.name, label: d.name, title: d.title, file: d.file, why });
    }
    return out;
}
/** Why `adr add` refuses, naming each open record and the two ways on. */
export function refusal(open) {
    const lines = open.map((a) => `${a.label} "${a.title}" is already open for ${"task" in a.why ? `task ${a.why.task}` : `topic "${a.why.topic}"`}.`);
    const first = open[0].ref;
    return [
        ...lines,
        "One decision record per decision. To add to it or change it, amend it:",
        `  orchid adr amend ${first} --text "..."`,
        `If this decision replaces it, file it with --supersedes ${open.map((a) => a.ref).join(" --supersedes ")}.`,
    ].join("\n");
}
/** The comment an amendment adds to a record on the forge. */
export const amendmentComment = (text, date) => `**Amendment (${date}):** ${text.trim()}`;
/** Find a decision file by name (with or without .md) or repository-relative path. */
export function findDecisionFile(root, docs, ref) {
    const name = path.basename(ref, ".md");
    const d = readDecisions(root, docs).find((x) => x.name === name);
    return d ? { name: d.name, file: d.file } : undefined;
}
/** Append a dated amendment under the file's Amendments section, creating it at the end. */
export function amendDecisionFile(root, file, text, date) {
    const full = path.join(root, file);
    const body = readFileSync(full, "utf8");
    const line = `- ${date}: ${text.replace(/\s+/g, " ").trim()}\n`;
    // Amendments stay the file's last section, so appending keeps them together.
    appendFileSync(full, /^## Amendments$/m.test(body) ? line : `${body.endsWith("\n") ? "" : "\n"}\n## Amendments\n\n${line}`);
}
/** Mark superseded decision files, pointing at the one that replaces them. */
export function supersedeFiles(root, docs, names, by) {
    for (const n of names) {
        const f = findDecisionFile(root, docs, n);
        if (f)
            setFields(path.join(root, f.file), { status: "superseded", "superseded-by": by });
    }
}
