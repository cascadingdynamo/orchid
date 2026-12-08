import { ownerAction } from "./owner-actions.js";
/**
 * Question types (Marc: "clearly defined so agents aren't using different ways for me to
 * respond to every question"). The asker says only what kind of answer it needs. Orchid alone
 * maps the kind to a Discord control, here, in one place, the same way every time:
 *
 * | kind    | options        | control in #inbox                                   | answer                    |
 * |---------|----------------|-----------------------------------------------------|---------------------------|
 * | confirm | none           | Approve / Reject / Answer later buttons             | "Approved" or "Rejected"  |
 * | choose  | 1 to 4         | one button per option, plus Answer later            | the option                |
 * | choose  | 5 to 25        | a dropdown                                          | the option                |
 * | text    | none           | an Answer button that opens a form                  | what you type             |
 * | poll    | 2 to 10        | a Discord poll; with no votes it stays open         | the most-voted option(s)  |
 * | action  | none (--run)   | a button that runs the owner action, and Decline    | "Done: ..." or "Declined" |
 *
 * `/orchid answer` works for every kind. Agents never build components themselves.
 *
 * Nothing answers itself: a poll that closes with no votes picks nothing and stays open, and no
 * question has a default that runs on a timeout (the first real run's maintenance poll did).
 *
 * Every question with a fixed set of answers (confirm, choose, poll, action) carries the asker's
 * recommendation and a one-line reason. The owner follows Claude's recommendation about 95% of
 * the time (2026-12-05), so it saves them reading; it is shown first with ⭐ and never applied
 * for them (that would be a default under another name).
 */
