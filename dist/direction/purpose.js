import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { LINE_BREAK, readText, rewriteText } from "../text/lines.js";
const KEY = "purpose";
const START = "<!-- orchid:purpose (set with orchid purpose set; Orchid keeps this section) -->";
const END = "<!-- /orchid:purpose -->";
const clean = (s) => s.replace(/["`$\\;&|<>]/g, "'").replace(/\s+/g, " ").trim();
export function getPurpose(ledger) {
    const raw = ledger.getSetting(KEY);
    return raw ? JSON.parse(raw) : undefined;
}
/** The purpose cut to fit a line: "Make video editing scriptable…". */
export function shortPurpose(p, max = 60) {
    const s = p.sentence.replace(/[.!]\s*$/, "");
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}
export function purposeCommand(sentence, test) {
    return `purpose set "${clean(sentence)}"${test ? ` --test "${clean(test)}"` : ""}`;
}
/** The marked section, as it goes at the top of ROADMAP.md. */
export function purposeSection(p) {
    return [START, `**Purpose:** ${p.sentence}`, ...(p.test ? ["", `**Test:** ${p.test}`] : []), END].join("\n");
}
/** `roadmap` with its purpose section replaced, or added after the title (or at the top). */
export function withPurposeSection(roadmap, p) {
    return withMarkedSection(roadmap, START, END, purposeSection(p));
}
/** The end marker of the purpose section, for sections that go right after it. */
export const PURPOSE_END = END;
/**
 * `roadmap` with the section between `start` and `end` replaced by `section`, or added: after the
 * marker `after` when the roadmap has it, else after the title (or at the top).
 */
export function withMarkedSection(roadmap, start, end, section, after) {
    const at = roadmap.indexOf(start);
    const stop = roadmap.indexOf(end);
    if (at >= 0 && stop > at)
        return roadmap.slice(0, at) + section + roadmap.slice(stop + end.length);
    const anchor = after ? roadmap.indexOf(after) : -1;
    if (anchor >= 0)
        return `${roadmap.slice(0, anchor + after.length)}\n\n${section}${roadmap.slice(anchor + after.length)}`;
    const lines = roadmap.split(LINE_BREAK);
    const title = lines.findIndex((l) => /^#\s/.test(l));
    // A generated roadmap's first line is its marker comment; the title follows it.
    if (title >= 0 && title < 3)
        return [...lines.slice(0, title + 1), "", section, ...lines.slice(title + 1)].join("\n");
    return `${section}\n\n${roadmap}`;
}
/**
 * `roadmap` without the section between `start` and `end`, and without the blank line that set it
 * apart: the text it was before withMarkedSection added it. Unchanged when it has no such section.
 */
export function withoutMarkedSection(roadmap, start, end) {
    const at = roadmap.indexOf(start);
    const stop = roadmap.indexOf(end);
    if (at < 0 || stop < at)
        return roadmap;
    let from = at;
    let to = stop + end.length;
    if (roadmap.startsWith("\n\n", to))
        to += 2;
    else if (from >= 2 && roadmap.slice(from - 2, from) === "\n\n")
        from -= 2;
    return roadmap.slice(0, from) + roadmap.slice(to);
}
const NOTHING = /^(none|nothing|no|n\/a|-|nothing (yet|for now)\.?|nothing is (ruled )?out( of scope)?( yet)?\.?)$/i;
/** Whether an out-of-scope answer rules nothing out. */
export const rulesNothingOut = (text) => NOTHING.test(text.trim());
const OUT_START = "<!-- orchid:out-of-scope (from your answer; Orchid keeps this section) -->";
const OUT_END = "<!-- /orchid:out-of-scope -->";
/** Whether `roadmap` has the out-of-scope section. */
export const hasOutOfScopeSection = (roadmap) => roadmap.includes(OUT_START) && roadmap.includes(OUT_END);
/** ROADMAP.md with the out-of-scope section, right after the purpose's. */
export function withOutOfScope(roadmap, text) {
    return withMarkedSection(roadmap, OUT_START, OUT_END, [OUT_START, `**Out of scope:** ${text}`, OUT_END].join("\n"), END);
}
/** The owner settings that have a section in ROADMAP.md: the purpose, and the owner's answer about what is out of scope (intent.ts). */
export const ROADMAP_SECTION_SETTINGS = ["purpose", "intent:out-of-scope"];
/**
 * `roadmap` (LF text) with the section of the owner setting `key` as the ledger's value `raw` says:
 * the section for a value, none when there is no value (or an out-of-scope answer that rules
 * nothing out). Other keys leave it as it is. The daemon's watch puts a forged purpose or
 * out-of-scope answer back in the ledger, then ROADMAP.md with this (#495), so the file and the
 * ledger never disagree.
 */
export function withOwnerSection(roadmap, key, raw) {
    if (key === KEY)
        return raw ? withPurposeSection(roadmap, JSON.parse(raw)) : withoutMarkedSection(roadmap, START, END);
    if (key === "intent:out-of-scope") {
        const text = raw ? JSON.parse(raw).text?.trim() : undefined;
        return text && !rulesNothingOut(text) ? withOutOfScope(roadmap, text) : withoutMarkedSection(roadmap, OUT_START, OUT_END);
    }
    return roadmap;
}
/** Write the purpose into the roadmap file, making the file if there is none yet. */
export function writePurpose(roadmapFile, p) {
    rewriteText(roadmapFile, (before) => withPurposeSection(before, p), { missing: "# Roadmap\n" });
}
/**
 * Why a roadmap file could not be written, after its name: "isn't a plain file" (an agent may have
 * put a folder or a named pipe there), or "couldn't be written (EACCES)". Never the absolute path.
 */
export function fileProblemOf(err) {
    const e = err;
    if (e?.code === "EISDIR" || e?.code === "ELOOP" || /not a regular file/.test(String(e?.message)))
        return "isn't a plain file";
    return `couldn't be written (${e?.code ?? "unknown error"})`;
}
/** Whether `roadmap` has the purpose's marked section. */
export const hasPurposeSection = (roadmap) => roadmap.includes(START) && roadmap.includes(END);
/** Set the purpose: the owner's applies at once (ledger and ROADMAP.md); anyone else's asks the owner. */
export function setPurpose(ledger, roadmapFile, sentence, test, who, why) {
    const s = sentence.trim();
    if (!s)
        throw new Error("The purpose is one sentence: what the project is for, long term.");
    if (!who.owner) {
        const before = getPurpose(ledger);
        const q = ledger.askQuestion({
            agent_id: who.actor,
            kind: "action",
            run: purposeCommand(s, test),
            subject: "purpose",
            text: `${before ? "Change the project's purpose" : "Set the project's purpose"} to "${s}"${test ? ` (test: ${test})` : ""}? Release goals then say how they serve it.`,
            unblocks: "release goals that serve a stated purpose",
            recommend: "run",
            why: why ?? "An agent proposed it; you can change it later.",
        });
        ledger.logEvent("purpose.proposed", { sentence: s, test: test ?? null, question: q.id }, who.actor);
        return { set: false, question: q.id, message: `Only the owner sets the purpose. Asked them (question #${q.id}).` };
    }
    const purpose = { sentence: s, test: test?.trim() || null, set_by: who.actor, set_at: new Date().toISOString() };
    const before = getPurpose(ledger);
    ledger.setSetting(KEY, JSON.stringify(purpose));
    ledger.logEvent("purpose.set", { sentence: purpose.sentence, test: purpose.test, before: before ?? null }, who.actor);
    // The ledger is the record; the file follows it. A file that can't be written (a folder or a
    // named pipe at its name) is reported, never thrown after the ledger write: a caller that retried
    // would set the purpose again on every try (#506 review).
    try {
        writePurpose(roadmapFile, purpose);
    }
    catch (err) {
        const fileProblem = fileProblemOf(err);
        const name = path.basename(roadmapFile);
        return { set: true, purpose, fileProblem, message: `${before ? "Changed" : "Set"} the purpose, but ${name} ${fileProblem}, so the purpose isn't in it. Make ${name} a plain file again, then run this again to write it there.` };
    }
    return { set: true, purpose, message: `${before ? "Changed" : "Set"} the purpose; ${path.basename(roadmapFile)} has it at the top. Commit it.` };
}
// ---- finding a purpose an existing repo already states ----------------------------------------
const firstSentence = (text) => {
    const flat = text.replace(/\s+/g, " ").trim();
    const m = /^(.+?[.!?])(\s|$)/.exec(flat);
    return (m ? m[1] : flat).slice(0, 300);
};
/** A purpose the text states: a "Purpose" heading's first sentence, or a "Purpose: ..." line. */
export function statedPurpose(text) {
    const line = /^\s*(?:[-*]\s*)?(?:\*\*|__)?purpose(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.+)$/im.exec(text);
    if (line && line[1].trim())
        return firstSentence(line[1].replace(/^\*\*|\*\*$/g, ""));
    const lines = text.split(LINE_BREAK);
    const h = lines.findIndex((l) => /^#{1,6}\s+(?:the\s+|our\s+)?purpose\b/i.test(l));
    if (h < 0)
        return undefined;
    const body = [];
    for (const l of lines.slice(h + 1)) {
        if (/^#{1,6}\s/.test(l))
            break;
        if (!l.trim()) {
            if (body.length)
                break;
            continue;
        }
        if (l.startsWith("<!--"))
            continue;
        body.push(l);
    }
    return body.length ? firstSentence(body.join(" ")) : undefined;
}
/** Where an existing repo states its purpose: ROADMAP.md, README.md, then docs/ (top two levels). */
export function findPurpose(root) {
    const files = ["ROADMAP.md", "README.md", "readme.md"];
    const docs = path.join(root, "docs");
    const list = (dir, rel) => {
        try {
            return readdirSync(dir).filter((n) => n.endsWith(".md")).sort().map((n) => `${rel}${n}`);
        }
        catch {
            return [];
        }
    };
    files.push(...list(docs, "docs/"));
    try {
        for (const d of readdirSync(docs).sort())
            files.push(...list(path.join(docs, d), `docs/${d}/`));
    }
    catch {
        // No docs folder.
    }
    for (const file of files) {
        const full = path.join(root, file);
        if (!existsSync(full))
            continue;
        const sentence = statedPurpose(readText(full));
        if (sentence)
            return { sentence, file };
    }
    return undefined;
}
