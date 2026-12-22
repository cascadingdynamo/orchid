import path from "node:path";
import { callerOf, requireOwner, supervision } from "../authority/index.js";
import { decisionSource } from "../authority/applied.js";
import { actorHeld } from "../actors/registry.js";
import { loadConfig } from "../config.js";
import { dropGoal, listGoals, NEXT_RELEASE, setGoal } from "../direction/goals.js";
import { notNow, notNowText } from "../direction/not-now.js";
import { applyIntent, awaitedIntents, briefDrafts, draftIntentAnswer, INTENT_KINDS, intentTag } from "../direction/intent.js";
import { readRegularFile } from "../fs/regular-file.js";
import { agentLines, AGENT_QUOTE, oneLine } from "../ledger/answer-how.js";
import { PromptClosed, terminalAsk } from "./setup.js";
import { applyPieces, askPieces, getPiece, goalPieceId, PIECE_BATCH, planView, proposeGoal, proposeTask } from "../direction/plan-pieces.js";
import { getPurpose, setPurpose } from "../direction/purpose.js";
import { PREFERENCE_HELP, preferenceSaved, recordPreference } from "../direction/preferences.js";
import { roadmapView } from "../direction/view.js";
import { precision, precisionBadge } from "../direction/record.js";
import { roadmapPath } from "../authority/owner-files.js";
/** `orchid purpose` and `orchid goal` (owner only), `orchid plan` (pieces), `orchid roadmap` (the view), and `orchid stream not-now`. */
export function registerDirectionCommands(program, stream, roadmap, ctx) {
    const { deps } = ctx;
    const who = () => ({ owner: callerOf(deps).kind === "owner", actor: callerOf(deps).id });
    const roadmapFile = (p) => roadmapPath(p.paths.root, loadConfig(p.paths.root));
    program
        .command("preference <sentence>")
        .description("Save a standing preference in your own terminal with Orchid stopped. " + PREFERENCE_HELP)
        .action((sentence) => {
        // A Run button or a command inside a job can contain wording an agent or project supplied.
        if (deps.ownerGrant || deps.env.ORCHID_JOB_HELD === "1")
            throw new Error("State preferences in your own words in chat or in your own terminal.");
        const saved = recordPreference(ctx.open(), callerOf(deps), sentence, { ownEnv: deps.env, preferenceNotice: deps.out });
        if (!saved)
            throw new Error("No preference saved. " + PREFERENCE_HELP);
        deps.out(`${preferenceSaved(saved)} ${saved.text}`);
    });
    const purpose = program.command("purpose").description("The project's purpose: the long-term goal its release goals serve. Only the owner sets it; an agent's purpose set asks the owner.");
    purpose
        .command("set <sentence>")
        .description("Set or change the purpose (one sentence), kept in the ledger and at the top of ROADMAP.md. From an agent, this asks the owner with a button that sets it.")
        .option("--test <text>", "a short test for whether work belongs")
        .action((sentence, opts) => {
        const p = ctx.open();
        const r = setPurpose(p.ledger, roadmapFile(p), sentence, opts.test, who());
        ctx.refresh();
        deps.out(r.message);
    });
    purpose
        .command("show", { isDefault: true })
        .description("The purpose, its test, and who set it.")
        .action(() => {
        const ledger = ctx.open().ledger;
        const pur = getPurpose(ledger);
        if (pur)
            return deps.out([`${pur.sentence} ${decisionSource(pur)}`, ...(pur.test ? [`Test: ${pur.test}`] : [])].join("\n"));
        // A purpose question on its way in is the way to set it: pointing at `purpose set` would set it twice (#495).
        const asked = awaitedIntents(ledger).find((q) => q.agent_id === intentTag("purpose"));
        if (asked?.status === "answered")
            return deps.out(`No purpose yet: you answered #${asked.id} ("${asked.answer}"). Orchid sets it as the purpose within a minute of orchid supervise running.`);
        if (asked?.status === "open")
            return deps.out(`No purpose yet: question #${asked.id} asks you for it. Answer it: orchid question answer ${asked.id} "<one sentence>"`);
        deps.out("No purpose yet. The owner sets it: orchid purpose set \"<one sentence>\".");
    });
    roadmap
        .command("show", { isDefault: true })
        .description("The purpose, each release goal with how it serves it and its progress (built, landed, verified), and what waits in Next release.")
        .action(() => deps.out(roadmapView(ctx.open().ledger)));
    const goal = program.command("goal").description(`Release goals: the milestones work may serve. Only the owner sets them; an agent's goal set asks the owner. Work that serves none waits in ${NEXT_RELEASE}.`);
    goal
        .command("set <name>")
        .description("Set or change a release goal (a milestone or roadmap phase). From an agent, this asks the owner with a button that sets it.")
        .option("--text <text>", "what the goal is for, in a line")
        .option("--serves-purpose <line>", "how it serves the project's purpose (needed once a purpose is set)")
        .action((name, opts) => {
        const r = setGoal(ctx.open().ledger, name, { text: opts.text, servesPurpose: opts.servesPurpose }, who());
        ctx.refresh();
        deps.out(r.message);
    });
    goal
        .command("list")
        .description("The release goals, who set each, and Orchid's precision (how much of what it found itself was worth fixing).")
        .action(() => {
        const ledger = ctx.open().ledger;
        const goals = listGoals(ledger);
        const pur = getPurpose(ledger);
        const lines = goals.length
            ? goals.flatMap((g) => [`${g.name}${g.text ? `: ${g.text}` : ""} ${decisionSource(g)}`, ...(g.serves_purpose ? [`  Serves the purpose: ${g.serves_purpose}`] : [])])
            : ["No release goals yet. Agent work waits in Next release until you set one: orchid goal set <milestone>."];
        const badge = precisionBadge(precision(ledger));
        deps.out([`Purpose: ${pur ? pur.sentence : "not set (orchid purpose set)"}`, ...lines, ...(badge ? [`Precision of Orchid-found work: ${badge}`] : [])].join("\n"));
    });
    goal
        .command("drop <name>")
        .description("Owner only: drop a release goal. New work for it waits in Next release.")
        .action((name) => {
        const message = dropGoal(ctx.open().ledger, name, who());
        ctx.refresh();
        deps.out(message);
    });
    // The first plan, piece by piece (#97): anyone drafts a piece; only the owner's answer accepts it.
    const plan = program.command("plan").description("The first plan, drafted from the owner's intent as pieces (goals, then the tasks under each), each accepted, changed or dropped by the owner; a goal's Accept takes the tasks its question lists.");
    plan
        .command("brief <file>")
        .description("Review answers to the open setup questions from one text file. Use your own terminal with Orchid stopped.")
        .action(async (file) => {
        const caller = callerOf(deps);
        if (caller.kind !== "owner" || deps.ownerGrant || (!deps.ask && (!process.stdin.isTTY || !process.stdout.isTTY))) {
            throw new Error("Use orchid plan brief in your own interactive terminal with Orchid stopped. No answers were saved.");
        }
        const { ledger, paths } = ctx.open();
        const questions = awaitedIntents(ledger).filter(q => q.status === "open" && q.kind === "text").map(q => ledger.withRevision(q));
        if (!questions.length)
            return deps.out("No setup questions are open. Run orchid question list to see what still needs you.");
        let text;
        try {
            text = readRegularFile(path.resolve(deps.cwd, file), undefined, { noFollow: true });
        }
        catch {
            throw new Error("Could not read the brief. Choose a regular text file up to 1 MiB.");
        }
        if (!text.trim() || text.includes("\0"))
            throw new Error("The brief needs some plain text. No answers were saved.");
        const drafts = briefDrafts(text);
        const ask = deps.ask ?? terminalAsk;
        const answers = [];
        deps.out("Review each draft. Enter skips a question. Ctrl+C cancels the whole review.");
        try {
            for (const q of questions) {
                const kind = INTENT_KINDS.find(k => q.agent_id === intentTag(k));
                deps.out(`\n#${q.id}  ${oneLine(q.text)}`);
                const lines = agentLines(drafts[kind].replace(/\t/g, "    "));
                const draft = lines.join("\n").trim();
                if (draft)
                    deps.out(lines.map(line => AGENT_QUOTE + line).join("\n"));
                let choice = "edit";
                if (draft) {
                    do {
                        choice = (await ask("Use this answer? [y]es, [e]dit or [s]kip: ")).trim().toLowerCase();
                    } while (!/^(y|yes|e|edit|s|skip|n|no)?$/.test(choice));
                }
                else
                    deps.out("No clear draft for this question.");
                const answer = choice.startsWith("y") ? draft : choice.startsWith("e") ? oneLine(await ask("Your answer (Enter to skip): ")) : "";
                if (answer)
                    answers.push({ id: q.id, revision: q.revision, text: answer });
            }
        }
        catch (err) {
            if (!(err instanceof PromptClosed))
                throw err;
            deps.err("Brief cancelled. No answers were saved.");
            ctx.setExit(130);
            return;
        }
        if (!answers.length)
            return deps.out("No answers were saved. Run orchid question list to answer later.");
        if ((deps.supervision ?? supervision)(paths.dir).running)
            throw new Error("Orchid started during the review. Stop it and try again. No answers were saved.");
        ledger.transaction(() => {
            for (const a of answers) {
                if (ledger.getQuestion(a.id)?.status !== "open" || ledger.questionRevision(a.id) !== a.revision) {
                    throw new Error(`Question #${a.id} changed during the review. No answers were saved. Run orchid question list.`);
                }
                ledger.answerQuestion(a.id, a.text, caller);
            }
        });
        ctx.refresh();
        deps.out(`Answered ${answers.map(a => "#" + a.id).join(", ")}. Run orchid plan apply to apply your answers now.`);
        if (answers.length < questions.length)
            deps.out("See skipped questions with orchid question list.");
    });
    const asked = (ledger, p, what) => {
        const now = askPieces(ledger).find((x) => x.id === p.id);
        if (now)
            return `Drafted ${what}. Asked the owner to accept, change or drop it (question #${now.question}).`;
        if (p.kind === "task") {
            const goal = getPiece(ledger, goalPieceId(p.goal));
            if (goal?.status === "asked" && goal.listed?.some((t) => t.task === p.task && t.title === p.name))
                return `Drafted ${what}. It is listed on the goal's question (#${goal.question}): accepting the goal accepts it.`;
            return `Drafted ${what}. It is asked once the goal "${p.goal}" is accepted and fewer than ${PIECE_BATCH} plan questions are open.`;
        }
        return `Drafted ${what}. It is asked once fewer than ${PIECE_BATCH} plan questions are open.`;
    };
    /** The orchestrator drafts the plan (and the owner may); workers file tasks, never plan pieces. */
    const drafter = () => {
        const kind = callerOf(deps).kind;
        if (kind !== "owner" && kind !== "orchestrator")
            throw new Error("Only the orchestrator drafts plan pieces. File what you found with orchid task add; it waits for the owner.");
    };
    plan
        .command("show", { isDefault: true })
        .description("Each drafted goal with its tasks under it, and where each stands: draft, asked, accepted or dropped.")
        .action(() => deps.out(planView(ctx.open().ledger)));
    plan
        .command("draft-answer <kind> <text>")
        .description("Draft the answer to an open setup question (purpose, release or out-of-scope) from what the owner already said. The owner takes it in one press, or answers their own way.")
        .requiredOption("--why <line>", "where the owner said it, in a line")
        .action((kind, text, opts) => {
        const ledger = ctx.open().ledger;
        drafter();
        const q = draftIntentAnswer(ledger, kind, text, opts.why, who().actor);
        ctx.refresh();
        deps.out(`Drafted an answer to question #${q.id}. The owner takes it in one press, or answers their own way.`);
    });
    plan
        .command("propose-goal <name>")
        .description("Draft a release goal for the owner to accept, change or drop. It becomes a goal only when they accept it.")
        .option("--text <text>", "what the goal is for, in a line")
        .option("--serves-purpose <line>", "how it serves the project's purpose (needed once a purpose is set)")
        .option("--why <line>", "why you recommend accepting it, in a line")
        .action((name, opts) => {
        const ledger = ctx.open().ledger;
        drafter();
        const p = proposeGoal(ledger, { name, text: opts.text, servesPurpose: opts.servesPurpose, why: opts.why }, who().actor);
        const out = asked(ledger, p, `the goal "${p.name}"`);
        ctx.refresh();
        deps.out(out);
    });
    plan
        .command("propose-task <id> <title>")
        .description("Draft a task under a drafted or set goal. It is asked once its goal is accepted, and becomes a planned task only when the owner accepts it.")
        .requiredOption("--goal <name>", "the goal it serves")
        .option("--text <text>", "what it does, in a line")
        .option("--why <line>", "why you recommend accepting it, in a line")
        .option("--lane <lane>", "fix or feature (default: fix when its own wording is a bug report, else feature)")
        .action((id, title, opts) => {
        const project = ctx.open();
        const ledger = project.ledger;
        drafter();
        const lanes = opts.lane ? loadConfig(project.paths.root).lanes : undefined;
        const p = proposeTask(ledger, { task: id, title, goal: opts.goal, text: opts.text, why: opts.why, lane: opts.lane, lanes }, who().actor);
        const out = asked(ledger, p, `the task ${id} "${p.name}" for the goal "${p.goal}"`);
        ctx.refresh();
        deps.out(out);
    });
    plan
        .command("apply")
        .description("Owner only, in your own terminal with Orchid stopped: apply your answers about the intent and the plan pieces now, and ask the next pieces. Orchid does this itself every minute while it runs; from anyone else this applies nothing.")
        .action(() => {
        const p = ctx.open();
        const cfg = loadConfig(p.paths.root);
        const caller = callerOf(deps);
        if (caller.kind !== "owner") {
            // An agent, or a terminal Orchid cannot tell from one while it runs agents: the owner's
            // answers become decisions only in Orchid's own pass or the owner's own terminal (#495).
            const held = actorHeld(p.ledger, cfg, "approvals");
            const who = "Nothing applied: only Orchid itself, or the owner in their own terminal with Orchid stopped, applies the owner's answers.";
            deps.out(held
                ? `${who} Orchid's approvals pass is ${held === "off" ? "turned off (actors.approvals)" : held}, so the answers wait until it runs again.`
                : supervision(p.paths.dir).running
                    ? `${who} Orchid applies them itself on its next pass, within a minute.`
                    : `${who} Orchid applies them itself when it next runs.`);
            return;
        }
        // Carried out as the approvals actor, as the daemon does; the owner's authority is the caller's own.
        const intent = applyIntent(p.ledger, roadmapFile(p), caller, "approvals");
        const pieces = applyPieces(p.ledger, { orchidDir: p.paths.dir, root: p.paths.root, roadmap: cfg.roadmap }, caller, "approvals");
        const asked = askPieces(p.ledger);
        ctx.refresh();
        const lines = [
            ...intent.map((a) => `Applied your answer about ${a.kind === "release" ? "the next release" : a.kind === "purpose" ? "the purpose" : "what is out of scope"} (#${a.question})${a.fileProblem ? `, but ${cfg.roadmap} ${a.fileProblem}, so its section isn't there; Orchid writes it once ${cfg.roadmap} is a plain file again` : ""}.`),
            ...pieces.map((o) => `${o.piece.kind === "goal" ? `Goal "${o.piece.name}"` : `Task ${o.piece.task} "${o.piece.name}"`}: ${o.outcome === "change-asked" ? "asked for your wording" : o.outcome === "unclear" ? "asked again: the answer was not Accept, Change or Drop" : o.outcome}${o.tasks?.length ? `, with ${o.tasks.join(", ")}` : ""}${o.reason ? ` (${o.reason})` : ""}.`),
            ...(asked.length ? [`Asked about ${asked.length} more piece(s): ${asked.map((x) => `#${x.question}`).join(", ")}.`] : []),
        ];
        deps.out(lines.length ? lines.join("\n") : "Nothing answered to apply.");
    });
    stream
        .command("not-now <name>")
        .description(`Owner only: the stream can wait. Its open tasks go back to the inbox under ${NEXT_RELEASE}, the stream stops, and its branch is kept and archived as refs/archive/<branch>.`)
        .action((name) => {
        requireOwner(callerOf(deps), "stream.not-now");
        const p = ctx.open();
        const r = notNow(p.ledger, loadConfig(p.paths.root), p.paths.root, name, who().actor);
        ctx.refresh();
        deps.out(notNowText(r));
    });
}
