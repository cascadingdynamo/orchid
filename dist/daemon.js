import { billingKind } from "./supervisor/auth.js";
import { SetupProblem } from "./setup/setup-problem.js";
import { forgeProblem, projectForge, requireForge } from "./forge/forge.js";
import { verifiedBase } from "./authority/real-base.js";
import { baseOf, releaseGates, remoteOf } from "./streams/merge.js";
import { landReady } from "./streams/land.js";
import { LAND_PASS_MS, landPassDone } from "./streams/pressure.js";
import { bringBackStreams } from "./streams/bring-back.js";
import { ledgerRecorder, liveBranches, openPrBranches, orchidBranches, tidyBranches } from "./git/branches.js";
import { formatSweep, runSweep, sweepDue } from "./maintenance/sweep.js";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CONFIG_FILE, loadConfig, projectBase } from "./config.js";
import { baseBranchProblem, baseMoved, baseNotice, describeBase, holdBase, keepBase, releaseHeldBase } from "./git/base-branch.js";
import { ControlBot, DEFAULT_CHANNELS } from "./discord/control.js";
import { DiscordProjects } from "./discord/projects.js";
import { mainRepoRoot } from "./git/worktrees.js";
import { Project, projectPaths } from "./ledger/project.js";
import { PidSessionProbe } from "./ledger/reconcile.js";
import { clearSupervisorLock, ensureSupervisorLock, forgetAllSessions, OWNER, OWNER_LABEL_VAR, SESSION_KEY_VAR, writeSupervisorLock } from "./authority/index.js";
import { ownerInteraction } from "./authority/applied.js";
import { agentSocketPath, serveAgents, SOCKET_VAR } from "./daemon/rpc.js";
import { agentCliHandler } from "./daemon/agent-call.js";
import { holdOpen } from "./daemon/keep-alive.js";
import { makeProcessGitSafe } from "./git/safe.js";
import { ownerGlobalConfig } from "./git/daemon-git.js";
import { OwnerWatch } from "./authority/watch.js";
import { enterIdle, fixesAllowed } from "./actors/index.js";
import { checkRoadmapDone, roadmapDoneLine } from "./streams/roadmap-done.js";
import { plainTimestamps, Supervisor } from "./supervisor/supervisor.js";
import { formatRecordResult, recordOptions, syncGitHub } from "./github/record.js";
import { checkForUpdate, installIdentity, orchidRoot, planInstallUpdate, realShell, shellGit, writeUpdateState } from "./update/update.js";
import { currentUpdateRecord } from "./update/record.js";
import { approvedUpdate, offerUpdate } from "./update/offer.js";
import { blockingDocFindings, checkDocs } from "./docs/docs.js";
import { accountFor } from "./streams/account.js";
import { reportClaim } from "./streams/next.js";
import { approvedProposals, proposeReleases, settleProposal } from "./release/propose.js";
import { runRelease } from "./release/release.js";
import { completeReleases, pendingReleases } from "./release/through-pr.js";
import { applyApproved } from "./archive/archive.js";
import { applyIntent, sectionFiles, writePendingSections } from "./direction/intent.js";
import { notRegularFile, PROJECT_FILE_MAX, readRegularFile } from "./fs/regular-file.js";
import { applyPieces, askPieces } from "./direction/plan-pieces.js";
import { applyMerges } from "./docs/decisions.js";
import { recordJobUsage, SIZES, tick } from "./schedule/schedule.js";
import { takeSummary } from "./schedule/summary.js";
import { afterRetire, applyProposals, suggestRetirements } from "./skills/manage.js";
import { listSkills } from "./skills/skills.js";
import { recall } from "./recall/recall.js";
import { staleReading, usageBudget, usageReadings, WINDOW_MS } from "./streams/usage.js";
import { warnAhead } from "./schedule/forecast.js";
import { weekPerSession } from "./streams/ratio.js";
import { hoursAt } from "./actors/hours.js";
import { actorRuns, idleAfter, trace, workingHours } from "./actors/index.js";
import { everyTick } from "./db/ticks.js";
import { spikeBranches } from "./streams/spike.js";
import { openQuestionsBlock, questionBlock, START_NO_DISCORD } from "./ledger/answer-how.js";
import { LineSink, sayTo, stdoutLine } from "./output/sink.js";
import { setProcessSink } from "./output/report.js";
import { roadmapPath } from "./authority/owner-files.js";
/**
 * Read the projects file: a JSON list of { name, root, channels?, supervise? }.
 * Relative roots resolve against the file's folder.
 */
export function loadProjects(file) {
    // A projects file that is missing or wrong is the owner's to fix: a setup problem, never restarted (#489).
    if (!existsSync(file))
        throw new SetupProblem(`No projects file at ${file}`);
    let text;
    try {
        // Only a regular file (#514): a named pipe or folder at the name is refused, never waited on.
        text = readRegularFile(file, PROJECT_FILE_MAX);
    }
    catch (err) {
        throw new SetupProblem(`${file} can't be read: ${err.message}`);
    }
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch (err) {
        throw new SetupProblem(`${file} is not valid JSON: ${err.message}`);
    }
    if (!Array.isArray(raw) || raw.length === 0)
        throw new SetupProblem(`${file} must hold a non-empty JSON list of projects`);
    const seen = new Set();
    return raw.map((p, i) => {
        if (!p?.name || !p?.root)
            throw new SetupProblem(`Project ${i + 1} in ${file} needs a name and a root`);
        if (seen.has(p.name))
            throw new SetupProblem(`Project name ${p.name} appears twice in ${file}`);
        seen.add(p.name);
        const root = p.root.startsWith("~/") ? path.join(homedir(), p.root.slice(2)) : p.root;
        return { ...p, root: mainRepoRoot(path.resolve(path.dirname(file), root)) };
    });
}
/** Channel names prefixed with project `name`'s slug (`app-inbox`), for several projects on one server. */
export function prefixedChannels(name) {
    const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    return Object.fromEntries(Object.entries(DEFAULT_CHANNELS).map(([k, v]) => [k, `${slug}-${v}`]));
}
/**
 * Run supervisors and Discord bots for one or more projects in one process.
 * With one project the channels keep their plain names (#inbox and so on); with
 * several, each project defaults to prefixed names (#myapp-inbox and so on).
 */
/** The trace line for an applied intent answer. */
/** The same, when the roadmap file could not be written. */
const INTENT_KEPT = {
    purpose: "Set the purpose from your answer",
    release: "Kept your answer about the next release for the plan",
    "out-of-scope": "Kept your answer about what is out of scope",
};
const INTENT_DONE = {
    purpose: "Set the purpose from your answer; ROADMAP.md has it at the top",
    release: "Kept your answer about the next release for the plan",
    "out-of-scope": "Kept your answer about what is out of scope",
};
/**
 * Why a project can't start (#514): its config does not load (a ConfigError for a folder or a
 * named pipe at orchid.config.json), or its roadmap or TODO.md is not a regular file (a
 * SetupProblem). Undefined when it can.
 */