export const QUESTION_KINDS = ["confirm", "choose", "text", "poll", "action"];
const MAX_OPTION = 80; // Discord's button label, select option and poll answer limits are 80, 100 and 55.
export function normalizeQuestion(input, now) {
    const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
    const kind = input.kind ?? (input.run || input.terminal ? "action" : options.length ? "choose" : "confirm");
    if (!QUESTION_KINDS.includes(kind))
        throw new Error(`Question type must be one of ${QUESTION_KINDS.join(", ")}.`);
    if (!input.text.trim())
        throw new Error("The question is empty.");
    // A terminal confirm names the command that was run; it asks the owner to run nothing.
    const command = input.terminal || input.quotesCommand ? undefined : asksToRunCommand(input.text);
    if (command)
        throw new Error(refuseCommand(command));
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length)
        throw new Error("The options repeat.");
    const long = options.find((o) => o.length > (kind === "poll" ? 55 : MAX_OPTION));
    if (long)
        throw new Error(`Option "${long.slice(0, 30)}…" is too long (at most ${kind === "poll" ? 55 : MAX_OPTION} characters).`);
    if ((kind === "confirm" || kind === "text" || kind === "action") && options.length)
        throw new Error(`A ${kind} question takes no options.`);
    if (kind === "choose" && (options.length < 1 || options.length > 25))
        throw new Error("A choose question needs 1 to 25 options.");
    if (kind === "poll" && (options.length < 2 || options.length > 10))
        throw new Error("A poll needs 2 to 10 options.");
    if (input.default_answer !== undefined) {
        throw new Error("Questions have no default: nothing is picked for the owner. A poll with no votes stays open until they answer. Leave out --default.");
    }
    if (kind !== "poll" && (input.expires_hours !== undefined || input.multi))
        throw new Error("--expires and --multi are for polls only.");
    if (kind === "action" && !input.run && !input.terminal)
        throw new Error("An action question needs --run <the owner-only orchid command the button runs>.");
    if (kind !== "action" && input.run)
        throw new Error("--run is for action questions.");
    const action = input.terminal ? [...input.terminal] : input.run ? ownerAction(input.run).argv : null;
    let expires = null;
    if (kind === "poll") {
        const hours = input.expires_hours ?? 24;
        if (!(hours >= 1 && hours <= 168) || !Number.isInteger(hours))
            throw new Error("--expires is a whole number of hours, 1 to 168.");
        expires = new Date(now + hours * 3_600_000).toISOString();
    }
    const rec = normalizeRecommendation(kind, options, input);
    return {
        text: stripRestatement(input.text.trim()),
        agent_id: input.agent_id,
        options,
        kind,
        default_answer: null,
        expires_at: expires,
        multi: kind === "poll" && !!input.multi,
        subject: input.subject?.trim() || null,
        action,
        unblocks: input.unblocks?.trim() || null,
        recommended: rec?.recommended ?? null,
        recommend_why: rec?.why ?? null,
    };
}
// ---- recommendations ------------------------------------------------------------------------
/** Kinds whose answer is one of a fixed set: the asker must recommend one. */
export const RECOMMEND_KINDS = ["confirm", "choose", "poll", "action"];
const MAX_WHY = 200;
const APPROVE = /^(approve|approved|yes|y)$/i;
const REJECT = /^(reject|rejected|no|n)$/i;
const RUN = /^(run|done|yes)$/i;
const DECLINE = /^(decline|declined|no)$/i;
function recommendHint(kind, options) {
    if (kind === "confirm")
        return "approve|reject";
    if (kind === "action")
        return "run|decline";
    if (kind === "text")
        return "the answer you would give";
    return options.length ? `one of: ${options.slice(0, 6).join(" / ")}${options.length > 6 ? " / ..." : ""}` : "an option";
}
function normalizeRecommendation(kind, options, input) {
    const pick = input.recommend?.trim();
    const why = input.why?.trim().replace(/\s*\n\s*/g, " ");
    if (!pick && !why && !RECOMMEND_KINDS.includes(kind))
        return undefined;
    if (!pick || !why) {
        throw new Error(`A ${kind} question needs your recommendation: --recommend <${recommendHint(kind, options)}> --why "<one line>". ` +
            "Say which answer you would pick and why; the owner still decides, and nothing is picked for them.");
    }
    if (why.length > MAX_WHY)
        throw new Error(`--why is one line, at most ${MAX_WHY} characters.`);
    const bad = () => new Error(`--recommend must be ${recommendHint(kind, options)} (got "${pick.slice(0, 40)}").`);
    switch (kind) {
        case "confirm":
            if (APPROVE.test(pick))
                return { recommended: "Approved", why };
            if (REJECT.test(pick))
                return { recommended: "Rejected", why };
            throw bad();
        case "action":
            if (RUN.test(pick))
                return { recommended: "Run", why };
            if (DECLINE.test(pick))
                return { recommended: "Declined", why };
            throw bad();
        case "choose":
        case "poll": {
            const hit = options.find((o) => o.toLowerCase() === pick.toLowerCase());
            if (!hit)
                throw bad();
            return { recommended: hit, why };
        }
        case "text":
            return { recommended: pick, why };
    }
}
/** Whether an answer took the recommendation; null when there was none. */
export function tookRecommendation(q, answer) {
    if (!q.recommended)
        return null;
    const a = answer.trim();
    switch (q.kind) {
        case "confirm":
            return q.recommended === "Approved" ? /^(y|yes|approve|approved|ok)$/i.test(a) : REJECT.test(a);
        case "action":
            return q.recommended === "Run" ? /^done\b/i.test(a) : /^declined$/i.test(a);
        case "poll":
            if (q.multi)
                return a.split(/,\s*/).some((x) => x.toLowerCase() === q.recommended.toLowerCase());
            return a.toLowerCase() === q.recommended.toLowerCase();
        default:
            return a.toLowerCase() === q.recommended.toLowerCase();
    }
}
/** How often the owner took the recommendation, per kind, over answered questions that had one. */
export function recommendationRates(questions) {
    const rates = new Map();
    for (const q of questions) {
        if (q.status !== "answered" || q.recommend_taken === null)
            continue;
        const r = rates.get(q.kind) ?? { kind: q.kind, taken: 0, answered: 0 };
        r.answered++;
        if (q.recommend_taken)
            r.taken++;
        rates.set(q.kind, r);
    }
    return QUESTION_KINDS.flatMap((k) => (rates.has(k) ? [rates.get(k)] : []));
}
/** One badge per kind, "confirm 95% (19/20)", or [] before any recommended question is answered. */
export function recommendationBadges(rates) {
    return rates.map((r) => `${r.kind} ${Math.round((100 * r.taken) / r.answered)}% (${r.taken}/${r.answered})`);
}
/** The board's line: "⭐ Recommendations taken: confirm 95% (19/20) · choose 100% (4/4)". */
export function recommendationLine(questions) {
    const badges = recommendationBadges(recommendationRates(questions));
    return badges.length ? `⭐ Recommendations taken: ${badges.join(" · ")}` : undefined;
}
// ---- one question per decision --------------------------------------------------------------
/**
 * A command the text asks the owner to run, if any. The owner is remote and avoids the
 * terminal, so a question may not ask them to type one (first run: "please run the --force
 * stream open command").
 */
