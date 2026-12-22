import { DISCORD_OWNER_LABEL } from "../authority/applied.js";
import { runsDaemon } from "../cli/pipes.js";
const INTERVENTIONS = ["question.answered", "owner.action", "gate.forced", "orchid.paused", "orchid.resumed"];
/** An inbox card's buttons, recorded as the owner's own events (src/discord/control.ts). */
const INBOX_CLICKS = ["task.promoted", "task.dropped", "task.merged"];
export const isInboxClick = (e) => INBOX_CLICKS.includes(e.kind) && e.actor === DISCORD_OWNER_LABEL;
/**
 * Owner writes from Discord are also noted as authority.owner_applied. One that names a question
 * repeats the answer already counted; one that names a setting is the only record of that change.
 */
export function isIntervention(e) {
    if (INTERVENTIONS.includes(e.kind) || isInboxClick(e))
        return true;
    return e.kind === "authority.owner_applied" && String(e.payload.what ?? "").startsWith("setting:");
}
const ANSWER = "question.answered";
/**
 * The records above as decisions, each once (#711). Records of one decision are joined by what they
 * name, never by how close in time they are:
 * - A question is one decision by its id, whether answered, answered again another way
 *   (question.answer_changed), or its command run from its card, more than once if a run failed.
 * - `orchid question answer` in a terminal records its permission (owner.action), then the answer.
 *   The answer is the decision. A permission no answer follows was refused, so it decided nothing.
 * - Any other owner command is one decision, by its argv and whether it ran in a terminal or from its
 *   card in Discord, with each permission it needed and the gate it forced. The card then records the
 *   same argv with the question's id.
 * - Settings changed in one Discord interaction are one decision, that of the question it answered
 *   if it answered one.
 * - orchid.paused and orchid.resumed are Orchid carrying out the last pause or resume asked for.
 */
export function ownerDecisions(events) {
    const joined = new Map();
    const root = (key) => (joined.has(key) ? root(joined.get(key)) : key);
    const join = (a, b) => {
        if (root(a) !== root(b))
            joined.set(root(a), root(b));
    };
    const found = new Map();
    const decide = (key, kind) => {
        if (kind === ANSWER || !found.has(key))
            found.set(key, kind);
    };
    /** The owner commands let through, by who ran them and their argv: several can run at once. */
    const commands = new Map();
    const allowed = (action) => [...commands.values()].some((c) => c.actions.has(action));
    const interactions = new Map();
    /** Polls that fell due: one closes in whatever press comes next, and is a decision of its own. */
    const due = new Set();
    /** An answer let through and not yet recorded; a pause or resume asked for and not yet carried out. */
    let answering;
    let pausing;
    let answersChanged = 0;
    for (const e of events) {
        const p = e.payload;
        const own = `event:${e.id}`;
        if (e.kind === ANSWER) {
            const key = `question:${String(p.id)}`;
            decide(key, ANSWER);
            if (answering)
                join(answering, key);
            answering = undefined;
        }
        else if (e.kind === "question.poll_closed") {
            if (p.why === "deadline")
                due.add(`question:${String(p.id)}`);
        }
        else if (e.kind === "question.answer_changed") {
            answersChanged++;
        }
        else if (e.kind === "owner.action") {
            // Orchid's own command line: a permission its Discord bot or dashboard needed. What they then did is counted.
            if (Array.isArray(p.argv) && runsDaemon(p.argv))
                continue;
            const argv = p.argv === undefined ? own : JSON.stringify(p.argv);
            if (p.question !== undefined) {
                const key = `question:${String(p.question)}`;
                decide(key, e.kind);
                const run = `${DISCORD_OWNER_LABEL} ${argv}`;
                const command = commands.get(run);
                if (command)
                    join(command.key, key);
                // The run is over: an answer it was let give and did not was refused.
                if (answering === command?.key)
                    answering = undefined;
                commands.delete(run);
                continue;
            }
            const action = String(p.action ?? e.kind);
            const run = `${e.actor} ${argv}`;
            let command = commands.get(run);
            // The same permission again is the same command typed again.
            // shortcut: a command that asks for one twice (`orchid agent update` with --session and --status abandoned) counts as two, as typing it again after a refusal leaves the same records; join them once a record names its run.
            if (!command || command.actions.has(action))
                commands.set(run, (command = { key: own, actions: new Set() }));
            command.actions.add(action);
            if (action === "question.answer")
                answering = command.key;
            else
                decide(command.key, action);
            if (action === "pause")
                pausing = command.key;
        }
        else if (e.kind === "authority.owner_applied") {
            const what = String(p.what ?? "");
            const setting = what.startsWith("setting:");
            if (!setting && !what.startsWith("question:"))
                continue;
            let interaction = interactions.get(p.interaction);
            // The dashboard numbers its requests from 1 again when it is turned off and on: one that sets the same thing again is a new one.
            // shortcut: a reused number that sets something else joins the old request; tell them apart once a record names the dashboard's run.
            if (!interaction || (String(p.interaction).startsWith("dashboard:") && interaction.set.has(what)))
                interaction = { key: own, set: new Set() };
            if (p.interaction !== undefined)
                interactions.set(p.interaction, interaction);
            interaction.set.add(what);
            if (setting)
                decide(interaction.key, "setting");
            else if (!due.has(what))
                join(interaction.key, what);
            if (what === "setting:paused")
                pausing = interaction.key;
        }
        else if (e.kind === "orchid.paused" || e.kind === "orchid.resumed") {
            if (!pausing)
                decide(own, e.kind);
            pausing = undefined;
        }
        else if (e.kind === "gate.forced") {
            if (!allowed("force"))
                decide(own, e.kind);
        }
        else if (isInboxClick(e)) {
            // `via: "cli"`: `orchid task promote`, run from a question's card.
            if (p.via !== "cli" || !allowed("task.promote"))
                decide(own, e.kind);
        }
        else if (e.kind === "session.started" || e.kind === "session.ended") {
            // The same when Orchid starts again, which may be paused, with no session started.
            for (const id of interactions.keys())
                if (String(id).startsWith("dashboard:"))
                    interactions.delete(id);
        }
    }
    const decisions = new Map();
    for (const [key, kind] of found)
        if (kind === ANSWER || !decisions.has(root(key)))
            decisions.set(root(key), kind);
    const kinds = {};
    for (const kind of decisions.values())
        kinds[kind] = (kinds[kind] ?? 0) + 1;
    return { kinds, answersChanged };
}