function projectFilesProblem(root) {
    let config;
    try {
        config = loadConfig(root);
    }
    catch (err) {
        return err;
    }
    for (const { file: f, full } of sectionFiles(root, config.roadmap)) {
        const kind = notRegularFile(full);
        if (kind)
            return new SetupProblem(`${f} is ${kind}, not a file. Orchid reads the roadmap only from a regular file: move it out of the way and put the file back, then start Orchid again.`);
    }
    return undefined;
}
export async function startDaemon(options) {
    /**
     * Everything the daemon says is a typed event (#544 slice 2, design §2.3): what it is decides
     * where it goes, in the sink (src/output/sink.ts). Every sink makes agent text safe for a terminal
     * (terminalSafe): no control character, nothing starting like an owner line. Only question blocks,
     * which Orchid builds itself from safe parts (answer-how.ts), are printed as they are. A line that
     * needs the owner is marked with NEEDS_YOU where the terminal is the owner's interface (no Discord):
     * the watch's findings here, the supervisor's alerts by their kind (ALERT_KINDS), questions by
     * their blocks (#495, #503).
     */
    const sink = options.sink ?? new LineSink(options.log ?? stdoutLine, { mark: !options.chat, detail: options.detail });
    // Modules with no `say` of their own (Discord's handlers, timers, workers) report here too; put back when the daemon stops.
    const otherSink = setProcessSink(sink);
    let sinkInstalled = true;
    const restoreSink = () => {
        if (sinkInstalled)
            setProcessSink(otherSink);
        sinkInstalled = false;
    };
    /** What the daemon says about one project; `machine` for the whole machine. */
    const at = (name) => sayTo(sink, name);
    const machine = sayTo(sink);
    const multi = options.projects.length > 1;
    const running = [];
    // Recurring work. Each stops itself once the ledger it touches is closed; stop() clears them all
    // before any ledger closes (src/db/ticks.ts, #178).
    const timers = [];
    let stopping = false;
    const live = () => !stopping;
    /**
     * A timer or timed pass that failed (not a closed ledger): each failure goes to the log, and the
     * work keeps running. The third failure of the same work is said to the owner, once (design §2.1).
     */
    const failures = new Map();
    const failed = (project, what, err) => {
        const message = err instanceof Error ? err.message : String(err);
        const say = project ? at(project) : machine;
        say.diag(`${what} failed: ${message}`, { severity: "error" });
        const key = `${project ?? ""}\u0000${what}`;
        const n = (failures.get(key) ?? 0) + 1;
        failures.set(key, n);
        if (n === 3)
            say.alert(`${what} has failed 3 times; the last error: ${message}. Orchid keeps trying.`, { severity: "warning" });
    };
    const onError = (label) => (err) => failed(undefined, label, err);
    /** Per project, the config problem last said, so a config that stays broken is said once, not every pass (#514). */
    const configTold = new Map();
    /** Projects whose broken config was said to hold something (a requested update), said once too. */
    const holdTold = new Set();
    /**
     * A project's config for one pass, read again each time so edits apply without a restart;
     * undefined when it does not load (bad JSON, a folder, a named pipe an agent made), and the pass
     * skips the project. Its problem is logged and sent to the owner once, until the config loads
     * again, which is said once too. `hold` names what waits on it (a requested update): added to
     * the problem's notice, or said once on its own when the problem was already said.
     */
    const configOf = (r, o = {}) => {
        const say = (text) => {
            at(r.entry.name).alert(text, { severity: "warning" });
            void r.bot?.alert(text);
        };
        try {
            const cfg = loadConfig(r.project.paths.root);
            holdTold.delete(r.entry.name);
            if (configTold.delete(r.entry.name))
                say(`${CONFIG_FILE} loads again: Orchid's timed jobs run for this project again.`);
            return cfg;
        }
        catch (err) {
            const problem = `Orchid's timed jobs are skipping this project: ${err.message}`;
            const hold = o.hold && !holdTold.has(r.entry.name) ? o.hold : undefined;
            if (hold)
                holdTold.add(r.entry.name);
            if (configTold.get(r.entry.name) !== problem) {
                configTold.set(r.entry.name, problem);
                say(hold ? `${problem} ${hold}` : problem);
            }
            else if (hold)
                say(hold);
            return undefined;
        }
    };
    /**
     * Say a line and leave it as the actor's trace (src/actors/registry.ts). Activity, except a line
     * that carries out the owner's answer (`yes`) or that Discord posts in #alerts too (`alert`): the
     * owner sees those, so an answer never goes unacknowledged (#495).
     */
    const act = (r, name, line, o) => {
        if (o?.yes || o?.alert)
            at(r.entry.name).alert(line);
        else
            at(r.entry.name).activity(line);
        trace(r.project.ledger, name, line, { yes: o?.yes, to: o?.to });
    };
    // The account database shared by the machine's projects, resolved once from the daemon's own
    // environment: its timers use this handle, and each supervisor is told the same file (#216).
    const accountDb = { ...process.env, ...options.env }.ORCHID_ACCOUNT_DB;
    const account = accountFor(options);
    const discordProjects = options.chat ? (options.discordProjects ?? (accountDb ? new DiscordProjects(accountDb) : undefined)) : undefined;
    // Git this process runs (status, diffs, landing, pushes) runs no hooks or monitors from a worktree.
    makeProcessGitSafe(ownerGlobalConfig());
    const checks = [];
    /** Resume advice for halts, on the surface the owner uses. */
    const resumeHow = options.chat ? "send /orchid resume" : "restart orchid supervise";
    const startCommand = options.startCommand ?? START_NO_DISCORD;
    /** Without Discord: per project, the last ledger event whose question the terminal has shown. */
    const told = new Map();
    /** The project whose start is under way, with what of it has started: stopped with the rest when the start fails. */
    let starting;
    /**
     * Stop each project's supervisor, bot, watch and socket, clear its lock and close its ledger: the
     * daemon's stop, and a failed start's (#489: a start that failed left a socket and timers
     * running, so the process never exited, and the lock named a dead pid).
     */
    const stopProjects = async (list, failed) => {
        stopping = true;
        // After a failed start, nothing here may replace the error that stopped it, or skip a project.
        const quietly = async (what) => {
            try {
                await what();
            }
            catch (err) {
                if (!failed)
                    throw err;
            }
        };
        for (const t of timers)
            t.stop();
        for (const r of list) {
            await quietly(() => r.supervisor?.stop());
            await quietly(() => r.bot?.stop());
            await quietly(() => r.watch?.stop());
            await quietly(() => r.agents?.close());
            if (r.supervisor || failed)
                await quietly(() => clearSupervisorLock(r.project.paths.dir));
            if (failed)
                await quietly(() => r.project.ledger.isOpen && r.project.ledger.logEvent("orchid.start_failed", { error: failed }, "supervisor"));
            releaseHeldBase(r.entry.root);
            await quietly(() => r.project.close());
        }
        if (multi)
            await quietly(() => options.chat?.client.disconnect());
        // A record the daemon opened itself is closed with it; one passed in belongs to the caller.
        if (discordProjects && !options.discordProjects)
            await quietly(() => discordProjects.close());
    };
    const skipped = new Set();
    try {
        // The base branch, resolved once here before anything starts (#497): a config naming a branch the
        // repository doesn't have stops Orchid with what to change, never a guess or a rename.
        // The answer is kept (.orchid/base-branch.json) and held for this process and its sessions: nothing
        // resolves it again until Orchid restarts. In a multi-project daemon a project with a problem is
        // left out with its message; the others start. Inside the try: a throw here is torn down like any
        // failed start, every held base let go.
        for (const entry of options.projects) {
            // First (#514): a config or roadmap that is a folder or a named pipe (or a config that does
            // not load) is the owner's to fix, said now rather than as a hang or a failed start later.
            const unreadable = projectFilesProblem(entry.root);
            if (unreadable && !multi)
                throw unreadable;
            if (unreadable) {
                at(entry.name).alert(`Not started: ${unreadable.message}`, { severity: "error" });
                skipped.add(entry.root);
                continue;
            }
            if (entry.supervise === false)
                continue;
            const base = projectBase(entry.root);
            const problem = baseBranchProblem(entry.root, base);
            if (problem && !multi)
                throw new SetupProblem(problem);
            if (problem) {
                at(entry.name).alert(`Not started: ${problem}`, { severity: "error" });
                skipped.add(entry.root);
                continue;
            }
            for (const line of [baseMoved(entry.root, base), baseNotice(base)])
                if (line)
                    at(entry.name).lifecycle(line, { severity: "notice" });
            mkdirSync(path.join(entry.root, ".orchid"), { recursive: true });
            keepBase(entry.root, base);
            holdBase(entry.root, base.branch);
        }
        for (const [i, entry] of options.projects.entries()) {
            if (skipped.has(entry.root))
                continue;
            const project = new Project(projectPaths(entry.root, { ORCHID_ROOT: entry.root }), new PidSessionProbe(), { actor: "supervisor" });
            starting = { entry, project };
            // No session of an earlier daemon runs under this one: their records name no one (src/authority/session-record.ts).
            const forgotten = forgetAllSessions(project.ledger);
            if (forgotten)
                at(entry.name).diag(`Forgot ${forgotten} session record(s) from an earlier start.`);
            const config = loadConfig(project.paths.root);
            if (entry.supervise !== false)
                at(entry.name).lifecycle(describeBase(projectBase(project.paths.root)));
            // Agents' orchid commands come here, over a socket only the owner's user can reach; their
            // sandbox keeps them from the ledger and the owner's logins (src/daemon/rpc.ts). Workers have
            // sockets of their own, so every call on this one is the orchestrator session the supervisor
            // runs now; with none running, a nameless worker's.
            let agents;
            // `orchid agent start` reaches the supervisor made below; a worker's own socket has no way to start workers (#106).
            let starts;
            const workers = { start: (req) => (starts ? starts.startWorker(req) : Promise.reject(new Error("Orchid's supervisor is not running for this project."))) };
            const agentLog = (t) => at(entry.name).diag(t, { severity: "error" });
            if (entry.supervise !== false) {
                try {
                    agents = await serveAgents(agentSocketPath(project.paths.root), agentCliHandler(project.paths.root, { ...options.agentCli, workers }), { log: agentLog, bound: () => starts?.orchestratorCaller() });
                }
                catch (err) {
                    at(entry.name).alert(`Agents' orchid commands cannot reach the daemon: ${err.message}`, { severity: "error" });
                }
            }
            const supervisor = entry.supervise === false
                ? undefined
                : new Supervisor({
                    project,
                    config,
                    runner: options.runner,
                    claudeExecutable: config.claudePath ?? options.claudeExecutable,
                    env: { ...(agents ? { [SOCKET_VAR]: agents.path } : {}), ...(accountDb ? { ORCHID_ACCOUNT_DB: accountDb } : {}) },
                    terminal: !options.chat,
                    billing: billingKind(config, options.login, process.env),
                    serveWorker: (socket, bound) => serveAgents(socket, agentCliHandler(project.paths.root, options.agentCli), { log: agentLog, bound }),
                });
            starts = supervisor;
            starting.agents = agents;
            starting.supervisor = supervisor;
            let bot;
            if (options.chat) {
                // The bot finds its channels by saved id, and creates or recreates what is missing, with
                // the environment the owner started Orchid with (an agent cannot, without the token).
                bot = new ControlBot(options.chat.client, {
                    ownerId: options.chat.ownerId,
                    project,
                    supervisor,
                    notifier: options.notifier,
                    channels: entry.channels ?? (multi ? prefixedChannels(entry.name) : undefined),
                    label: multi ? entry.name : undefined,
                    pollMs: options.pollMs,
                    shared: multi ? { registerCommands: i === 0 } : undefined,
                    category: entry.category,
                    peers: multi ? () => running.flatMap((r) => (r.bot ? [r.bot] : [])) : undefined,
                    // A confirmed `orchid pause|resume` changed the stored pause: the supervisor follows now (#120).
                    runOwnerCommand: async (argv) => {
                        const result = await runAsOwner(project.paths.root, argv);
                        await supervisor?.noticePause();
                        return result;
                    },
                    projects: discordProjects,
                });
                starting.bot = bot;
                await bot.start();
                const setup = bot.setup;
                const said = at(entry.name);
                if (setup?.created.length)
                    said.diag(`Discord: created ${setup.created.join(", ")}.`);
                if (setup?.recreated.length)
                    said.diag(`Discord: ${setup.recreated.join(", ")} had been deleted; made again.`);
                if (setup?.moved.length)
                    said.diag(`Discord: moved ${setup.moved.join(", ")} into the category.`);
                for (const f of setup?.failed ?? [])
                    said.diag(`Discord: could not set up ${f.name}: ${f.error}`, { severity: "warning" });
                said.diag(`Discord bot ready${options.chat.client.botName?.() ? ` as ${options.chat.client.botName()}` : ""}.`);
            }
            let watch;
            if (supervisor) {
                // While agents run here, owner authority comes from Discord (docs/guide/authority.md): the
                // lock tells the CLI so, and the watch puts back owner writes the daemon did not make.
                const lock = writeSupervisorLock(project.paths.dir, { discord: !!bot });
                watch = new OwnerWatch(project.ledger, project.paths.root, { remote: remoteOf(config), base: baseOf(config) });
                starting.watch = watch;
                watch.start();
                const w = watch;
                // What the watch says needs the owner: an owner decision put back, a tampered lock.
                const say = (t) => at(entry.name).needsYou(t);
                const check = () => {
                    // The lock says agents run here; one deleted or changed would let a shell pass for the owner.
                    const tampered = ensureSupervisorLock(project.paths.dir, lock);
                    if (tampered)
                        lockTampered(project, bot, say, tampered);
                    w.check((found) => forged(project, bot, say, found));
                };
                checks.push(check);
                if ((options.watchMs ?? 3000) > 0) {
                    timers.push(everyTick("daemon owner watch", check, options.watchMs ?? 3000, { live: () => live() && project.ledger.isOpen, onError: onError("daemon owner watch") }));
                }
            }
            if (supervisor) {
                const said = at(entry.name);
                supervisor.on({
                    alert: (t, o) => {
                        if (options.chat)
                            return said.alert(t);
                        // The terminal is the owner's interface here: what needs them is marked, routine lines stay
                        // one line with the full text in the log (#495). The kind decides the mark (ALERT_KINDS).
                        said.alert(plainTimestamps(t), { brief: o?.brief, needsYou: o?.needsYou, severity: o?.needsYou ? "warning" : "notice" });
                    },
                    // The states the owner must know are lifecycle lines; running and clearing are the log's.
                    state: (s) => (s === "halted" || s === "paused" || s === "limited" ? said.lifecycle(`state: ${s}`, { severity: "warning" }) : said.diag(`state: ${s}`)),
                });
                // Every step's text is activity, for the log (the listener's own doc: "for logs, not for
                // Discord"); a turn the owner started ends with its reply, which is the owner's.
                if (!options.chat)
                    supervisor.on({ text: (t) => said.step(`orchestrator: ${t}`), reply: (t) => said.reply(`orchestrator: ${t}`) });
                // Main's head from the forge, verified before the orchestrator's place is made from it (#89).
                if (config.github?.repo || config.forge) {
                    try {
                        const forge = options.forge ? options.forge(entry.root) : projectForge(entry.root, config);
                        if (forge)
                            await verifiedBase(entry.root, config, forge.pulls(), project.ledger);
                    }
                    catch (err) {
                        failed(entry.name, "verifying main with the forge", err);
                    }
                }
                await supervisor.start();
            }
            let sync;
            if (config.github?.dryRun) {
                at(entry.name).lifecycle("GitHub sync is in dry-run mode (github.dryRun): preview it with orchid issues sync, then set it to false.");
            }
            else if (config.github && !options.issues && !projectForge(entry.root, config)) {
                at(entry.name).lifecycle(`Issue sync is off: ${forgeProblem(entry.root, config)}.`, { severity: "warning" });
            }
            else if (config.github) {
                const source = options.issues ? options.issues(config.github.repo) : projectForge(entry.root, config).issues();
                let lastSkipped = "";
                let busy = false;
                sync = async () => {
                    if (busy)
                        return;
                    busy = true;
                    try {
                        // Re-read the config and roadmap each pass, so edits apply without a restart.
                        const cfg = configOf({ entry, project, bot });
                        if (!cfg || !actorRuns(project.ledger, cfg, "githubSync"))
                            return;
                        const r = await syncGitHub(project.ledger, cfg, source, recordOptions(project.paths.root, cfg, options.board));
                        // A step that keeps failing (no project scope, say) is logged once, not every pass.
                        const skipped = r.skipped.join("\n");
                        const changed = r.added.length + r.dropped.length + r.promoted.length + r.closed.length + r.created.length + r.closedIssues.length + r.reopened.length + r.milestones.length + r.epics.length + r.prLinks.length;
                        if (changed || skipped !== lastSkipped)
                            at(entry.name).activity(formatRecordResult(r));
                        if (changed)
                            trace(project.ledger, "githubSync", syncSummary(r));
                        lastSkipped = skipped;
                        // The sync is where closed issues and new ROADMAP tasks arrive: check whether the roadmap is done (#130).
                        const done = await checkRoadmapDone(project.ledger, cfg, project.paths.dir, project.paths.root, (n) => source.get(n, { strict: true }));
                        if (done.say)
                            at(entry.name).activity(done.say);
                        if (done.changed === "entered")
                            at(entry.name).lifecycle(roadmapDoneLine(cfg.hookCommand));
                        if (done.changed === "left")
                            at(entry.name).lifecycle("new work is queued: Idle (roadmap done) is off, and development continues.");
                        if (done.changed)
                            supervisor?.noticeIdle();
                    }
                    catch (err) {
                        failed(entry.name, "GitHub sync", err);
                    }
                    finally {
                        busy = false;
                    }
                };
                timers.push(everyTick("daemon issue sync", () => sync(), (config.github.syncMinutes ?? 5) * 60_000, { live: () => live() && project.ledger.isOpen, onError: onError("daemon issue sync") }));
                void sync();
            }
            running.push({ entry, project, supervisor, bot, syncIssues: sync, watch, agents });
            starting = undefined;
            // A halt at start runs nothing: say so, after the alert with its reason and fix (#111). That alert
            // is the event and carries the owner's mark; this is the start's state line, so it is not marked again (#503).
            const started = at(entry.name);
            if (supervisor?.state === "halted")
                started.lifecycle(`halted: nothing runs until you fix the above and ${resumeHow}.`, { severity: "warning" });
            else if (supervisor?.state === "paused")
                started.lifecycle(`paused: nothing runs until you ${options.chat ? "send /orchid resume in Discord" : "stop Orchid, run `orchid resume`, and start it again"}.`, { severity: "warning" });
            else
                started.lifecycle(`${supervisor ? "supervising" : "watching"} ${project.paths.root}`);
            // A lasting state, so the terminal says it at each start (Discord's notice is posted once, on entering).
            if (fixesAllowed(project.ledger))
                started.lifecycle(roadmapDoneLine(config.hookCommand));
            // Without Discord the terminal is where questions reach the owner: what is open, once per start,
            // and each new one as it is asked (tellOwner). Discord's inbox does both when it runs (#495).
            if (!options.chat) {
                const block = openQuestionsBlock(entry.name, project.ledger.listQuestions("open").map((q) => project.ledger.withRevision(q)), { running: !!supervisor, start: startCommand });
                if (block)
                    at(entry.name).question(block);
                told.set(project, project.ledger.lastEventId());
            }
        }
        // Live updates: announce what the last update did, and restart for a requested one at a task boundary.
        const env = options.env ?? process.env;
        let restarting = false;
        const alertAll = (text) => {
            for (const r of running) {
                at(r.entry.name).lifecycle(text);
                r.project.ledger.logEvent("orchid.update", { text }, "supervisor");
            }
            void Promise.all(running.map((r) => r.bot?.alert(text))).catch(() => undefined);
        };
        let unverified;
        const checkUpdate = async () => {
            if (restarting)
                return;
            // Only a record that still describes this install is acted on or announced; a stale one is
            // dropped, and only the process that drops it says so (#488).
            const record = currentUpdateRecord(options.shell ?? realShell, options.orchidRoot ?? orchidRoot(), env, { drop: true });
            if (record.dropped)
                alertAll(record.dropped);
            if (record.unverified !== unverified && record.unverified)
                machine.lifecycle(record.unverified, { severity: "warning" });
            unverified = record.unverified;
            const state = record.state;
            if (!state)
                return;
            // A project whose config does not load holds the restart: its switches are not known. Only an
            // update that is asked for is said to wait on it, never one that already ran.
            const waitingUpdate = state.status === "requested" && !state.pluginOnly;
            if (running.some((r) => {
                const cfg = configOf(r, waitingUpdate ? { hold: `The Orchid update waits until ${CONFIG_FILE} loads again.` } : {});
                return !cfg || !actorRuns(r.project.ledger, cfg, "updateRestart");
            }))
                return;
            if (!state.announced && ["applied", "rolled-back", "failed"].includes(state.status)) {
                writeUpdateState({ ...state, announced: true }, env);
                alertAll(state.status === "applied"
                    ? `Orchid updated to ${state.to.slice(0, 7)} (from ${state.from.slice(0, 7)}).`
                    : `The Orchid update to ${state.to.slice(0, 7)} failed and ${state.status === "rolled-back" ? `was rolled back to ${state.from.slice(0, 7)}` : "could not be rolled back; check the terminal"}: ${state.error ?? "unknown error"}`);
                return;
            }
            if (state.status !== "requested" || state.pluginOnly)
                return;
            const waiting = running.flatMap((r) => {
                const b = r.supervisor?.atRestartBoundary() ?? { ok: true };
                return b.ok ? [] : [`${r.entry.name}: ${b.reason}`];
            });
            if (waiting.length) {
                if (!state.announced) {
                    writeUpdateState({ ...state, announced: true }, env);
                    alertAll(`An Orchid update (${state.to.slice(0, 7)}) is waiting for a task boundary: ${waiting.join("; ")}.`);
                }
                return;
            }
            if (!options.onRestart) {
                if (!state.announced) {
                    writeUpdateState({ ...state, announced: true }, env);
                    alertAll("An Orchid update is ready. This Orchid was started without its keeper, so stop it and run `orchid update` then `orchid supervise`.");
                }
                return;
            }
            restarting = true;
            for (const r of running)
                trace(r.project.ledger, "updateRestart", `restarting onto Orchid ${state.to.slice(0, 7)}`);
            alertAll(`Restarting onto Orchid ${state.to.slice(0, 7)}: checkpointing the orchestrator first.`);
            for (const r of running)
                await r.supervisor?.checkpointForRestart();
            writeUpdateState({ ...state, status: "ready", projects: running.map((r) => r.project.paths.root), announced: false }, env);
            options.onRestart();
        };
        timers.push(everyTick("daemon update check", () => checkUpdate().catch((err) => failed(undefined, "update check", err)), options.updateCheckMs ?? 30_000, { live, onError: onError("daemon update check") }));
        void checkUpdate();
        // The weekly health sweep: notes in a weekly report, and inbox tasks only for bugs that keep coming back.
        const sweep = (now = Date.now()) => {
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!actorRuns(r.project.ledger, cfg, "healthSweep") || !sweepDue(r.project.ledger, cfg, now))
                        continue;
                    // Its trace stays in the ledger: the sweep posts its own weekly report in #activity (maintenance.report).
                    act(r, "healthSweep", `Weekly health sweep: ${formatSweep(runSweep(r.project.ledger, cfg, r.project.paths.root, { now })).replace(/\n/g, " ")}`);
                }
                catch (err) {
                    failed(r.entry.name, "health sweep", err);
                }
            }
        };
        // Milestone releases: a confirm question when a milestone finishes; a release only once approved.
        const releases = async (now = new Date()) => {
            const shell = options.shell ?? realShell;
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    const root = r.project.paths.root;
                    if (!actorRuns(r.project.ledger, cfg, "releases"))
                        continue;
                    for (const p of proposeReleases({ ledger: r.project.ledger, config: cfg.release, root, shell, now })) {
                        act(r, "releases", `Milestone "${p.milestone}" is complete; asked whether to release ${cfg.release.tagPrefix}${p.version} (question #${p.question}).`);
                    }
                    for (const p of approvedProposals(r.project.ledger)) {
                        const repo = cfg.github?.repo;
                        try {
                            const result = await runRelease({
                                root,
                                config: cfg.release,
                                shell,
                                now,
                                repo,
                                viaOrchid: cfg.attribution.orchid,
                                setup: cfg.worktreeSetup,
                                compare: projectForge(root, cfg)?.compareUrl,
                                publisher: options.releases ? (repo ? options.releases(repo) : undefined) : projectForge(root, cfg)?.releases(),
                                docs: () => blockingDocFindings(checkDocs(root, cfg.docs, { base: baseOf(cfg) })).map((f) => ({ file: f.file, message: f.message })),
                                ...releaseGates(root, cfg, () => {
                                    const forge = options.forge?.(root) ?? requireForge(root, cfg);
                                    return { pulls: forge.pulls(), ci: forge.ci() };
                                }),
                                ledger: r.project.ledger,
                                milestone: p.milestone,
                            });
                            const text = result.released
                                ? `Released ${result.plan.tag} for milestone "${p.milestone}". ${result.url ?? ""}`.trim()
                                : result.pr
                                    ? `Milestone "${p.milestone}": ${result.steps.at(-1) ?? ""}`
                                    : `Release for milestone "${p.milestone}" did not finish: ${result.steps.at(-1) ?? ""}`;
                            settleProposal(r.project.ledger, p.milestone, result.released ? "released" : result.pr ? "pending" : result.plan.version === "none" ? "nothing" : "failed", text);
                            act(r, "releases", text, { yes: yesTo(r.project.ledger, p.question), alert: true });
                            void r.bot?.alert(text);
                        }
                        catch (err) {
                            const text = `Release for milestone "${p.milestone}" stopped: ${err.message}`;
                            settleProposal(r.project.ledger, p.milestone, "failed", text);
                            at(r.entry.name).alert(text, { severity: "error" });
                            void r.bot?.alert(text);
                        }
                    }
                }
                catch (err) {
                    failed(r.entry.name, "release proposals", err);
                }
            }
        };
        // Each project's claim on the account's shared slots, kept fresh so a project with open
        // streams is not mistaken for a stopped one (claims expire after 15 minutes).
        const claims = () => {
            if (!account)
                return;
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!actorRuns(r.project.ledger, cfg, "accountClaims"))
                        continue;
                    reportClaim(r.project.ledger, cfg, r.project.paths.root, account);
                }
                catch (err) {
                    failed(r.entry.name, "account claim", err);
                }
            }
        };
        // Usage pacing lowers the stream cap; each change of the cap is traced, not every reading.
        const pacing = (now = Date.now()) => {
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!actorRuns(r.project.ledger, cfg, "usagePacing"))
                        continue;
                    const b = usageBudget(r.project.ledger, cfg, now, account);
                    const sig = `${b.level}:${b.cap}`;
                    if (r.project.ledger.getSetting("usage.pacing.last") === sig)
                        continue;
                    const first = r.project.ledger.getSetting("usage.pacing.last") === undefined;
                    r.project.ledger.setSetting("usage.pacing.last", sig);
                    if (first && b.level === "ok")
                        continue;
                    act(r, "usagePacing", b.level === "ok" ? `streams back to the full cap of ${cfg.maxStreams}` : `stream cap ${b.cap} of ${cfg.maxStreams}: ${b.reason ?? b.level}`);
                }
                catch (err) {
                    failed(r.entry.name, "usage pacing", err);
                }
            }
        };
        // idle.after: Idle turns on by itself once the named release tag exists.
        const idleTrigger = (now = new Date()) => {
            const shell = options.shell ?? realShell;
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!cfg.idle.after || !actorRuns(r.project.ledger, cfg, "idleTrigger"))
                        continue;
                    // 1: no such tag yet. A tag git can't read throws, and this project is tried again next pass.
                    const tag = idleAfter(r.project.ledger, cfg.idle.after, (t) => tagExists(shell, r.project.paths.root, t), now);
                    if (tag) {
                        act(r, "idleTrigger", `${tag} exists, so Orchid is idle now (idle.after)`);
                        r.supervisor?.noticeIdle();
                    }
                }
                catch (err) {
                    failed(r.entry.name, "idle trigger", err);
                }
            }
        };
        // Working hours (#415): the schedule's Idle, judged every minute from the daemon, the only
        // process whose owner-setting writes the watch trusts. A routine change goes to the ledger and the
        // orchestrator, never to Discord. A failure is said once through the alert path until a tick works.
        const hoursFailed = new Set();
        const hoursTick = (now = new Date()) => {
            for (const r of running) {
                // A config that does not load is said once by configOf; it is not a failed change of Idle.
                const cfg = configOf(r);
                if (!cfg)
                    continue;
                try {
                    if (!actorRuns(r.project.ledger, cfg, "idleTrigger"))
                        continue;
                    const change = workingHours(r.project.ledger, cfg, now);
                    hoursFailed.delete(r.entry.name);
                    if (!change)
                        continue;
                    act(r, "idleTrigger", change === "entered" ? "Outside working hours: Idle is on." : "Working hours started: Idle is off.", { to: "ledger" });
                    r.supervisor?.noticeIdle();
                }
                catch (err) {
                    if (hoursFailed.has(r.entry.name))
                        continue;
                    hoursFailed.add(r.entry.name);
                    // Said by direction, so the owner knows which way it stuck and what to send.
                    const inside = !cfg.idle.hours || hoursAt(cfg.idle.hours, now.getTime(), cfg.timeZone).inside;
                    const text = inside
                        ? `Orchid stayed idle when working hours started: ${err.message}. It tries again every minute without another alert. To work now, send /orchid resume.`
                        : `Orchid did not go idle when working hours ended: ${err.message}. It tries again every minute without another alert. To stop new work now, send /orchid idle.`;
                    at(r.entry.name).alert(text, { severity: "warning" });
                    void r.bot?.alert(text);
                }
            }
        };
        hoursTick();
        const every5 = () => {
            claims();
            pacing();
            idleTrigger();
        };
        every5();
        timers.push(everyTick("daemon claims", every5, 5 * 60_000, { live, onError: onError("daemon claims") }));
        // New Orchid releases: a confirm question, never an automatic update.
        const offerUpdates = (now = Date.now()) => {
            const first = running[0];
            if (!first)
                return;
            const shell = options.shell ?? realShell;
            const root = options.orchidRoot ?? orchidRoot();
            try {
                const cfg = configOf(first);
                if (!cfg || !actorRuns(first.project.ledger, cfg, "updateOffer"))
                    return;
                const check = checkForUpdate(shell, root, env, now);
                const q = offerUpdate(first.project.ledger, check);
                if (q)
                    act(first, "updateOffer", `Orchid ${check.latest} is available; asked whether to update (question #${q}).`);
                const tag = approvedUpdate(first.project.ledger);
                if (!tag)
                    return;
                const plan = planInstallUpdate(shell, root, tag);
                if (plan.upToDate)
                    return;
                writeUpdateState({ kind: plan.kind, root: installIdentity(plan.root), from: plan.from, to: plan.to, allowMigration: true, pluginOnly: plan.pluginOnly, requestedAt: new Date(now).toISOString(), status: "requested", announced: false }, env);
                trace(first.project.ledger, "updateOffer", `requested the update to ${tag}`, { yes: { at: new Date(now).toISOString() } });
                alertAll(`Updating Orchid to ${tag} at the next task boundary, as approved.`);
                void checkUpdate();
            }
            catch (err) {
                failed(undefined, "Orchid's update check", err);
            }
        };
        // Scheduled jobs: the owner's plain-English times. Jobs that use Claude check usage first.
        const usageView = (r, cfg, now) => {
            const b = usageBudget(r.project.ledger, cfg, now, account);
            // Reset and stale readings say nothing about what a job would cost now.
            const readings = usageReadings(r.project.ledger).filter((x) => (!x.resetsAt || x.resetsAt > now) && !staleReading(x, cfg.usage, now));
            const windows = readings.flatMap((x) => (typeof x.utilization === "number" && x.resetsAt && x.window && WINDOW_MS[x.window] ? [{ window: x.window, used: x.utilization, resetsAt: x.resetsAt, length: WINDOW_MS[x.window] }] : []));
            const top = [...windows].sort((a, c) => c.used - a.used)[0];
            return { level: b.level, reason: b.reason, used: top?.used, resetsAt: top?.resetsAt, windows };
        };
        const schedules = (now = Date.now()) => {
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!actorRuns(r.project.ledger, cfg, "schedules", "plumbing"))
                        continue;
                    // Summaries are plumbing and run in Idle; sweeps and orchestrator jobs are development and wait.
                    const held = (s) => !actorRuns(r.project.ledger, cfg, "schedules", s.what === "summary" ? "plumbing" : "development");
                    const result = tick(r.project.ledger, now, () => usageView(r, cfg, now), cfg.timeZone, held);
                    const view = usageView(r, cfg, now);
                    const { ratio } = weekPerSession(r.project.ledger);
                    for (const a of warnAhead(r.project.ledger, now, view.windows ?? [], cfg.usage.hardLimit, cfg.timeZone, ratio)) {
                        at(r.entry.name).activity(`Scheduled job ${a.risk.schedule.id} may not have the usage to run (the ${a.risk.window} limit); asked what to do (question #${a.question}).`);
                    }
                    for (const x of recordJobUsage(r.project.ledger, now, view.windows ?? [], ratio)) {
                        const up = SIZES.indexOf(x.to) > SIZES.indexOf(x.from ?? "medium");
                        const text = `Scheduled job "${x.schedule.id}" is now ${x.to} (was ${x.from}): ${up ? "its last run used more than that size" : "its last five runs all used less"}.`;
                        at(r.entry.name).alert(text);
                        void r.bot?.alert(text);
                    }
                    for (const a of result.asked)
                        at(r.entry.name).activity(`Scheduled job ${a.schedule.id}: usage is tight, asked whether to run it (question #${a.question}).`);
                    for (const s of result.skipped)
                        at(r.entry.name).activity(`Scheduled job ${s.id} skipped, as the owner chose.`);
                    for (const s of result.deferred)
                        at(r.entry.name).activity(`Scheduled job ${s.id} waits for the usage reset.`);
                    for (const s of result.run) {
                        if (s.what === "sweep")
                            act(r, "schedules", `Scheduled sweep: ${formatSweep(runSweep(r.project.ledger, cfg, r.project.paths.root, { now })).replace(/\n/g, " ")}`, { to: "ledger" });
                        else if (s.what === "summary") {
                            const text = takeSummary(r.project.ledger, now);
                            at(r.entry.name).alert(text.replace(/\n/g, " "));
                            trace(r.project.ledger, "schedules", `posted the summary "${s.id}" (set by ${s.by})`, { to: "ledger" });
                            void r.bot?.alert(text);
                        }
                        else if (r.supervisor) {
                            r.supervisor.sendFromHuman(`[Scheduled job "${s.id}", set by ${s.by} to run ${s.when}] ${s.what}`);
                            act(r, "schedules", `Scheduled job ${s.id} (set by ${s.by}) sent to the orchestrator.`);
                        }
                        else
                            at(r.entry.name).activity(`Scheduled job ${s.id} is due, but this project has no orchestrator running.`);
                    }
                }
                catch (err) {
                    failed(r.entry.name, "scheduled jobs", err);
                }
            }
        };
        // What the owner approved on Discord: archive moves, new skills, decision merges. Nothing is deleted.
        const approvals = (now = new Date()) => {
            for (const r of running) {
                try {
                    // The owner keys (the roadmap these writes go to among them) are the watch's baseline
                    // while it runs, never a config forged between its looks (src/authority/trusted-config.ts).
                    // configOf loads it through loadConfig, so that holds here too.
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    const root = r.project.paths.root;
                    const ledger = r.project.ledger;
                    if (actorRuns(ledger, cfg, "approvals")) {
                        // Logged as the approvals actor, with the owner's yes it carries out: never as "owner".
                        const by = "approvals";
                        for (const a of applyApproved(ledger, root, { after: (x) => afterRetire(ledger, root, x, by), by }, now)) {
                            if (a.status === "blocked") {
                                act(r, "approvals", `Did not archive ${a.paths.join(", ") || a.kind}: ${a.blocked}`, { yes: yesTo(ledger, a.question) });
                                continue;
                            }
                            const plugin = a.after?.disablePlugin ? ` and turned off the plugin ${a.after.disablePlugin}` : "";
                            act(r, "approvals", `Archived ${a.paths.join(", ") || a.kind} to ${a.archived_to ?? ".archive"}${plugin}`, { yes: yesTo(ledger, a.question) });
                        }
                        for (const p of applyProposals(ledger, root, now, by))
                            act(r, "approvals", `Skill ${p.extends ?? p.name} ${p.extends ? "updated" : "added"}`, { yes: yesTo(ledger, p.question) });
                        for (const m of applyMerges(ledger, root, cfg.docs, now, by))
                            act(r, "approvals", `Decisions ${m.supersedes.join(", ")} merged into ${m.file}`, { yes: yesTo(ledger, m.question) });
                        // The owner's intent and the plan's pieces (#97): one answer applies to one piece. This
                        // pass, in the daemon's own process, is where the owner's answers become owner decisions:
                        // its writes are noted for the watch (applied.ts), so it carries the owner's authority (#495).
                        for (const a of applyIntent(ledger, roadmapPath(root, cfg), OWNER, by, now)) {
                            if (!a.fileProblem) {
                                act(r, "approvals", `${INTENT_DONE[a.kind]} (#${a.question})`, { alert: true });
                                continue;
                            }
                            // Applied in the ledger, once; the section follows once the file is plain again (told once, not every minute).
                            const text = `${INTENT_KEPT[a.kind]} (#${a.question}), but ${cfg.roadmap} ${a.fileProblem}, so its section isn't there. Once ${cfg.roadmap} is a plain file again, Orchid writes the missing section into it on its next pass, within a minute, and changes nothing else in it.`;
                            act(r, "approvals", text, { alert: true });
                            void r.bot?.alert(text);
                        }
                        for (const kind of writePendingSections(ledger, roadmapPath(root, cfg)))
                            act(r, "approvals", `Wrote ${kind === "purpose" ? "the purpose" : "what is out of scope"} into ${cfg.roadmap}, now that it is a plain file again`);
                        for (const o of applyPieces(ledger, { orchidDir: r.project.paths.dir, root, roadmap: cfg.roadmap }, OWNER, by)) {
                            // Drop and Change are the owner's own click (Change asks for their wording): no second notice.
                            if (o.outcome === "dropped" || o.outcome === "change-asked")
                                continue;
                            const p = o.piece;
                            if (o.outcome === "unclear")
                                continue; // asked again, quoting their answer: that question is the notice
                            if (o.outcome === "skipped")
                                act(r, "approvals", `${p.kind === "goal" ? `The goal "${p.name}" was not set` : `Task ${p.task} was not added`} after your yes to #${o.question}: ${o.reason}`, { alert: true });
                            else
                                act(r, "approvals", p.kind === "goal" ? `Set the goal "${p.name}"${o.tasks?.length ? ` with its listed task${o.tasks.length === 1 ? "" : "s"} ${o.tasks.join(", ")} as planned work` : ""}` : `Added task ${p.task} "${p.name}" as planned work for the goal "${p.goal}"`, { yes: yesTo(ledger, o.question) });
                        }
                        askPieces(ledger);
                    }
                    const last = r.project.ledger.getSetting("skills.retire.checked");
                    if (actorRuns(ledger, cfg, "skillRetire") && (!last || now.getTime() - Date.parse(last) >= 86_400_000)) {
                        r.project.ledger.setSetting("skills.retire.checked", now.toISOString());
                        const report = listSkills({ root, home: env.HOME, required: cfg.requiredPlugins });
                        // Only skills Orchid made with the owner's approval (#269), with what is recalled about each.
                        const recalled = (name) => recall(r.project.ledger, cfg, root, r.project.paths.dir, name, { max: 3 }).map((e) => `[${e.source}] ${e.ref}: ${e.text.slice(0, 160)}`);
                        for (const n of suggestRetirements(r.project.ledger, root, report, cfg.skills.retireAfterDays, now, { recalled }))
                            act(r, "skillRetire", `Asked whether to keep the skill ${n}: Orchid saw no sign of agents using it in ${cfg.skills.retireAfterDays} days.`);
                    }
                }
                catch (err) {
                    failed(r.entry.name, "approvals", err);
                }
            }
        };
        // Orchid lands its own work: finished streams' PRs merge once checks are green and review is clean.
        let landing = false;
        const land = async () => {
            if (landing)
                return;
            landing = true;
            try {
                for (const r of running) {
                    try {
                        const cfg = configOf(r);
                        if (!cfg)
                            continue;
                        const root = r.project.paths.root;
                        // Two actors share this pass: auto-land, and the releases actor finishing a release that
                        // waits on its PR (issue #55), only when one does. Both are development, so Idle holds both.
                        const landOn = actorRuns(r.project.ledger, cfg, "autoLand");
                        const releasesOn = actorRuns(r.project.ledger, cfg, "releases") && pendingReleases(r.project.ledger).some((p) => p.status === "open" || p.status === "merged");
                        if (!landOn && !releasesOn)
                            continue;
                        const forge = options.forge ? options.forge(root) : projectForge(root, cfg);
                        if (!forge)
                            continue;
                        // One check for the whole pass (#89): while main here is past the forge's main, nothing
                        // lands or releases, said once per problem rather than once per waiting stream.
                        const base = await verifiedBase(root, cfg, forge.pulls(), r.project.ledger);
                        const said = r.project.ledger.getSetting("base.problem_said") || undefined;
                        if ("problem" in base) {
                            // Keyed on the kind of problem: its text changes between checks (an HTTP code, the forge's head).
                            if (said !== base.kind) {
                                r.project.ledger.setSetting("base.problem_said", base.kind);
                                act(r, landOn ? "autoLand" : "releases", `Nothing lands or releases: ${base.problem}`, { alert: true });
                            }
                            continue;
                        }
                        if (said)
                            r.project.ledger.setSetting("base.problem_said", "");
                        if (landOn) {
                            bringBackStreams(r.project.ledger, root, baseOf(cfg));
                            const reports = await landReady({ ledger: r.project.ledger, root, orchidDir: r.project.paths.dir, config: cfg, pulls: forge.pulls(), ci: forge.ci() });
                            for (const x of reports)
                                act(r, "autoLand", `${x.action === "waiting" ? `${x.stream} waits to merge: ` : ""}${x.lines.join(" ")}`);
                        }
                        if (releasesOn) {
                            // Merged when green, then tagged and published.
                            const repo = cfg.github?.repo;
                            const publisher = options.releases ? (repo ? options.releases(repo) : undefined) : projectForge(root, cfg)?.releases();
                            for (const line of await completeReleases({ ledger: r.project.ledger, root, shell: options.shell ?? realShell, config: cfg, pulls: forge.pulls(), ci: forge.ci(), publisher })) {
                                act(r, "releases", line, { alert: true });
                                void r.bot?.alert(line);
                            }
                        }
                    }
                    catch (err) {
                        failed(r.entry.name, "landing pass", err);
                    }
                    finally {
                        // However it ended (landing off, held, failed): wait records age by these passes (#434).
                        // Its own catch: a count that fails to save never costs the next project its pass.
                        try {
                            landPassDone(r.project.ledger);
                        }
                        catch (err) {
                            failed(r.entry.name, "counting the landing pass", err);
                        }
                    }
                }
            }
            finally {
                landing = false;
            }
        };
        timers.push(everyTick("daemon landing", () => land(), LAND_PASS_MS, { live, onError: onError("daemon landing") }));
        // Branch upkeep, once a day where branches.cleanup is on.
        const tidy = async (now = Date.now()) => {
            for (const r of running) {
                try {
                    const cfg = configOf(r);
                    if (!cfg)
                        continue;
                    if (!cfg.branches.cleanup || !actorRuns(r.project.ledger, cfg, "branchTidy"))
                        continue;
                    const last = r.project.ledger.getSetting("branches.tidied");
                    if (last && now - Date.parse(last) < 86_400_000)
                        continue;
                    r.project.ledger.setSetting("branches.tidied", new Date(now).toISOString());
                    const root = r.project.paths.root;
                    const owned = orchidBranches(r.project.ledger);
                    const forge = options.forge ? options.forge(root) : projectForge(root, cfg);
                    const openPr = forge ? await openPrBranches(forge.pulls(), owned.keys()) : undefined;
                    const report = tidyBranches({ root, remote: remoteOf(cfg), base: baseOf(cfg) }, { days: cfg.branches.archiveAfterDays, owned, openPr, keep: liveBranches(r.project.ledger), localOnly: spikeBranches(r.project.ledger), now, record: ledgerRecorder(r.project.ledger) });
                    if (report.done.length || report.left.length) {
                        r.project.ledger.logEvent("branches.tidied", { done: report.done, left: report.left }, "branchTidy");
                        act(r, "branchTidy", `Branches: ${[...report.done, ...report.left].join("; ")}.`);
                    }
                }
                catch (err) {
                    failed(r.entry.name, "branch tidy", err);
                }
            }
        };
        const tellOwner = () => {
            for (const r of running) {
                const since = told.get(r.project);
                if (since === undefined || !r.project.ledger.isOpen)
                    continue;
                // Up to the newest event now, so one another process writes meanwhile is seen next time, not skipped.
                const top = r.project.ledger.lastEventId();
                // A new question, or an open one asked again with new text or choices (ledger.ask updates it in
                // place): each printed once per look, as it stands now, so the owner never answers stale choices.
                const seen = new Map();
                for (const e of r.project.ledger.eventsSince(since)) {
                    if (e.id > top)
                        break;
                    if (e.kind === "question.asked")
                        seen.set(Number(e.payload.question.id), false);
                    else if (e.kind === "question.updated") {
                        const id = Number(e.payload.id);
                        if (!seen.has(id))
                            seen.set(id, true);
                    }
                }
                for (const [id, updated] of seen) {
                    const q = r.project.ledger.getQuestion(id);
                    if (q?.status === "open")
                        at(r.entry.name).question(questionBlock(r.entry.name, r.project.ledger.withRevision(q), { running: !!r.supervisor, start: startCommand, updated }));
                }
                told.set(r.project, top);
            }
        };
        if (!options.chat && (options.questionMs ?? 2000) > 0)
            timers.push(everyTick("daemon terminal questions", tellOwner, options.questionMs ?? 2000, { live, onError: onError("daemon terminal questions") }));
        timers.push(everyTick("daemon schedules", () => {
            hoursTick();
            schedules();
            approvals();
        }, 60_000, { live, onError: onError("daemon schedules") }));
        if (options.checkUpdates)
            offerUpdates();
        timers.push(everyTick("daemon sweep", () => {
            if (options.checkUpdates)
                offerUpdates();
            sweep();
            return [tidy(), releases()];
        }, 3_600_000, { live, onError: onError("daemon sweep") }));
        // The daemon runs until stopped, whatever its projects do: its timers are unref'd, and a
        // watch-only project runs no supervisor, session or bot that would hold the process (#515).
        const alive = holdOpen();
        let stopped;
        const done = new Promise((resolve) => (stopped = resolve));
        return {
            projects: running,
            checkUpdate,
            sweep,
            releases,
            offerUpdates,
            schedules,
            workingHours: hoursTick,
            approvals,
            land,
            tidyBranches: tidy,
            checkOwners: () => checks.forEach((c) => c()),
            tellOwner,
            held: () => alive.held,
            stopped: done,
            async stop() {
                try {
                    await stopProjects(running);
                }
                finally {
                    // Last, and even when a step above failed: the process may now end once its caller is done.
                    alive.release();
                    restoreSink();
                    stopped();
                }
            },
        };
    }
    catch (err) {
        // A start that failed stops all it started, records why once in each project's ledger, and
        // passes the error on: the caller says it and exits (src/cli/app.ts).
        await stopProjects([...running, ...(starting ? [starting] : [])], err instanceof Error ? err.message : String(err));
        // Bases held for projects the start never reached are let go too.
        for (const entry of options.projects)
            releaseHeldBase(entry.root);
        restoreSink();
        throw err;
    }
}
/**
 * An owner action pressed in Discord: the orchid CLI, in this process, as the owner. Without an
 * agent's role or session in the environment, its owner-only checks (--force, promote, release)
 * let it through, as they do for the owner's own terminal.
 */