export function asksToRunCommand(text) {
    const quoted = /`(orchid\s[^`]*)`/.exec(text);
    if (quoted)
        return quoted[1];
    const run = /\b(?:run|type|execute|enter)\b[^.?!\n]*?`?((?:orchid|git|gh|npm|npx)\s[^`.?!\n]*)/i.exec(text);
    if (run)
        return run[1].trim();
    const flag = /(?:^|\s)(--force\b[^.?!\n]*)/.exec(text);
    return flag ? flag[1].trim() : undefined;
}
function refuseCommand(command) {
    return (`Refused: the question asks the owner to run a command (${command.slice(0, 80)}). The owner is remote and does not use a terminal. ` +
        'If it is owner-only, ask for it as an owner action: orchid question ask "<why, and what it unblocks>" --type action --run "<orchid command>". Otherwise run it yourself.');
}
/** Question numbers the text restates: "Question #7: ...", "#14: how should ...". */
export function referencedQuestions(text) {
    const ids = new Set();
    const lead = /^\s*(?:question\s*)?#(\d+)\s*[:.\-–—]/i.exec(text);
    if (lead)
        ids.add(Number(lead[1]));
    for (const m of text.matchAll(/\bquestions?\s+#(\d+)\b/gi))
        ids.add(Number(m[1]));
    return [...ids];
}
/** The text without a leading "Question #7:" restating an earlier question. */
export function stripRestatement(text) {
    return text.replace(/^\s*(?:question\s*)?#\d+\s*[:.\-–—]\s*/i, "").trim() || text.trim();
}
const STOP = new Set(["the", "a", "an", "to", "of", "and", "for", "in", "on", "with", "is", "it", "you", "should", "do", "we", "i"]);
function words(text) {
    return new Set(text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 1 && !STOP.has(w)));
}
/** Most of the words in common (round 3: #3 repeated #2). */
export function similarText(a, b) {
    const x = words(a);
    const y = words(b);
    if (!x.size || !y.size)
        return false;
    const common = [...x].filter((w) => y.has(w)).length;
    return common / (x.size + y.size - common) >= 0.6;
}
/**
 * The orchestrator asks through `orchid question ask` (no agent id) and through its checkpoint
 * (`orchestrator`); the first run's duplicates came from the two together. They are one asker.
 */
function asker(agentId) {
    return agentId ?? "orchestrator";
}
/**
 * planAsk's input: exactly the questions planAsk reads, so a new question never reads the whole
 * questions table (#248). The one place that chooses them; a caller passes this, never its own
 * selection (#317 class 5: a caller restating what a function reads).
 *
 * planAsk reads:
 * - the questions `rawText` names by number ("Question #7: ..."), whatever their status (rule 1
 *   updates an open one, rule 2 refuses an answered one);
 * - the open questions (rule 3, the same subject; rule 4, much the same words).
 *
 * A planAsk rule that reads any other question (an answered one with the same subject, say) must
 * widen this function in the same change, with a lookup added to AskSource; otherwise the rule
 * silently never sees its rows.
 */
export function planAskInput(rawText, source) {
    const open = source.openQuestions();
    const seen = new Set(open.map((x) => x.id));
    const named = referencedQuestions(rawText)
        .filter((id) => !seen.has(id))
        .map((id) => source.question(id))
        .filter((x) => !!x);
    return [...open, ...named];
}
/**
 * The rule for one question per decision, applied by the ledger to every new question:
 * 1. Restating an open question by number ("Question #7: ...") updates #7.
 * 2. Restating an answered one is refused: act on the answer instead of asking again.
 * 3. An open question with the same subject is the same decision: it is updated.
 * 4. An open question from the same asker in much the same words is kept, and no new one is made.
 * The ledger passes `existing` from planAskInput, which picks exactly what these rules read.
 */
export function planAsk(q, existing, rawText = q.text) {
    // Only the asker's own questions are updated: an agent restating or reusing the subject of one
    // of Orchid's questions ("selfcheck:T1") must not rewrite what the owner is asked to approve.
    const mine = (x) => asker(x.agent_id) === asker(q.agent_id);
    for (const id of referencedQuestions(rawText)) {
        const ref = existing.find((x) => x.id === id && mine(x));
        if (!ref)
            continue;
        if (ref.status === "open")
            return { do: "update", id, why: `it restates #${id}` };
        if (ref.status === "answered") {
            throw new Error(`Refused: question #${id} is already answered ("${(ref.answer ?? "").slice(0, 120)}"). Act on that answer. If something changed since, ask a new question that says what changed, without restating #${id}.`);
        }
    }
    const open = existing.filter((x) => x.status === "open");
    if (q.subject) {
        const same = open.find((x) => x.subject === q.subject && mine(x));
        if (same)
            return { do: "update", id: same.id, why: `it has the same subject (${q.subject})` };
    }
    // Orchid's own questions ("approval:T7", "supervisor") are keyed by their tag already, and
    // differ only in a task id or a number; word likeness would merge different decisions.
    const tagged = !!q.agent_id && (q.agent_id.includes(":") || q.agent_id === "supervisor");
    const similar = tagged ? undefined : open.find((x) => asker(x.agent_id) === asker(q.agent_id) && similarText(x.text, q.text));
    if (similar)
        return { do: "same", id: similar.id };
    return { do: "new" };
}
/** The one Discord control for a question. */
export function widgetFor(q) {
    switch (q.kind) {
        case "confirm":
            return "buttons";
        case "choose":
            return q.options.length <= 4 ? "buttons" : "select";
        case "text":
            return "form";
        case "poll":
            return "poll";
        case "action":
            return "buttons";
    }
}
/** A poll's answer from its vote counts: the top option(s), or nothing when nobody voted. */
export function pollAnswer(q, counts) {
    const max = Math.max(0, ...counts);
    if (max === 0)
        return undefined;
    const top = q.options.filter((_, i) => (counts[i] ?? 0) === max);
    const picked = q.multi ? q.options.filter((_, i) => (counts[i] ?? 0) > 0) : top.slice(0, 1);
    return picked.join(", ");
}
/** Orchid's question tags that name the task they are about ("plan:T7", "heal:T7"). */
const TASK_TAGS = ["plan", "spec", "regression", "followups", "ratchet-escalation", "heal", "repro", "selfcheck", "closecheck"];
/** The task a question is about: from its tag, or the asking agent's task. */
export function questionTaskId(q, agentTask) {
    if (!q.agent_id)
        return undefined;
    const i = q.agent_id.indexOf(":");
    if (i > 0)
        return TASK_TAGS.includes(q.agent_id.slice(0, i)) ? q.agent_id.slice(i + 1) : undefined;
    return agentTask(q.agent_id) ?? undefined;
}
/** Whether an answered question is still inside its change window. */
export function changeable(q, windowMs, now) {
    if (q.status !== "answered" || !q.answered_at || windowMs <= 0)
        return false;
    return now - Date.parse(q.answered_at) <= windowMs;
}
/** Whether a note still attaches to a question: always while open, within the window once answered. */
export function noteable(q, windowMs, now) {
    if (q.status === "open")
        return true;
    return changeable(q, windowMs, now);
}
