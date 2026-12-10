import { existsSync } from "node:fs";
import path from "node:path";
import { ownerAnswered } from "../authority/tags.js";
import { consumeAnswer } from "../ledger/answers.js";
import { roadmapLeaves } from "../ledger/plans.js";
import { listGoals } from "./goals.js";
import { findPurpose, getPurpose, PURPOSE_END, setPurpose, withMarkedSection } from "./purpose.js";
import { readText, rewriteText } from "../text/lines.js";
export const INTENT_KINDS = ["purpose", "release", "out-of-scope"];
export const intentTag = (kind) => `intent:${kind}`;
const KEY = (kind) => `intent:${kind}`;
const NOTHING = /^(none|nothing|no|n\/a|-|nothing (yet|for now)\.?|nothing is (ruled )?out( of scope)?( yet)?\.?)$/i;
const NOTHING_YET = "Nothing yet";
/** The files openSections reads, for start's check that each is a regular file (#514). */
export function sectionFiles(roadmap = "ROADMAP.md") {
    return [roadmap, "TODO.md"];
}
/**
 * The headings of ROADMAP.md (or the configured roadmap) and TODO.md that are not marked done. A
 * file that is missing or not a regular file (a folder, a named pipe an agent made, #514) adds
 * none: this runs at every orchestrator start, and start's own check reports such a file.
 */
export function openSections(root, roadmap = "ROADMAP.md") {
    const headings = [];
    for (const file of sectionFiles(roadmap)) {
        const full = path.join(root, file);
        if (!existsSync(full))
            continue;
        let text;
        try {
            text = readText(full);
        }
        catch {
            continue;
        }
        const leaves = roadmapLeaves(text).filter((s) => !/✅|\(done\)|\[x\]/i.test(s.heading));
        for (const s of leaves)
            headings.push({ file, heading: s.heading.trim() });
    }
    return headings;
}
export function foundInRepo(root, input = {}) {
    return { purpose: findPurpose(root), description: input.description, milestones: input.milestones ?? [], headings: openSections(root, input.roadmap) };
}
const quoteList = (xs, max = 4) => xs.slice(0, max).map((x) => `"${x}"`).join(", ") + (xs.length > max ? `, and ${xs.length - max} more` : "");
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
/** The question for each kind, with its recommended answer when the repo suggests one. */
export function intentQuestions(name, found) {
    const firstSentence = found.description ? /^(.+?[.!?])(\s|$)/.exec(found.description)?.[1] ?? found.description : undefined;
    const purpose = found.purpose
        ? { recommend: found.purpose.sentence, why: `${found.purpose.file} already says so; take it if it still holds.` }
        : firstSentence
            ? { recommend: firstSentence, why: "The first sentence of the README; take it if it says what the project is for." }
            : {};
    const inputs = [];
    if (found.milestones.length)
        inputs.push(`open milestones ${quoteList(found.milestones)}`);
    const byFile = new Map();
    for (const h of found.headings)
        byFile.set(h.file, [...(byFile.get(h.file) ?? []), h.heading]);
    for (const [file, hs] of byFile)
        inputs.push(`${file} sections ${quoteList(hs)}`);
    const release = found.milestones.length
        ? { recommend: found.milestones[0], why: "It is the first open milestone." }
        : found.headings.length
            ? { recommend: found.headings[0].heading, why: `It is the first open section of ${found.headings[0].file}.` }
            : {};
    return {
        purpose: {
            text: `What is ${name} for, in one sentence? It becomes the project's purpose: every release goal says how it serves it.`,
            ...purpose,
            unblocks: "the purpose the plan serves",
        },
        release: {
            text: `What should the next release of ${name} do? Orchid drafts release goals and tasks from your answer, and asks you to accept, change or drop each one.${inputs.length ? ` Found in the repo: ${inputs.join("; ")}.` : ""}`,
            ...release,
            unblocks: "the first plan",
        },
        "out-of-scope": {
            text: `What is out of scope for ${name} for now? Orchid keeps your answer at the top of ROADMAP.md and plans no work for it.`,
            recommend: NOTHING_YET,
            why: "Nothing in the repo rules anything out; you can add to it later.",
            unblocks: "the first plan",
        },
    };
}
/** The latest intent question of a kind that still counts: open, or answered. */
function latest(ledger, kind) {
    return ledger
        .listQuestions()
        .filter((q) => q.agent_id === intentTag(kind) && q.status !== "cancelled")
        .at(-1);
}
/**
 * Ask the owner what they want, once per project: the purpose (unless one is set), the next
 * release, and what is out of scope. A project with release goals is not asked.
 */