export async function runAsOwner(root, argv) {
    const { runCli } = await import("./cli/app.js");
    const env = { ...process.env, [OWNER_LABEL_VAR]: "owner (Discord)" };
    for (const k of ["ORCHID_ROLE", "ORCHID_TASK_ID", "ORCHID_SESSION_ID", "ORCHID_AGENT_ID", SESSION_KEY_VAR, "ORCHID_SUPERVISED", "ORCHID_JOB_HELD"])
        delete env[k];
    const lines = [];
    try {
        // The grant lives only in this process: no shell can claim it, so the command acts as the owner while agents run.
        const ownerGrant = { interaction: ownerInteraction()?.id ?? "discord" };
        const code = await runCli(argv, { cwd: root, env, out: (l) => lines.push(l), err: (l) => lines.push(l), ownerGrant });
        return { code, output: lines.join("\n") };
    }
    catch (err) {
        return { code: 1, output: [...lines, err.message].join("\n") };
    }
}
/**
 * Owner writes the daemon did not make were found and put back: record it, turn Idle on so no new
 * work starts, and tell the owner once, in #alerts (or the terminal without Discord), what was
 * changed and when. The Idle label and the alert name what happened; what to do next follows how
 * Orchid runs: from Discord with it, the exact terminal steps without (#495).
 */
