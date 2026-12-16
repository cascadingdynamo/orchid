import { repoRelative } from "../git/worktrees.js";
import path from "node:path";
import { callerOf, requireOwner } from "../authority/index.js";
import { allowedHosts, setHostAllowed } from "../authority/network.js";
import { Option } from "commander";
import { applyApproved, listArchiveRequests, moveToArchive, checkPaths, requestArchive } from "../archive/archive.js";
import { loadConfig } from "../config.js";
import { applyMerges, backfillTopics, decisionPairs, markDistinct, readDecisions, requestMerge } from "../docs/decisions.js";
import { projectPaths } from "../ledger/project.js";
import { decisionIndex } from "../docs/lean.js";
import { formatRecall, recall, recallShow } from "../recall/recall.js";
import { quote, sandboxProblem, setStreamSandbox, streamSandbox, wrapCommand } from "../sandbox/sandbox.js";
import { addSchedule, BUILTIN_JOBS, formatSchedules, removeSchedule, updateSchedule } from "../schedule/schedule.js";
import { takeSummary, workSummary } from "../schedule/summary.js";
import { describeWhen, nextRun, parseWhen } from "../schedule/when.js";
import { afterRetire, applyProposals, formatResidue, proposeSkill, requestRetire, residue, setSkillOverride } from "../skills/manage.js";
import { listSkills } from "../skills/skills.js";
import { LINE_BREAK } from "../text/lines.js";
/** `orchid schedule`, `archive`, `sandbox`, `skill`, `recall` and `decisions`. */
export function registerOpsCommands(program, ctx) {
    const { deps } = ctx;
    const actor = () => callerOf(deps).id;
    const config = () => loadConfig(ctx.open().paths.root);
    // ---- schedules -------------------------------------------------------------
    const schedule = program.command("schedule").description("Jobs at plain-English times: the sweep, a summary to Discord, or a message for the orchestrator.");
    schedule
        .command("add <when> <what...>")
        .description(`Add a job. <when> like "every friday at 5pm", "every night", "weekdays at 9:30", "every 6 hours". <what> is ${Object.keys(BUILTIN_JOBS).join(" or ")}, or what to tell the orchestrator.`)
        .option("--id <name>", "a short name for it")
        .addOption(new Option("--size <size>", "how much Claude usage you expect it to take (Orchid relabels it from its runs); nudges when Orchid asks first").choices(["small", "medium", "large", "extra-large"]))
        .addOption(new Option("--priority <p>", "against streams: high runs unless at the usage limit; low waits whenever usage is tight").choices(["high", "normal", "low"]))
        .action((when, what, opts) => {
        const p = ctx.open();
        const cfg = loadConfig(p.paths.root);
        const { schedule: s, parsed } = addSchedule(p.ledger, { when, what: what.join(" "), by: actor(), id: opts.id, size: opts.size, priority: opts.priority });
        const next = nextRun(parsed, Date.now(), { timeZone: cfg.timeZone });
        deps.out(`Scheduled ${s.id}: ${describeWhen(parsed)}${cfg.timeZone ? ` (${cfg.timeZone})` : ""}, first on ${new Date(next).toLocaleString("en-GB", { timeZone: cfg.timeZone })}. ${s.what in BUILTIN_JOBS ? BUILTIN_JOBS[s.what] : "The orchestrator gets the message; Orchid asks you first if usage is tight then."}`);
    });
    schedule
        .command("list", { isDefault: true })
        .description("The jobs, when each runs next, and their size (yours, or Orchid's from 5+ runs).")
        .action(() => {
        const p = ctx.open();
        deps.out(formatSchedules(p.ledger, Date.now(), loadConfig(p.paths.root).timeZone));
    });
    schedule
        .command("remove <id>")
        .description("Stop a job (it is removed from the list; its history stays in the ledger).")
        .action((id) => {
        if (!removeSchedule(ctx.open().ledger, id, actor()))
            throw new Error(`No schedule ${id}.`);
        deps.out(`Removed ${id}.`);
    });
    for (const [name, paused] of [["pause", true], ["resume", false]]) {
        schedule
            .command(`${name} <id>`)
            .description(`${paused ? "Pause" : "Resume"} a job.`)
            .action((id) => {
            if (!updateSchedule(ctx.open().ledger, id, { paused }))
                throw new Error(`No schedule ${id}.`);
            deps.out(`${id} ${paused ? "paused" : "resumed"}.`);
        });
    }
    schedule
        .command("set <id>")
        .description("Change a job's size or priority.")
        .addOption(new Option("--size <size>", "a starting size; Orchid relabels it from the job's runs").choices(["small", "medium", "large", "extra-large"]))
        .addOption(new Option("--priority <p>").choices(["high", "normal", "low"]))
        .action((id, opts) => {
        const sizing = opts.size ? { size: opts.size, sizeBy: "owner" } : {};
        const s = updateSchedule(ctx.open().ledger, id, { ...sizing, ...(opts.priority ? { priority: opts.priority } : {}) });
        if (!s)
            throw new Error(`No schedule ${id}.`);
        deps.out(`${id}: ${s.size ?? "medium"}, ${s.priority ?? "normal"} priority.`);
    });
    schedule
        .command("try <when>")
        .description("How Orchid reads a time, and its next three runs, without adding anything.")
        .action((when) => {
        const cfg = config();
        const w = parseWhen(when);
        let t = Date.now();
        const next = [];
        for (let i = 0; i < 3; i++) {
            t = nextRun(w, t, { timeZone: cfg.timeZone, last: w.kind === "interval" ? t : undefined });
            next.push(new Date(t).toLocaleString("en-GB", { timeZone: cfg.timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
        }
        deps.out(`${describeWhen(w)}: ${next.join("; ")}`);
    });
    schedule
        .command("summary")
        .description("Print the work summary the summary job posts (since the last one).")
        .option("--days <n>", "the last n days instead, without marking it sent", (v) => Number(v))
        .action((opts) => {
        const p = ctx.open();
        const now = Date.now();
        const where = { root: p.paths.root, config: loadConfig(p.paths.root) };
        deps.out(opts.days ? workSummary(p.ledger, now - opts.days * 86_400_000, now, where) : takeSummary(p.ledger, now, where));
    });
    // ---- network ---------------------------------------------------------------
    const network = program.command("network").description("The hosts agents' commands may reach, on top of the project's package registry.");
    network
        .command("list", { isDefault: true })
        .description("The hosts the owner allowed one by one.")
        .action(() => {
        const hosts = allowedHosts(ctx.open().ledger);
        deps.out(hosts.length ? hosts.join("\n") : "The owner has allowed no other host.");
    });
    network
        .command("allow <host>")
        .description("Let agents' commands reach one exact host, at once. Owner only: agents ask with an action question.")
        .action((host) => {
        const added = setHostAllowed(ctx.open().ledger, callerOf(deps), host, true);
        deps.out(added ? `Agents' commands may now reach ${host}. A worker that is running can try again at once.` : `Agents' commands may already reach ${host}.`);
    });
    network
        .command("remove <host>")
        .description("Take back a host you allowed. Owner only.")
        .action((host) => {
        const removed = setHostAllowed(ctx.open().ledger, callerOf(deps), host, false);
        deps.out(removed ? `Took back ${host}.` : `${host} was not on the list.`);
    });
    // ---- archive -----------------------------------------------------------------
    const archive = program.command("archive").description("Orchid deletes nothing: files move to .archive/ once the owner approves.");
    archive
        .command("request <paths...>", { isDefault: true })
        .description("Ask the owner to archive these files or folders. They move to .archive/<date>/ when approved.")
        .requiredOption("--reason <text>", "why they should go")
        .option("--now", "owner only: archive now (your own command is the approval)")
        .action((paths, opts) => {
        const p = ctx.open();
        if (opts.now) {
            requireOwner(callerOf(deps), "archive.now");
            const to = moveToArchive(p.paths.root, checkPaths(p.paths.root, paths), { reason: opts.reason, by: actor() });
            p.ledger.logEvent("archive.done", { paths, to, kind: "file" }, actor());
            return deps.out(`Moved to ${to}/ (see ARCHIVED.md there). Commit the move.`);
        }
        const r = requestArchive(p.ledger, p.paths.root, { paths, reason: opts.reason, by: actor() });
        deps.out(`Asked the owner (question #${r.question}). Nothing moves until they approve.`);
    });
    archive
        .command("list")
        .description("Archive requests and what became of them.")
        .action(() => {
        const rows = listArchiveRequests(ctx.open().ledger);
        deps.out(rows.length ? rows.map((r) => `${r.id} [${r.status}] ${r.paths.join(", ") || r.kind}: ${r.reason}${r.archived_to ? ` -> ${r.archived_to}` : ""}${r.blocked ? ` (blocked: ${r.blocked})` : ""}`).join("\n") : "No archive requests.");
    });
    archive
        .command("apply")
        .description("Carry out approved requests now (the daemon does this every minute).")
        .action(() => {
        const p = ctx.open();
        const done = applyApproved(p.ledger, p.paths.root, { after: (x) => afterRetire(p.ledger, p.paths.root, x, actor()), by: actor() });
        deps.out(done.length ? done.map((r) => (r.status === "blocked" ? `Did not archive ${r.paths.join(", ") || r.kind}: ${r.blocked}` : `Archived ${r.paths.join(", ") || r.kind} to ${r.archived_to}.`)).join("\n") : "Nothing approved to archive.");
    });
    // ---- sandboxes -----------------------------------------------------------------
    const sandbox = program.command("sandbox").description("Run a stream's commands in Docker or on an SSH host (`sandboxes` in orchid.config.json).");
    sandbox
        .command("set <stream> <name>")
        .description('Give a stream a sandbox by name, "off" to run it here, or "default" for the project\'s.')
        .action((stream, name) => {
        requireOwner(callerOf(deps), "sandbox");
        const p = ctx.open();
        if (!p.ledger.getStream(stream))
            throw new Error(`No stream ${stream}.`);
        setStreamSandbox(p.ledger, loadConfig(p.paths.root), stream, name);
        deps.out(`${stream}: ${name === "off" ? "runs here" : name === "default" ? "uses the project's default" : `runs its commands in ${name}`}.`);
    });
    sandbox
        .command("list", { isDefault: true })
        .description("The sandboxes, and which streams use them.")
        .action(() => {
        const p = ctx.open();
        const cfg = loadConfig(p.paths.root);
        const defs = Object.entries(cfg.sandboxes ?? {}).map(([n, s]) => `${n}: ${s.kind === "docker" ? `docker ${s.image}` : `ssh ${s.host}:${s.path}`}${n === cfg.sandbox ? " (default)" : ""}${sandboxProblem(n, s) ? ` · ${sandboxProblem(n, s)}` : ""}`);
        const streams = p.ledger.listStreams().map((s) => `${s.id}: ${streamSandbox(p.ledger, cfg, s.id)?.name ?? "here"}`);
        deps.out([...(defs.length ? defs : ["No sandboxes defined: add `sandboxes` to orchid.config.json."]), ...(streams.length ? ["", ...streams] : [])].join("\n"));
    });
    sandbox
        .command("show <name> <command...>")
        .description("The command Orchid would run instead, for checking a sandbox by hand.")
        .action((name, command) => {
        const cfg = config();
        const s = cfg.sandboxes?.[name];
        const problem = sandboxProblem(name, s);
        if (problem)
            throw new Error(problem);
        deps.out(wrapCommand(s, command.map((c) => (/\s/.test(c) ? quote(c) : c)).join(" "), { cwd: deps.cwd, worktree: deps.cwd, repo: ctx.open().paths.root }));
    });
    // ---- skills -------------------------------------------------------------------
    const skill = program.command("skill").description("Manage the project's skills: propose, retire (to the archive), turn off or on.");
    const report = (root) => listSkills({ root, home: deps.env.HOME, required: loadConfig(root).requiredPlugins });
    skill
        .command("propose <name>")
        .description(`Ask the owner to add the draft at .orchid/skills/drafts/<name>/SKILL.md. Names start orchid-; extend a skill when one fits.`)
        .option("--extends <skill>", "the project skill this draft updates")
        .option("--none-fits <why>", "for a new skill: why no existing skill fits")
        .action((name, opts) => {
        const p = ctx.open();
        const r = proposeSkill(p.ledger, p.paths.root, report(p.paths.root), { name, extends: opts.extends, noneFits: opts.noneFits, by: actor(), cap: loadConfig(p.paths.root).skills.cap });
        deps.out(`Proposed ${r.extends ? `an update to ${r.extends}` : name} (question #${r.question}). It is added only when the owner approves.`);
    });
    skill
        .command("retire <name>")
        .description("Ask the owner to retire a project skill or a plugin: the skill and what it left behind move to .archive/; a plugin is turned off for the project.")
        .requiredOption("--reason <text>", "why")
        .action((name, opts) => {
        const p = ctx.open();
        const { request, residue: res } = requestRetire(p.ledger, p.paths.root, report(p.paths.root), { name, reason: opts.reason, by: actor() });
        deps.out(`Asked the owner (question #${request.question}).\n${formatResidue(res)}`);
    });
    skill
        .command("merge <from> <into>")
        .description("Fold one project skill into another: propose the merged <into> first (skill propose --extends), then this asks to retire <from>.")
        .action((from, into) => {
        const p = ctx.open();
        const { request } = requestRetire(p.ledger, p.paths.root, report(p.paths.root), { name: from, reason: `merged into ${into}`, by: actor() });
        deps.out(`Asked the owner to retire ${from} into ${into} (question #${request.question}).`);
    });
    skill
        .command("residue <name>")
        .description("What a skill left in the project: files, mentions in docs, settings.")
        .action((name) => {
        const p = ctx.open();
        const r = report(p.paths.root);
        const s = r.skills.find((x) => x.name === name);
        const plugin = r.plugins.find((x) => x.id === name || x.id.split("@")[0] === name)?.id ?? s?.plugin;
        deps.out(formatResidue(residue(p.ledger, p.paths.root, { name, plugin, dir: s?.source === "project" ? repoRelative(p.paths.root, path.dirname(s.path)) : undefined })));
    });
    for (const [cmd, value] of [["disable", "off"], ["enable", "on"]]) {
        skill
            .command(`${cmd} <name>`)
            .description(`Turn one skill ${value} for this project (skillOverrides in .claude/settings.local.json; plugin skills go by their plugin).`)
            .action((name) => {
            requireOwner(callerOf(deps), "skills.toggle");
            setSkillOverride(ctx.open().paths.root, name, value);
            deps.out(`${name} is ${value} for this project. A session started from now on sees it.`);
        });
    }
    skill
        .command("apply")
        .description("Add the skills the owner approved now (the daemon does this every minute).")
        .action(() => {
        const p = ctx.open();
        const done = applyProposals(p.ledger, p.paths.root, new Date(), actor());
        deps.out(done.length ? done.map((x) => `Added ${x.extends ?? x.name}.`).join("\n") : "No approved proposals.");
    });
    // ---- recall -------------------------------------------------------------------------
    program
        .command("recall [topic...]")
        .description("What the project already knows about a topic: tasks and specs, the owner's answers, reasons given past warnings, runs, checkpoints, stream notes and active decisions. Short entries, each with where to read more.")
        .option("--max <n>", "how many entries (default 8)", (v) => Number(v))
        .option("--source <kinds>", "only these: decision,task,spec,answer,reason,run,checkpoint,stream", (v) => v.split(","))
        .option("--show <source:ref>", "print one entry in full, e.g. answer:#12")
        .option("--json", "print JSON")
        .action((topic, opts) => {
        const p = ctx.open();
        const cfg = loadConfig(p.paths.root);
        if (opts.show) {
            const text = recallShow(p.ledger, cfg, p.paths.root, p.paths.dir, opts.show);
            if (!text)
                throw new Error(`Nothing at ${opts.show}.`);
            return deps.out(text);
        }
        if (!topic.length)
            throw new Error("Say what to recall: orchid recall <topic>.");
        const entries = recall(p.ledger, cfg, p.paths.root, p.paths.dir, topic.join(" "), { max: opts.max, sources: opts.source });
        if (opts.json)
            return ctx.json(entries);
        deps.out(formatRecall(entries, topic.join(" ")));
    });
    // ---- decisions ---------------------------------------------------------------------
    const decisions = program.command("decisions").description("Decisions as data: find duplicates and conflicts, merge with the owner's approval.");
    decisions
        .command("check", { isDefault: true })
        .description("Pairs to look at: active decisions on one topic (always), and ones with much the same text.")
        .option("--threshold <n>", "how similar counts as a likely duplicate (0-1, default 0.55)", (v) => Number(v))
        .action((opts) => {
        const cfg = config();
        const pairs = decisionPairs(readDecisions(ctx.open().paths.root, cfg.docs), opts.threshold);
        if (!pairs.length)
            return deps.out("No likely duplicates or same-topic pairs among the active decisions.");
        deps.out(pairs.map((x) => `${x.why === "same-topic" ? "same topic" : `${Math.round(x.score * 100)}% similar`}: ${x.a} + ${x.b}`).join("\n") +
            "\nRead a pair with `orchid decisions pair <a> <b>`, then merge them, or mark them distinct.");
        if (pairs.some((x) => x.why === "same-topic"))
            ctx.setExit(1);
    });
    decisions
        .command("list")
        .description("Every decision in the decisions folder, oldest first: date, title, file and its one-line description. Derived from the files each time, never kept in a committed list (#329).")
        .action(() => {
        const root = projectPaths(deps.cwd, deps.env).root;
        const cfg = loadConfig(root).docs;
        deps.out(decisionIndex(root, cfg) || `No decisions in ${cfg.decisions}/ yet.`);
    });
    decisions
        .command("pair <a> <b>")
        .description("The two decisions side by side, short: what each decided, so an agent can judge only this pair.")
        .action((a, b) => {
        const all = readDecisions(ctx.open().paths.root, config().docs);
        const out = [a, b].map((n) => {
            const d = all.find((x) => x.name === n.replace(/\.md$/, ""));
            if (!d)
                throw new Error(`No decision ${n}.`);
            return `## ${d.name}\ntopic: ${d.topic ?? "-"} · status: ${d.status}${d.areas.length ? ` · areas: ${d.areas.join(", ")}` : ""}\n${d.description ?? ""}\n\n${d.body.trim().split(LINE_BREAK).slice(0, 40).join("\n")}`;
        });
        deps.out(`${out.join("\n\n")}\n\nJudge: the same decision (merge), in conflict (merge into one that says which holds, or ask the owner), or distinct (orchid decisions distinct ${a} ${b}).`);
    });
    decisions
        .command("distinct <a> <b>")
        .description("Record that two decisions were checked and are not duplicates, so the pair stops being flagged.")
        .action((a, b) => {
        const p = ctx.open();
        markDistinct(p.paths.root, loadConfig(p.paths.root).docs, a.replace(/\.md$/, ""), b.replace(/\.md$/, ""));
        p.ledger.logEvent("decision.distinct", { a, b }, actor());
        deps.out(`Marked ${a} and ${b} distinct. Commit the change.`);
    });
    decisions
        .command("merge <names...>")
        .description("Ask the owner to replace these decisions with the merged draft. When approved, the draft becomes the decision and the old ones are marked superseded and archived.")
        .requiredOption("--draft <file>", "the merged decision (frontmatter description and topic; # Title; the body), e.g. .orchid/decisions/drafts/x.md")
        .action((names, opts) => {
        const p = ctx.open();
        const r = requestMerge(p.ledger, p.paths.root, loadConfig(p.paths.root).docs, { draft: opts.draft, supersedes: names.map((n) => n.replace(/\.md$/, "")), by: actor() });
        deps.out(`Asked the owner (question #${r.question}). Nothing changes until they approve.`);
    });
    decisions
        .command("apply")
        .description("Carry out approved merges now (the daemon does this every minute).")
        .action(() => {
        const p = ctx.open();
        const done = applyMerges(p.ledger, p.paths.root, loadConfig(p.paths.root).docs, new Date(), actor());
        deps.out(done.length ? done.map((m) => `Merged ${m.supersedes.join(", ")} into ${m.file}.`).join("\n") : "No approved merges.");
    });
    decisions
        .command("backfill")
        .description("Give decisions written before topics existed a first topic and status (from the title). Review the topics after.")
        .action(() => {
        const p = ctx.open();
        const changed = backfillTopics(p.paths.root, loadConfig(p.paths.root).docs);
        deps.out(changed.length ? `Added topic and status to ${changed.length} decision(s). Check the topics: decisions on the same question should share one.` : "Every decision has a topic and status.");
    });
}