export function askIntent(ledger, name, found) {
    if (listGoals(ledger).length)
        return { asked: [], skipped: "the project already has release goals" };
    const questions = intentQuestions(name, found);
    const asked = [];
    for (const kind of INTENT_KINDS) {
        if (kind === "purpose" && getPurpose(ledger))
            continue;
        if (latest(ledger, kind) || ledger.getSetting(KEY(kind)))
            continue;
        const q = questions[kind];
        const ask = ledger.askQuestion({
            agent_id: intentTag(kind),
            kind: "text",
            subject: intentTag(kind),
            text: q.text,
            unblocks: q.unblocks,
            // The release question quotes the repo's headings, which may name a command; the owner is asked to run none.
            quotesCommand: kind === "release",
            ...(q.recommend ? { recommend: cut(q.recommend, 300), why: q.why } : {}),
        });
        ledger.logEvent("intent.asked", { kind, question: ask.id });
        asked.push(ask);
    }
    return { asked };
}
/**
 * The intent questions whose answer is still to come into the plan: of a kind not applied yet, and
 * not cancelled. An open one waits for the owner; one the owner answered waits for the next
 * approvals pass (every minute) to apply it. An answer counts as applyIntent reads it: one that is
 * not the owner's leaves the question open, and one the owner left blank is never applied, so it is
 * not awaited (waiting on it would stall the plan for good).
 */
export function awaitedIntents(ledger) {
    return INTENT_KINDS.filter((kind) => !getIntent(ledger, kind))
        .map((kind) => latest(ledger, kind))
        .filter((q) => !!q && (!ownerAnswered(q) || !!q.answer?.trim()));
}
/** The owner's answer of a kind, once applied. */
export function getIntent(ledger, kind) {
    const raw = ledger.getSetting(KEY(kind));
    return raw ? JSON.parse(raw) : undefined;
}
/** Whether an out-of-scope answer rules nothing out. */
export const rulesNothingOut = (text) => NOTHING.test(text.trim());
const OUT_START = "<!-- orchid:out-of-scope (from your answer; Orchid keeps this section) -->";
const OUT_END = "<!-- /orchid:out-of-scope -->";
/** ROADMAP.md with the out-of-scope section, right after the purpose's. */
export function withOutOfScope(roadmap, text) {
    return withMarkedSection(roadmap, OUT_START, OUT_END, [OUT_START, `**Out of scope:** ${text}`, OUT_END].join("\n"), PURPOSE_END);
}
/**
 * Apply the owner's answers to the intent questions. The purpose answer sets the purpose (the
 * ledger and ROADMAP.md); the next release is kept for the orchestrator; out of scope is kept and
 * written under the purpose in ROADMAP.md. Only the owner's answer counts (consumeAnswer). `by`
 * carries it out, as the archive's approvals do. Returns what was applied.
 */
export function applyIntent(ledger, roadmapFile, by, now = new Date()) {
    const done = [];
    for (const kind of INTENT_KINDS) {
        if (getIntent(ledger, kind))
            continue;
        const asked = latest(ledger, kind);
        if (!asked)
            continue;
        const q = consumeAnswer(ledger, asked);
        if (!q || q.status !== "answered" || !q.answer?.trim())
            continue;
        const text = q.answer.trim();
        const who = { owner: true, actor: by };
        if (kind === "purpose")
            setPurpose(ledger, roadmapFile, text, undefined, who);
        if (kind === "out-of-scope" && !rulesNothingOut(text)) {
            rewriteText(roadmapFile, (before) => withOutOfScope(before, text), { missing: "# Roadmap\n" });
        }
        const answer = { text, question: q.id, at: now.toISOString() };
        ledger.setSetting(KEY(kind), JSON.stringify(answer));
        ledger.logEvent("intent.applied", { kind, text, question: q.id }, by);
        done.push({ kind, text, question: q.id });
    }
    return done;
}