function forged(project, bot, say, found) {
    const ledger = project.ledger;
    const running = ledger.listAgents().filter((a) => a.status === "running").map((a) => a.id);
    ledger.logEvent("authority.forgery_detected", { found, running }, "supervisor");
    enterIdle(ledger, forgedIdleLabel(found));
    const text = forgedAlert(found, running, !!bot);
    say(text);
    void bot?.alert(text);
}
const OUTSIDE = "written outside Orchid's own process";
/** What was changed, in the owner's words, each once: ["your answer about the purpose"]. */
function plainNames(found) {
    // A note about a file the watch could not handle (no `plain`) is no decision of the owner's.
    const names = [...new Set(found.flatMap((f) => (f.plain ? [f.plain] : [])))];
    return names.length ? names : ["an owner decision"];
}
/** The subject of the sentence: "Your answer about the purpose was", "3 owner decisions were". */
function forgedSubject(found) {
    const names = plainNames(found);
    if (names.length === 1)
        return { text: `${names[0].charAt(0).toUpperCase()}${names[0].slice(1)} was`, one: true };
    return { text: `${names.length} owner decisions (${names.join(", ")}) were`, one: false };
}
/** Who turned Idle on after a forgery, as `orchid idle status` shows it: "Orchid, after your answer about the purpose was written outside Orchid's own process". */
export function forgedIdleLabel(found) {
    const { text } = forgedSubject(found);
    return `Orchid, after ${text.charAt(0).toLowerCase()}${text.slice(1)} ${OUTSIDE}`;
}
/** The alert for a forgery: what was undone, that Idle is on, and how the owner goes on with the way Orchid runs now (`discord`). */
export function forgedAlert(found, running, discord) {
    const list = found.map((f) => `${f.what} (${f.at.slice(11, 19)} UTC)`).join("; ");
    const { text, one } = forgedSubject(found);
    const recovery = discord
        ? "If it was you, do it again from Discord, or stop Orchid first; then turn Idle off."
        : "If it was you: stop Orchid (Ctrl+C where `orchid supervise` runs; its agents stop with it), do it again in your terminal, run `orchid idle off`, then start Orchid again with `orchid supervise --no-discord`.";
    return (`${text} ${OUTSIDE}, so Orchid undid ${one ? "it" : "them"}: ${list}. ` +
        `Idle is on, so no new work starts${running.length ? `; running: ${running.join(", ")}` : ""}. ` +
        `An agent may have written the ledger or the config directly. ${recovery}`);
}
/** The supervisor lock was deleted or changed: it is back; say so once, in #alerts. */
function lockTampered(project, bot, say, what) {
    project.ledger.logEvent("authority.lock_tampered", { what }, "supervisor");
    const text = `Orchid's lock (.orchid/supervisor.json) was tampered with: ${what}. It is back. Without it a shell could pass for you; owner actions taken meanwhile are checked and put back.`;
    say(text);
    void bot?.alert(text);
}
/** The owner's yes behind an action: the question and when they answered it. */
/** Whether the tag `tag` exists: rev-parse's quiet 1 is "no"; a tag git can't read throws, never "no" (#364). */
function tagExists(shell, root, tag) {
    const r = shellGit(shell, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], root, { answers: [1] });
    if (!r.ok)
        throw new Error(r.why);
    return r.status === 0;
}
function yesTo(ledger, question) {
    if (question === undefined)
        return undefined;
    return { question, at: ledger.getQuestion(question)?.answered_at ?? null };
}
/** The GitHub sync's changes in one line: only the counts that moved. */
function syncSummary(r) {
    const parts = [
        [r.added.length, "new from GitHub"],
        [r.promoted.length, "promoted"],
        [r.closed.length, "closed on GitHub"],
        [r.dropped.length, "dropped"],
        [r.created.length, "issue(s) filed"],
        [r.closedIssues.length, "issue(s) closed"],
        [r.reopened.length, "reopened"],
        [r.milestones.length, "milestone(s)"],
        [r.epics.length, "epic(s)"],
        [r.prLinks.length, "PR(s) missing issue links"],
    ];
    return parts.filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(", ");
}
