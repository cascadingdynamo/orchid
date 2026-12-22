import { DISCORD_SKIPPED_KEY } from "../process/deadline.js";
import { apiStatusLines } from "../streams/spend.js";
import { modelsLine } from "../models/label.js";
import { modelsInUse } from "../models/record.js";
import { redactSecrets } from "../ledger/redact.js";
import { isGateName, GATE_NAMES } from "../ledger/gate-names.js";
import { execGit, spawnGit } from "../git/daemon-git.js";
import { addStreamWorktree, removeFreshStreamWorktree, streamPlaceName } from "../git/admin.js";
import { readPlace } from "../ledger/stream-place.js";
import { baseNames, haveCommit, realBase, verifiedBase } from "../authority/real-base.js";
import { worktreesRoot } from "../authority/sandbox.js";
import { samePlace, tryReal } from "../authority/real-path.js";
import { MODE_SETTING, modeBadge } from "../authority/sandbox.js";
import { streamSandbox } from "../sandbox/sandbox.js";
import { codeSpan, quoteLine } from "./hint.js";
import { registerForgeShowCommands } from "./forge-show.js";
import { registerOpsCommands } from "./ops.js";
import { registerActorCommands } from "./actors.js";
import { registerUndoCommands } from "./undo.js";
import { actorRuns, idleHolds, idleRefusalNow, maintenanceWork, workerStartRefusal } from "../actors/index.js";
import { acknowledge, describeWarningCounts, formatWarning, listWarnings, openWarnings, overrideReport, warningCounts } from "../ledger/warnings.js";
import { kindFor, recordPlanAsked, setTaskKind, SPEC_TEMPLATE, specTag, TASK_KINDS, taskKind } from "../ledger/spec.js";
import { decisionTopic, writeDecision } from "../docs/lean.js";
import { reachLines } from "../docs/hits.js";
import { forgeProblem, projectForge, requireForge } from "../forge/forge.js";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { checkWorktree } from "../git/check-worktree.js";
import { activeReview, bindReviewer, blindReview, evidenceLines, isPreMergeFix, markCorrection } from "../streams/blind-review.js";
import { classRoundBrief } from "../streams/pre-merge.js";
import { Command, CommanderError, Option } from "commander";
import { normalizePath, repoRelative } from "../git/worktrees.js";
import { gitState, readGitState } from "../git/git-state.js";
import { savedPr, workState } from "../streams/work-state.js";
import { splitCommand } from "../ledger/owner-actions.js";
import { bringBackStreams } from "../streams/bring-back.js";
import { builtCommit, landLocally, noteBuilt } from "../streams/local-land.js";
import { noteUnread, reviewHold, reviewHolds } from "../streams/task-review.js";
import { runTreeNote } from "../ledger/ledger.js";
import { Project, projectPaths } from "../ledger/project.js";
import { PidSessionProbe } from "../ledger/reconcile.js";
import { AGENT_ROLES, AGENT_STATUSES, TASK_STATUSES } from "../ledger/schema.js";
import { renderStateMarkdown } from "../ledger/state.js";
import { ConfigError, configOrDefaults, gateMode, loadConfig } from "../config.js";
import { EXIT_CONFIG, EXIT_START, SetupProblem, StartProblem } from "../setup/setup-problem.js";
import { isUnborn } from "../git/process.js";
import { firstRunProblem } from "../git/first-run.js";
import { describeFailedSetup, describeSetupTimeout, EXIT_SETUP_FAILED, prepareWorktree, streamWorktreeFor } from "../streams/prepare.js";
import { HANDLERS } from "../hooks/handlers.js";
import { initProject } from "../init.js";
import { buildOrchestratorPrompt, ownerOnDiscord } from "../orchestrator/prompt.js";
import { TEMPLATES } from "../templates.js";
import { defaultJobsDbPath, JobQueue } from "../jobs/queue.js";
import { categoryName, DEFAULT_CHANNELS, ledgerChannelStore, setupChannels } from "../discord/control.js";
import { DiscordProjects } from "../discord/projects.js";
import { defaultAccountDbPath } from "../streams/account.js";
import { writePreview } from "../identity/identity.js";
import { describeRepeat } from "../bugs/mixed.js";
import { addLesson, bugHits, bugReport, findingTestTag, formatBugReport, getBug, listBugs, markFixed, recordBug } from "../bugs/bugs.js";
import { buildCatalog, formatCatalog, saveCatalog, similar } from "../reuse/catalog.js";
import { currentCatalog, justify } from "../reuse/guard.js";
import { enforceFindings, formatFindings, PATTERN_PRESETS, runChecks } from "../checks/checks.js";
import { draftPlan, roadmapPhase, taskFiles } from "../ledger/plans.js";
import { postImage } from "../ledger/images.js";
import { asksForNetwork, QUESTION_KINDS } from "../ledger/questions.js";
import { askForHost } from "../authority/network.js";
import { approvalTag, checkMove, enforce, PLAN_SECTIONS, planPath, regressionTag, taskWorktree } from "../ledger/gates.js";
import { refreshReview } from "../ledger/review.js";
import { SEVERITIES, STREAM_STATUSES } from "../ledger/schema.js";
import { admitFinish } from "../streams/finish.js";
import { reservedIdReason } from "../ledger/task-ids.js";
import { activeEditor, canOpen, nextWork, ownsPath, streamNotesPath, holdsSlot, awaitingMerge, takesNewWork, usageBudget } from "../streams/next.js";
import { checkLane, streamLane, taskLane } from "../streams/lane.js";
import { usageLines } from "../streams/usage.js";
import { afterMerged, baseOf, branchOffBase, currentPr, landedProblem, landsLocally, mergeCallerProblem, openStreamPr, prLinksVerdict, prRequired, remoteOf } from "../streams/merge.js";
import { gitWorkProbe, landedRef, noteRunBase, streamStart } from "../streams/landed.js";
import { clearLanding, landingProof, progressLine, statusLabel } from "../streams/work-state.js";
import { landedOutcomes, refreshRework, reworkLine, reworkRatio } from "../streams/rework.js";
import { fixDoneWhen, formatSelfCheck, selfCheck, selfcheckTag, unreadDoneWhen } from "../ledger/selfcheck.js";
import { noteFoundationChange } from "../streams/foundations.js";
import { askOwnerOverride } from "../ledger/override.js";
import { workerLine, workerStatuses } from "../streams/worker-status.js";
import { actor, agentPath, askerTag, sessionRecord, placeProblem, ConfirmInDiscord, isAgentEnv, OWNER_ACTION_EVENT, ownerAnswered, approvalRecord, requireIdentityEdit, requireOwner, requireReviewRegistrar, sessionHolder, supervision, UNCONFIRMED_VAR, withOwnerActionLog } from "../authority/index.js";
import { confirmInDiscord } from "./owner-confirm.js";
import { oneLine, pickChoices, questionDetail, questionList, shellArg, START_NO_DISCORD } from "../ledger/answer-how.js";
import { bindChecker, isCheckerFor, needsReproduction } from "../streams/verify.js";
import { freshAgentWork, registerHonestyCommands } from "./honesty.js";
import { registerRegenerateCommand } from "./regenerate.js";
import { cleanupMerged, ledgerRecorder, liveBranches, openPrBranches, orchidBranches, placesInUse, removedTip, restoreBranch, tidyBranches } from "../git/branches.js";
import { landStream, protectedHold, seemsToChangeProtected } from "../streams/land.js";
import { roadmapPath } from "../authority/owner-files.js";
import { integrationPressure, pressureLines, waitLabel } from "../streams/pressure.js";
import { revertStream } from "../streams/revert.js";
import { EXIT_WAIT_TIMEOUT, joinCommand, runJob } from "../jobs/run.js";
import { ciVerdict, latestRuns } from "../github/ci.js";
import { forgeRunsOn, isForgeRun, markForgeRun, recordedUnder } from "../direction/evidence.js";
import { formatGatesReport, gatesReport, streamPromotions } from "../ledger/gates-report.js";
import { publishPromoted, QUEUED_LABEL } from "../github/issues.js";
import { checkAccess, formatRecordResult, previewGitHub, recordOptions, syncGitHub } from "../github/record.js";
import { ADR_LABEL, adrBody, renderRoadmap } from "../github/roadmap.js";
import { findDuplicate, findFinishedDuplicate } from "../ledger/inbox.js";
import { listTaskPage } from "../ledger/context.js";
import { registerUpdateCommand } from "./update.js";
import { registerMaintenanceCommands } from "./maintain.js";
import { groupCommands } from "./help.js";
import { registerDirectionCommands } from "./direction.js";
import { listGoals } from "../direction/goals.js";
import { getPurpose, withPurposeSection } from "../direction/purpose.js";
import { admittedLock, assignStream, ownerRequest, streamLock } from "../direction/record.js";
import { markPromoted } from "../direction/serves.js";
import { fileTask } from "../direction/admit.js";
import { inboxLines, recommendInbox, RECOMMENDATIONS } from "../direction/inbox-card.js";
import { registerDocsCommands } from "./docs.js";
import { askOwnerIntent, registerSetupCommands } from "./setup.js";
import { registerReleaseCommands } from "./release.js";
import { withOrchidEnv } from "../setup/env.js";
import { escalateRatchet, escalationTag, ratchetFailures } from "../maintenance/ratchet.js";
import { shareArtifact } from "../ledger/artifacts.js";
import { finishSpikeStream, findingLine, isSpikeTask, kindMix, requireKindChange, spikeBranches, SPIKE_FINDING, spikeNeverLands, spikeStreamEver } from "../streams/spike.js";
import { refusalAdvice } from "../maintenance/health.js";
import { formatShare, maintenanceShare } from "../maintenance/sweep.js";
import { ALL, describeStreamModes, effectiveMode, RANK, setStreamMode, setTaskMode } from "../ledger/modes.js";
import { pluginHookDuplicate } from "../plugin/plugin.js";
import { formatChecks, runSteps, wslStep } from "../setup/doctor.js";
import { installedVersion, installKind, orchidRoot, realShell, RESTART_CODE } from "../update/update.js";
import { LINE_BREAK, readText, rewriteText } from "../text/lines.js";
import { refusalText } from "../text/refusal.js";
import { spawnProblem } from "../supervisor/spawn.js";
import { refuseWorker, WorkerRefused } from "../supervisor/workers.js";
import { ownerStateOutside } from "../owner/snapshot.js";
import { unbuiltText } from "../owner/waiting.js";
async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}
function parseIntStrict(value) {
    const n = Number(value);
    if (!Number.isInteger(n))
        throw new Error(`Not a whole number: ${value}`);
    return n;
}
const collect = (value, previous) => [...previous, value];
/** " (PR #40 https://...)" after a landed task's state: what proves it is on the default branch. */
const proofNote = (ledger, t) => {
    const proof = t.status === "done" ? landingProof(ledger, t) : undefined;
    return proof ? ` (${proof.label}${proof.url ? ` ${proof.url}` : ""})` : "";
};
/** Rows per page of `orchid task list`: a page an agent can read without filling its context. */
const TASK_PAGE = 100;
const list = (value) => value.split(",").map((s) => s.trim()).filter(Boolean);
/** "just now", "4 min ago", "2 h ago". */
function ago(iso) {
    const min = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
    return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
}
function describeReconcile(r) {
    const lines = [];
    for (const a of r.abandoned)
        lines.push(`Marked ${a.id} abandoned: its worktree ${a.worktree_path} is gone.`);
    for (const a of r.stalled)
        lines.push(`Marked ${a.id} stalled: it was running but its session is not live.`);
    for (const o of r.orphans)
        lines.push(`Orphan worktree ${o.path}${o.branch ? ` (${o.branch})` : ""}: no agent owns it. Left in place.`);
    if (r.unchecked.length) {
        lines.push(`Could not check sessions for ${r.unchecked.map((a) => a.id).join(", ")} (no pid recorded).`);
    }
    return lines;
}
/** Build and run the `orchid` command. Returns the process exit code. */
/**
 * `asked` as a full commit id, resolved by git in the first of `places` that knows it. Only a full
 * commit id, or a branch named in full under refs/heads/ or refs/remotes/, is taken: a short id or
 * name resolves through tags and branches first, which an agent can make (a tag named like a commit's
 * short id would point anywhere). A full id git does not know stands as given.
 */
function fullCommit(places, asked) {
    const full = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(asked);
    if (!full && !/^refs\/(?:heads|remotes)\/[\w./-]+$/.test(asked))
        return undefined;
    for (const at of places) {
        const r = spawnGit(["-C", at, "rev-parse", "--verify", "-q", `${asked}^{commit}`], { cwd: at, encoding: "utf8" });
        if (r.status === 0 && /^[0-9a-f]{40,64}$/.test(r.stdout.trim()))
            return r.stdout.trim();
    }
    return full ? asked.toLowerCase() : undefined;
}
/**
 * The names `--base` may give for the default branch itself: in full only, since a short name
 * resolves through tags and branches first, which an agent can make.
 */
// The base branch as git ref names (local and remote-tracking); real-base.ts baseNames gives the names themselves.
const baseRefs = (config) => [`refs/heads/${baseOf(config)}`, `refs/remotes/${remoteOf(config)}/${baseOf(config)}`];
/**
 * Where `orchid run` runs, so that its result is evidence for the right commit. With
 * --stream it runs in that stream's worktree. Otherwise, with a task and started from the
 * main checkout, it runs in the task's worktree (the one the done gate
 * checks). Started from inside some other folder, such as a worktree, it stays there.
 */
export function runLocation(p, cwd, taskId, streamId) {
    const same = samePlace;
    const ctx = { ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root };
    if (streamId) {
        const stream = p.ledger.getStream(streamId);
        if (!stream)
            throw new Error(`No stream ${streamId}. See orchid stream list.`);
        if (stream.worktree) {
            if (!existsSync(stream.worktree))
                throw new Error(`Stream ${streamId}'s worktree ${stream.worktree} does not exist. Set it with orchid stream update ${streamId} --worktree <path>.`);
            return { cwd: stream.worktree, stream: streamId, note: same(cwd, stream.worktree) ? undefined : `Running in ${stream.worktree} (stream ${streamId}'s worktree).` };
        }
        // No worktree recorded for the stream: fall back to the task's, as below.
    }
    const task = taskId ? p.ledger.getTask(taskId) : undefined;
    if (!task)
        return { cwd, stream: streamId };
    const stream = streamId ?? task.stream_id ?? undefined;
    if (!same(cwd, p.paths.root))
        return { cwd, stream };
    const dir = taskWorktree(ctx, task);
    return { cwd: dir, stream, note: same(dir, cwd) ? undefined : `Running in ${dir} (${task.id}'s worktree).` };
}
/** Options and arguments that name a file or folder, in any command (see the preAction check in runCli). */
const PATH_OPTIONS = ["worktree", "file", "area"];
/** A bare name (no slash) names a place in <project>-worktrees/; anything else is a path from cwd. */
function placeTarget(root, cwd, v) {
    // Not normalised: `link/..` is resolved where it is checked and stored (normalizePath), as the OS walks it.
    return v.includes("/") || v.includes(path.sep) || v === "." || v === ".." ? (path.isAbsolute(v) ? v : cwd + path.sep + v) : path.join(worktreesRoot(root), v);
}
const PATH_ARGUMENTS = ["file", "files", "paths"];
export async function runCli(argv, deps) {
    // While a supervisor runs here, a shell without an agent's variables may be an agent that
    // dropped them: it gets no owner power, and owner-only commands ask in Discord (src/cli/owner-confirm.ts).
    let sup = { running: false };
    /** The OS's word on this process, while a supervisor runs (src/authority/os.ts). */
    let verdict;
    if (deps.ownerGrant) {
        const { [UNCONFIRMED_VAR]: _dropped, ...env } = deps.env;
        deps = { ...deps, env };
    }
    else if (!deps.bound && !isAgentEnv(deps.env)) {
        try {
            sup = (deps.supervision ?? supervision)(projectPaths(deps.cwd, deps.env).dir);
        }
        catch {
            // Not in a project: nothing supervises it.
        }
        if (sup.running)
            verdict = deps.processCheck?.(sup);
        // Inside the daemon's process tree or service: an agent, whatever its environment says.
        if (verdict === "agent")
            deps = { ...deps, env: { ...deps.env, ORCHID_SUPERVISED: "os" } };
        else if (sup.running)
            deps = { ...deps, env: { ...deps.env, [UNCONFIRMED_VAR]: "1" } };
    }
    let project;
    // The owner's own label ("owner (Discord)") names the events it writes; an agent's events default to the command's label.
    const ownerLabel = (fallback) => {
        const a = actor({ env: deps.env, bound: deps.bound });
        return a.kind === "owner" && a.id !== "owner" ? a.id : fallback;
    };
    const open = (label = "cli") => {
        project ??= new Project(projectPaths(deps.cwd, deps.env), deps.sessions ?? new PidSessionProbe(), {
            actor: ownerLabel(label),
            worktrees: deps.worktrees,
            now: deps.now,
        });
        return project;
    };
    const openReadOnly = () => {
        if (!project && existsSync(projectPaths(deps.cwd, deps.env).db))
            project = new Project(projectPaths(deps.cwd, deps.env), deps.sessions ?? new PidSessionProbe(), { worktrees: deps.worktrees, now: deps.now, readOnly: true });
        return project;
    };
    /** Whether Orchid already asked the owner under `tag` and that question still counts (open, or the owner's answer). */
    const askedOwner = (ledger, tag) => ledger.listQuestions().some((q) => q.agent_id === tag && (q.status === "open" || ownerAnswered(q)));
    const json = (value) => deps.out(JSON.stringify(value, null, 2));
    /**
     * Who is calling (src/authority/actor.ts), resolved once per command: the daemon's binding, the
     * supervisor's session record, the ledger and the place, never a label the caller set. A reserved
     * or malformed id Orchid declined to use is logged once and noted (#318).
     */
    let caller;
    const who = () => {
        if (caller)
            return caller;
        let where = {};
        if (deps.bound || isAgentEnv(deps.env)) {
            let p;
            try {
                p = open();
            }
            catch {
                // Not in a project: there is no ledger to name the caller from.
            }
            if (p) {
                const at = p;
                where = {
                    agents: () => at.ledger.listAgents(),
                    root: at.paths.root,
                    cwd: deps.cwd,
                    record: (session) => sessionRecord(at.ledger, session),
                    supervised: () => (deps.supervision ?? supervision)(at.paths.dir).running,
                };
            }
        }
        caller = actor({ env: deps.env, bound: deps.bound }, where);
        if (caller.declined) {
            try {
                open().ledger.logEvent("authority.reserved_id_declined", { declined: caller.declined.slice(0, 200), as: caller.id }, "orchid");
            }
            catch {
                // No ledger: the note below still says it.
            }
            deps.err(`orchid: note: the agent id ${JSON.stringify(caller.declined.slice(0, 80))} is reserved or not a plain name, so this command runs as "${caller.id}".`);
        }
        return caller;
    };
    deps = { ...deps, caller: who };
    const refresh = () => open().snapshot();
    /**
     * In Idle an agent's development move is refused; the owner's own command still goes through.
     * `fix`: the move serves fix work, which the roadmap-done variant lets through (#130). True when refused.
     */
    const idleHeld = (what, fix = false) => {
        const ledger = open().ledger;
        if (who().kind === "owner" || !idleHolds(ledger, fix))
            return false;
        ledger.logEvent("idle.refused", { what });
        deps.err(idleRefusalNow(ledger, what, loadConfig(open().paths.root)));
        return true;
    };
    /** This project's jobs held for memory, for `orchid status`; nothing when the machine has no queue yet. */
    const queueWaitLines = (root) => {
        const file = defaultJobsDbPath(deps.env);
        if (!deps.jobs && !existsSync(file))
            return [];
        const queue = deps.jobs ?? new JobQueue(file);
        try {
            return queue.memoryWaits(root).map((w) => `Queue: ${w}.`);
        }
        finally {
            if (!deps.jobs)
                queue.close();
        }
    };
    const prepareStream = async (p, config, at, opts = {}) => {
        if (!config.worktreeSetup.length)
            return { state: "none" };
        const queue = opts.queue ?? deps.jobs ?? new JobQueue(defaultJobsDbPath(deps.env));
        const sb = streamSandbox(p.ledger, config, at.stream);
        try {
            return await prepareWorktree({
                worktree: at.worktree,
                stream_id: at.stream,
                force: opts.force,
                project: p.paths.root,
                logDir: path.join(p.paths.dir, "runs"),
                config,
                ledger: p.ledger,
                queue,
                env: deps.env,
                pollMs: deps.jobPollMs,
                log: deps.err,
                probe: deps.processes,
                now: deps.now,
                echo: deps.echoRuns,
                sandbox: sb ? { ...sb, worktree: at.worktree, repo: p.paths.root } : undefined,
            });
        }
        finally {
            if (!opts.queue && !deps.jobs)
                queue.close();
        }
    };
    const reportSetup = (p, outcome, stream) => {
        if (outcome.state === "timeout") {
            deps.err(describeSetupTimeout(outcome, stream));
            return false;
        }
        if (outcome.state !== "ran" && outcome.state !== "recorded")
            return true;
        if (outcome.record.status === "passed") {
            if (outcome.state === "ran")
                deps.err(`Set up stream ${stream}'s worktree: ${outcome.record.commands.join(", then ")} (run${outcome.record.runs.length > 1 ? "s" : ""} #${outcome.record.runs.join(", #")}).`);
            return true;
        }
        deps.err(describeFailedSetup(p.ledger, outcome.record, stream));
        return false;
    };
    const program = new Command()
        .name("orchid")
        .version(orchidVersion(deps.orchidRoot), "-V, --version", "show the version and checkout revision")
        .enablePositionalOptions()
        .description("Plan and supervise work with Claude Code. Try orchid setup to begin.")
        .exitOverride()
        .configureOutput({ writeOut: (s) => deps.out(s.trimEnd()), writeErr: (s) => deps.err(s.trimEnd()) });
    // Every path an agent passes, as an option or an argument, lies inside the project and its
    // worktrees (links followed), checked once here for all commands: the daemon carries agents'
    // commands out with the owner's access (src/authority/places.ts).
    if (isAgentEnv(deps.env)) {
        program.hook("preAction", (_top, cmd) => {
            const root = projectPaths(deps.cwd, deps.env).root;
            const opts = cmd.opts();
            const given = [
                ...PATH_OPTIONS.map((o) => [`--${o}`, opts[o]]),
                ...cmd.registeredArguments.map((a, i) => [a.name(), PATH_ARGUMENTS.includes(a.name()) ? cmd.processedArgs[i] : undefined]),
            ];
            for (const [what, value] of given) {
                for (const v of (Array.isArray(value) ? value : [value]).filter((x) => typeof x === "string" && x !== "-")) {
                    // A place Orchid is to make (stream open --worktree <name>): judged by its name, since it
                    // does not exist yet; the action refuses anything but <project>-worktrees/<valid name>.
                    if (what === "--worktree" && cmd.name() === "open" && cmd.parent?.name() === "stream" && !existsSync(placeTarget(root, deps.cwd, v)) && !("problem" in streamPlaceName(root, placeTarget(root, deps.cwd, v))))
                        continue;
                    const problem = placeProblem(root, deps.cwd, v.split(/[*?[{]/)[0] || ".", `${what} ${v}`);
                    if (problem)
                        throw new Error(problem);
                }
            }
        });
    }
    // Commander lists groups in registration order.
    registerSetupCommands(program, deps, (code) => (hookExit = code));
    program
        .command("status")
        .description("Reconcile with git and live sessions, refresh STATE.md, and print the state.")
        .option("--json", "print JSON")
        .option("--all", "include finished agents")
        .option("--no-reconcile", "only read the ledger; change nothing")
        .action((opts) => {
        // --no-reconcile only reads the ledger (#332): it opens it read-only, so not even a migration
        // runs. A project with no ledger yet gets one made, as every other command would.
        if (!opts.reconcile)
            openReadOnly();
        const p = open();
        const { snapshot, result } = p.snapshot({ reconcile: opts.reconcile, showAll: opts.all });
        // The owner's state leads (#539): while Orchid runs, the line its window printed last, since only
        // its process knows a turn, a halt or a limit; otherwise the same builder, from the ledger.
        const supervised = (deps.supervision ?? supervision)(p.paths.dir).running;
        const config = configOrDefaults(p.paths.root, (problem) => deps.err(`${problem} Until it loads, this can't tell your settings: limits shown are Orchid's defaults, and no merge is said to wait on you.`));
        const owner = ownerStateOutside({ ledger: p.ledger, root: p.paths.root, config, running: supervised });
        if (opts.json) {
            json({ owner, ...snapshot, sandbox: p.ledger.getSetting(MODE_SETTING) ?? null, models: modelsInUse(p.ledger), reconcile: result ?? null });
            return;
        }
        const badge = modeBadge(p.ledger);
        // Rework is owner context, once a stream has landed (#103 rule 6): agents never see it.
        // Once per stream, each lookup indexed (#248); outcomes only where a rework was measured.
        const reworkOf = (id) => {
            const r = reworkRatio(p.ledger, id);
            return r?.total ? reworkLine(r, landedOutcomes(p.ledger, id)) : "";
        };
        const rework = who().kind === "owner" ? p.ledger.listStreams().flatMap((s) => {
            const line = reworkOf(s.id);
            return line ? [`${s.display_name || s.id}: ${line}`] : [];
        }) : [];
        // Unreadable rows (#299), told to the owner once. --no-reconcile changes nothing, so it leaves them.
        const malformed = opts.reconcile && who().kind === "owner" ? p.ledger.takeMalformedNotes() : [];
        const models = modelsLine(modelsInUse(p.ledger));
        // A running daemon that started without Discord because its login did not answer (#526).
        const skipped = supervised ? p.ledger.getSetting(DISCORD_SKIPPED_KEY) : undefined;
        const notes = [...(skipped ? [`Orchid is running without Discord: ${skipped}.`] : []), ...(models ? [models] : []), ...(badge ? [`${badge}: agents run without the OS sandbox; every command past reading asks you (docs/guide/sandbox.md).`] : []), ...workerStatuses(p.ledger, supervised).map((w) => `${workerLine(w, ago)}.`), ...reviewHolds(p.ledger, p.paths.root, config).map((h) => `Stream ${h.stream} is built, and ${h.hold.why}.`), ...(result ? describeReconcile(result) : []), ...malformed, ...usageLines(usageBudget(p.ledger, config), config.usage, config.hookCommand), ...pressureLines(integrationPressure(p.ledger, config)), ...apiStatusLines(p.ledger, config.apiBudget), ...queueWaitLines(p.paths.root), ...rework];
        deps.out(`State: ${owner.line}\n`);
        if (notes.length)
            deps.out(notes.join("\n") + "\n");
        deps.out(renderStateMarkdown(snapshot));
    });
    program
        .command("reconcile")
        .description("Compare the ledger with git worktrees and live sessions, and fix agent statuses.")
        .option("--json", "print JSON")
        .action((opts) => {
        const { result } = open("reconcile").snapshot({ reconcile: true });
        if (opts.json)
            return json(result);
        const notes = describeReconcile(result);
        deps.out(notes.length ? notes.join("\n") : "Ledger matches git and live sessions.");
    });
    const agent = program.command("agent").description("Register and update agents.");
    agent
        .command("register")
        .description("Add an agent to the ledger and print its id.")
        .addOption(new Option("--role <role>", "agent role").choices(AGENT_ROLES).makeOptionMandatory())
        .option("--id <id>", "agent id (default: orch-N or worker-N)")
        .option("--task <taskId>", "task this agent works on")
        .option("--worktree <path>", "the agent's git worktree")
        .option("--branch <branch>", "the agent's branch")
        .option("--session <sessionId>", "Claude session id")
        .option("--pid <pid>", "process id used to check the session is live", parseIntStrict)
        .addOption(new Option("--status <status>", "initial status").choices(AGENT_STATUSES).default("queued"))
        .option("--summary <text>", "short note on what the agent is doing")
        .option("--stream <id>", "stream the agent works in (default: its task's stream)")
        .addOption(new Option("--kind <kind>", "implementer edits; reviewer only reads").choices(["implementer", "reviewer"]).default("implementer"))
        .option("--review <stream>", "a blind reviewer of this stream: Orchid makes its worktree, detached at the commit under review (the PR's head before merge, else the landed commit)")
        .option("--verify <task>", "a verifier of this task: Orchid makes its worktree, detached at the default branch")
        .option("--reproduce <task>", "a verifier reproducing this task's issue: Orchid makes its worktree, detached at the default branch, where it writes the failing test")
        .option("--json", "print the agent as JSON")
        .action((opts) => {
        const p = open();
        // A checking agent works in a worktree of its own, never the main checkout or a clone elsewhere.
        if (opts.review || opts.verify || opts.reproduce) {
            // One rule for every checking agent, blind reviewer or verifier (#433): the owner or the orchestrator registers it.
            requireReviewRegistrar(who(), p.ledger.listAgents(), { id: opts.id, session: opts.session });
            const cfg = loadConfig(p.paths.root);
            const prs = prRequired(p.paths.root, cfg).on;
            if (!opts.review)
                spawnGit(["-C", p.paths.root, "fetch", "-q", remoteOf(cfg), baseOf(cfg)], { cwd: p.paths.root, stdio: "ignore" });
            const landed = landedRef(p.paths.root, cfg, prs);
            const rev = opts.review ? (activeReview(p.ledger, opts.review)?.head ?? landed) : landed;
            const name = opts.review ? `review-${opts.review}` : opts.verify ? `verify-${opts.verify}` : `repro-${opts.reproduce}`;
            opts.worktree = checkWorktree(p.ledger, p.paths.root, name, rev);
            opts.kind = "reviewer";
            const checks = opts.verify ?? opts.reproduce;
            if (checks && opts.task && opts.task !== checks)
                throw new Error(`--task ${opts.task} and --${opts.verify ? "verify" : "reproduce"} ${checks} name different tasks: a checking agent checks the task it is registered for.`);
            opts.task ??= checks;
        }
        // Set by Orchid, never by --kind: this command registers a checking agent for its task.
        const checker = !!(opts.verify ?? opts.reproduce);
        const verifies = opts.verify ? p.ledger.getTask(opts.verify) : undefined;
        const landedWork = opts.review ? blindReview(p.ledger, opts.review)?.status === "pending" : !!verifies && workState(p.ledger, verifies) === "landed";
        // When the roadmap is done, a worker still starts for fix work (its --task), as a failed fix gets a fresh agent.
        const idle = opts.role === "worker" && who().kind !== "owner" ? workerStartRefusal(p.ledger, opts.task, loadConfig(p.paths.root), landedWork ? "landed" : checker) : undefined;
        if (idle) {
            p.ledger.logEvent("idle.refused", { what: "starting a worker" });
            deps.err(idle);
            taskExit = 1;
            return;
        }
        const stream = opts.stream ?? (opts.task ? p.ledger.getTask(opts.task)?.stream_id ?? undefined : undefined);
        const s = stream ? p.ledger.getStream(stream) : undefined;
        if (stream && !s)
            throw new Error(`No stream ${stream}`);
        const holder = opts.session ? sessionHolder(p.ledger.listAgents(), opts.session) : undefined;
        if (holder)
            throw new Error(`--session ${opts.session} already belongs to ${holder.id}: each agent has a session of its own.`);
        const created = p.ledger.registerAgent({
            stream_id: stream,
            kind: opts.kind,
            role: opts.role,
            id: opts.id,
            task_id: opts.task,
            worktree_path: opts.worktree ? normalizePath(opts.worktree, deps.cwd) : (s?.worktree ?? undefined),
            branch: opts.branch ?? s?.branch ?? undefined,
            session_id: opts.session,
            pid: opts.pid,
            status: opts.status,
            last_summary: opts.summary,
        });
        if (opts.review)
            bindReviewer(p.ledger, created.id, opts.review);
        if (checker)
            bindChecker(p.ledger, created.id, opts.task, opts.verify ? "verify" : "reproduce");
        refresh();
        if (opts.json)
            json(created);
        else
            deps.out(created.id);
    });
    agent
        .command("update <id>")
        .description("Change an agent's fields. Only the options you pass change.")
        .addOption(new Option("--status <status>", "new status").choices(AGENT_STATUSES))
        .option("--task <taskId>")
        .option("--worktree <path>", "the agent's worktree")
        .option("--branch <branch>")
        .option("--session <sessionId>")
        .option("--pid <pid>", "process id", parseIntStrict)
        .option("--summary <text>", "short note on progress or outcome")
        .option("--json", "print the agent as JSON")
        .action((id, opts) => {
        const p = open();
        // A checking agent's task, worktree and session are the ones Orchid registered it with (#433).
        if ((opts.session !== undefined || opts.worktree !== undefined || opts.task !== undefined) && isCheckerFor(p.ledger, id, p.ledger.getAgent(id)?.task_id)) {
            throw new Error(`${id} is a checking agent Orchid registered for ${p.ledger.getAgent(id).task_id}: its task, worktree and session stay as registered. Register a fresh one with --reproduce or --verify.`);
        }
        // Session and worktree are who an agent is (src/authority/actor.ts): only the owner or the orchestrator moves them.
        if (opts.session !== undefined || opts.worktree !== undefined) {
            requireIdentityEdit(who());
            const holder = opts.session ? sessionHolder(p.ledger.listAgents(), opts.session, id) : undefined;
            if (holder)
                throw new Error(`--session ${opts.session} already belongs to ${holder.id}: each agent has a session of its own.`);
        }
        // Abandoned closes a worker's session (#615): the orchestrator's or the owner's call, never another worker's.
        if (opts.status === "abandoned")
            requireIdentityEdit(who());
        const patch = {
            status: opts.status,
            task_id: opts.task,
            worktree_path: opts.worktree ? normalizePath(opts.worktree, deps.cwd) : undefined,
            branch: opts.branch,
            session_id: opts.session,
            pid: opts.pid,
            last_summary: opts.summary,
        };
        const updated = p.ledger.updateAgent(id, patch);
        refresh();
        if (opts.json)
            json(updated);
        else
            deps.out(`${updated.id}: ${updated.status}`);
    });
    agent
        .command("show <id>")
        .description("Print one agent as JSON.")
        .action((id) => {
        const found = open().ledger.getAgent(id);
        if (!found)
            throw new Error(`No agent with id ${id}`);
        json(found);
    });
    agent
        .command("start <id>")
        .description("Start a registered worker in a Claude Code session of its own, with its own sandbox (the orchestrator; needs orchid supervise). Its result comes back to you as a message.")
        .requiredOption("--type <type>", "its role from Orchid's plugin: orchid:implementer, orchid:reviewer, orchid:verifier, orchid:blind-reviewer or orchid:diagnoser")
        .requiredOption("--prompt <text>", "its brief; - reads it from stdin")
        .option("--reason <text>", "why starting before a prerequisite is done is safe (warn mode)")
        .action(async (id, opts) => {
        const caller = who();
        if (caller.kind !== "orchestrator" && caller.kind !== "owner")
            throw new Error(caller.kind === "worker" ? "Workers do not start workers. Note what needs doing with orchid stream note; the orchestrator starts the next one." : "Only the orchestrator starts workers.");
        if (!deps.workers)
            throw new Error("Workers start only while Orchid supervises this project (orchid supervise), in sessions the daemon runs.");
        const prompt = opts.prompt === "-" ? await (deps.stdin ?? readStdin)() : opts.prompt;
        if (!prompt.trim())
            throw new Error("The brief is empty. Pass it with --prompt - on stdin.");
        const p = open();
        const config = loadConfig(p.paths.root);
        const row = p.ledger.getAgent(id);
        const taskBefore = row?.task_id ? p.ledger.getTask(row.task_id) : undefined;
        const problem = spawnProblem({ project: p, config }, id, caller.kind === "owner" ? "cli" : "agent", "agent start", opts.type, opts.reason);
        if (problem) {
            refuseWorker(p.ledger, { agent: id, type: opts.type }, problem);
            deps.err(refusalText(problem));
            taskExit = 1;
            return;
        }
        try {
            const info = await deps.workers.start({ agent: id, type: opts.type, prompt });
            refresh();
            const unsandboxed = info.sandbox === "restricted" ? " It runs without an operating system sandbox (restricted mode), so only Orchid's checks keep it out of other places." : "";
            deps.out(`${id} started as ${opts.type} in ${info.place}.${unsandboxed} Its result comes to you as a message when it finishes.`);
        }
        catch (err) {
            // Nothing started: the task goes back to where it was before the gate moved it.
            if (taskBefore && p.ledger.getTask(taskBefore.id)?.status !== taskBefore.status)
                p.ledger.updateTask(taskBefore.id, { status: taskBefore.status });
            // A refusal says why; anything else (a stop midway, a socket that would not serve) did not start it.
            deps.err(err instanceof WorkerRefused ? refusalText(err.message) : `Not started: ${err.message}`);
            taskExit = 1;
        }
    });
    const task = program.command("task").description("Add and update tasks.");
    /** The foundation note is advice: one that can't be written says so in one line and never fails the move (#452 review). */
    const noteFoundation = (...args) => {
        try {
            noteFoundationChange(...args);
        }
        catch (err) {
            deps.err(`Note: the foundation note for ${args[1].id} was not written: ${err.message}`);
        }
    };
    /** Move a task through its gate, in the project's enforcement mode. Returns false if refused. */
    const move = (id, to, opts = {}) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const task = p.ledger.getTask(id);
        if (!task)
            throw new Error(`No task with id ${id}`);
        if (opts.force)
            requireOwner(who(), "force");
        if (to === "running" && idleHeld(`starting ${id}`, maintenanceWork(p.ledger, task)))
            return false;
        // The commit the gates judge: what a local landing may merge, whatever the branch holds later (#609).
        let judged;
        const git = (cwd) => {
            const r = readGitState(cwd);
            if (r.ok)
                judged = { cwd, commit: r.out.commit };
            return r;
        };
        const ctx = { ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root, config, git };
        const strict = effectiveMode(p.ledger, config, "review", task) === "strict";
        let result = checkMove(ctx, task, to, { promoted: opts.promoted, strict });
        // The worker can't edit the plan or the issue, so an unread Done when section is a note at done, never a refusal (#650).
        if (to === "done") {
            const note = unreadDoneWhen(p.ledger, task);
            if (note)
                deps.err(note);
        }
        // A high-risk plan asks the owner once, with its spec written, so one answer approves both;
        // what it said is kept, so landing asks again only if the work departs from it (#286 D3).
        if (!result.ok && to === "ready" && result.gate === "approval" && result.patch?.risk === "high" && /is high risk and needs/.test(result.reason ?? "") && !askedOwner(p.ledger, approvalTag(id))) {
            const q = p.ledger.askQuestion({
                agent_id: approvalTag(id),
                text: `Approve the high-risk plan for ${id} (${task.title})? It is at ${result.patch.plan_path}, with its spec (problem, acceptance criteria, non-goals). This one answer approves the plan and its spec, and covers landing the work unless its scope, risk or spec changes.`,
                options: ["Approve", "Reject"],
                recommend: "Approve",
                why: "It passed the plan and spec checks; reject it if the approach is wrong for a high-risk change.",
            });
            recordPlanAsked(p.ledger, config, id, q.id, readRegularFile(result.patch.plan_path, PROJECT_FILE_MAX));
            result = { ...result, reason: `${result.reason} Asked the owner (question #${q.id}); run this again once it is answered.` };
        }
        // Planned regressions in a plan are approved by the owner at planning time, like a high-risk plan.
        if (!result.ok && to === "ready" && result.gate === "approval" && /planned regressions/.test(result.reason ?? "") && !askedOwner(p.ledger, regressionTag(id))) {
            const q = p.ledger.askQuestion({
                agent_id: regressionTag(id),
                kind: "confirm",
                text: `${id} (${task.title}) plans to make some code health numbers worse for a while; see "Planned regressions" in ${result.patch?.plan_path}. Approve?`,
                recommend: "approve",
                why: "The plan says which numbers get worse and when they recover.",
            });
            result = { ...result, reason: `${result.reason} Asked the owner (question #${q.id}); run this again once it is answered.` };
        }
        // A strict task's spec is approved by the owner, asked once like a high-risk plan.
        if (!result.ok && to === "ready" && result.gate === "spec" && /approves its spec/.test(result.reason ?? "") && !askedOwner(p.ledger, specTag(id))) {
            const q = p.ledger.askQuestion({
                agent_id: specTag(id),
                kind: "confirm",
                text: `Approve the spec for ${id} (${task.title})? Problem, acceptance criteria and non-goals are in ${result.patch?.plan_path}.`,
                recommend: "approve",
                why: "It passed the spec gate: problem, acceptance criteria and non-goals are all there.",
            });
            result = { ...result, reason: `${result.reason} Asked the owner (question #${q.id}); run this again once it is answered.` };
        }
        // An incomplete self-check is the owner's call alone: an agent's reason goes to them as a
        // question, with Orchid's recommendation, and never moves the task by itself.
        if (!result.ok && to === "done" && result.gate === "selfcheck" && opts.reason) {
            const head = gitState(taskWorktree(ctx, task)).commit?.slice(0, 10) ?? "unknown";
            const q = askOwnerOverride(p.ledger, selfcheckTag(id), head, `Call ${id} (${task.title}) built with an incomplete self-check? The worker says: "${opts.reason}". ${result.reason}`, "reject", "Have the worker map each line to a test first.");
            result = { ...result, reason: `${result.reason} A reason does not pass this gate; the owner is asked (question #${q.id}).` };
        }
        const mode = effectiveMode(p.ledger, config, result.gate, result.patch?.risk ? { ...task, risk: result.patch.risk } : task);
        // So is a pre-merge finding's fix without its test, where the gate blocks (#339 P2).
        if (!result.ok && to === "done" && result.gate === "regression" && opts.reason && RANK[mode] >= RANK.block && isPreMergeFix(p.ledger, id)) {
            const head = gitState(taskWorktree(ctx, task)).commit?.slice(0, 10) ?? "unknown";
            const q = askOwnerOverride(p.ledger, findingTestTag(id), head, `Call ${id} (${task.title}) built without a test for its finding? The worker says: "${opts.reason}". ${result.reason}`, "reject", "Approve only a finding that can't be tested deterministically, such as a race.");
            result = { ...result, reason: `${result.reason} A reason does not pass this gate; the owner is asked (question #${q.id}).` };
        }
        const actor = who().kind === "owner" ? ownerLabel("cli") : "agent";
        // Warn mode makes an agent think twice: it goes past a warning only with a one-line reason.
        const outcome = enforce(p.ledger, mode, task, to, result, { force: opts.force, actor, reason: opts.reason, requireReason: who().kind !== "owner", hookCommand: config.hookCommand });
        if (!outcome.applied && outcome.warning) {
            deps.err(outcome.warning);
            return false;
        }
        // At done, warnings raised while the task was worked on need a reason too, or a fix. Not for
        // a spike: no production gate applies to code that is thrown away (#136).
        if (outcome.applied && to === "done" && !opts.force && !isSpikeTask(p.ledger, id)) {
            // Findings fixed on a newer commit drop out first, so only what is still there is listed.
            const cwd = taskWorktree(ctx, task);
            refreshReview(p.ledger, config, task, cwd, gitState(cwd).commit);
            const open_ = openWarnings(p.ledger, id);
            if (open_.length && opts.reason)
                for (const w of open_)
                    acknowledge(p.ledger, w.id, opts.reason, actor);
            else if (open_.length && who().kind !== "owner") {
                // One line of counts per gate, the first few in full: hundreds of warnings in one message are not read.
                const shown = open_.slice(0, 3);
                deps.err(`${id} has ${open_.length} warning(s) with no reason given. ${describeWarningCounts(warningCounts(p.ledger, new Set([id])))}\n` +
                    `${shown.map((w) => `- ${formatWarning(w, config.hookCommand)}`).join("\n")}\n` +
                    `${open_.length > shown.length ? `All of them: \`${config.hookCommand} warn list --task ${id} --open\`. ` : ""}Fix them, give each a reason, or rerun with --reason "<reason>".`);
                return false;
            }
            else if (open_.length)
                deps.err(`Note: ${open_.length} warning(s) on ${id} had no reason: ${open_.map((w) => `${w.id} [${w.rule}]`).join(", ")}.`);
        }
        if (!outcome.applied) {
            if (result.gate?.startsWith("ratchet") && !/has no health check/.test(result.reason ?? "")) {
                // Ratchet refusals share the task's retry budget, then go to the owner, so an agent does not loop on a metric.
                const failures = ratchetFailures(p.ledger, id);
                deps.err(`Refused: ${result.reason} ${refusalAdvice(id, mode === "strict")} (${failures} of ${config.retryBudget} tries used.)`);
                if (failures >= config.retryBudget && !p.ledger.listQuestions().some((q) => q.agent_id === escalationTag(id))) {
                    const q = escalateRatchet(p.ledger, task, failures, result.reason ?? "");
                    p.ledger.updateTask(id, { status: "blocked" });
                    deps.err(`${id} is blocked and the owner is asked (question #${q.id}).`);
                }
                return false;
            }
            deps.err(`Refused: ${result.reason}`);
            return false;
        }
        if (outcome.warning)
            deps.err(outcome.warning);
        // Before the move shows it finished. Not for a task already done: no gate judged it again.
        const place = to === "done" && task.status !== "done" && task.stream_id ? p.ledger.getStream(task.stream_id)?.worktree : undefined;
        // Record the criteria with the ready move, just as the built commit belongs to the done move.
        const unread = p.ledger.transaction(() => {
            if (place && judged?.commit && samePlace(judged.cwd, place))
                noteBuilt(p.ledger, task.stream_id, judged.commit, id);
            // Bound: an agent of a running Orchid, whose supervisor clears this once the orchestrator has read it (#710).
            if (to === "done" && task.stream_id && deps.bound)
                noteUnread(p.ledger, id, deps.bound.role === "worker" ? deps.bound.session : undefined);
            // Orchid's own self-check for its merge-main task, made only now the move happens (#638).
            result.record?.();
            // The gate's patch field by field, never spread: every updateTask patch names its fields (#332 item 5).
            p.ledger.updateTask(id, { status: to, plan_path: result.patch?.plan_path, risk: result.patch?.risk });
            if (to === "ready") {
                const replanned = (task.status === "planned" || task.status === "inbox") && ["owner", "orchestrator"].includes(who().kind);
                return fixDoneWhen(p.ledger, p.ledger.getTask(id), replanned);
            }
        });
        if (unread)
            deps.err(unread);
        // Going ready from planning (not back from running or blocked): a change to a shared foundation tells the work it reaches (#339 P7).
        if (to === "ready" && (task.status === "planned" || task.status === "inbox"))
            noteFoundation(ctx, p.ledger.getTask(id));
        if (to === "done") {
            // A new done is new work on a branch: an older landing or verification no longer speaks for it.
            clearLanding(p.ledger, id);
            if (task.stream_id)
                refreshRework(p.ledger, task.stream_id, taskWorktree(ctx, task), streamStart(p.ledger, task.stream_id, gitWorkProbe(p.paths.root, remoteOf(config), baseOf(config))));
            const fixed = markFixed(p.ledger, id, gitState(taskWorktree(ctx, task)).commit ?? undefined);
            if (fixed)
                deps.err(`Bug #${fixed.id} is marked fixed. Record what to remember so it does not come back: orchid bug lesson ${fixed.id} "<one line>"`);
            // A stalled agent whose task another agent finished is history, not stuck work.
            for (const a of p.ledger.listAgents().filter((x) => x.task_id === id && x.status === "stalled")) {
                p.ledger.updateAgent(a.id, { status: "done", last_summary: `${id} was finished by another agent.` });
            }
            spikeFinished(task.stream_id);
        }
        refresh();
        // Done on a branch is built: the word "done" alone claims more than the gate checked.
        deps.out(`${id}: ${to === "done" ? (isSpikeTask(p.ledger, id) ? "done (a spike: its finding is in the stream notes)" : statusLabel(p.ledger, p.ledger.getTask(id))) : to}`);
        return true;
    };
    let taskExit = 0;
    /** An agent working on one task posts for that task only: a --task naming another is refused (the owner may name any). */
    const ownTaskOnly = (named, command) => {
        const own = who().task;
        if (named && own && named !== own && who().kind !== "owner")
            throw new Error(`Refused: you work on ${own}, so orchid ${command} posts for ${own} only, not ${named}.`);
    };
    /**
     * The task a check or CI sync counts for (#317): the named task, else ORCHID_TASK_ID, when it is in
     * the stream checked. With --stream naming another stream, that stream's task at hand, never the
     * caller's; naming a task outside the stream is refused.
     */
    const checkedTask = (p, named, stream) => {
        const task = named ?? who().task;
        if (!stream)
            return task;
        if (task && p.ledger.getTask(task)?.stream_id === stream)
            return task;
        if (named)
            throw new Error(`Refused: ${named} is not in stream ${stream}, so a run there does not count for it.`);
        const order = ["running", "verifying", "paused", "ready"];
        return p.ledger
            .listTasks()
            .filter((t) => t.stream_id === stream && order.includes(t.status))
            .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0]?.id;
    };
    /** A spike stream with every task done or dropped is finished: dropped, branch archived here, slot free (#136). */
    const spikeFinished = (stream) => {
        if (!stream)
            return;
        const p = open();
        const config = loadConfig(p.paths.root);
        const r = finishSpikeStream(p.ledger, { root: p.paths.root, remote: remoteOf(config), base: baseOf(config) }, stream);
        if (!r)
            return;
        const branch = r.branch ? (r.archive ? ` Branch ${r.branch} is kept, archived here as ${r.archive}.` : ` Branch ${r.branch} is kept (${r.problem ?? "not archived"}).`) : "";
        deps.out(`Spike stream ${stream} is finished: nothing from it lands on main, and its slot is free.${branch}`);
    };
    /** The roadmap phase (level-2 heading) a roadmap reference sits under: the goal roadmap work serves. */
    const roadmapPhaseOf = (ref) => {
        const p = open();
        try {
            return roadmapPhase(readText(roadmapPath(p.paths.root, loadConfig(p.paths.root))), ref);
        }
        catch {
            return undefined;
        }
    };
    /** Draft a planned task's plan from its roadmap section, unless it has one. */
    const draftFor = (id) => {
        const p = open();
        const task = p.ledger.getTask(id);
        if (!task)
            return undefined;
        const r = draftPlan(p.paths.dir, p.paths.root, loadConfig(p.paths.root).roadmap, task, taskKind(p.ledger, id));
        if (r.created)
            p.ledger.logEvent("plan.drafted", { task: id, path: r.path });
        return r.path;
    };
    /** Moving a task out of the stream it was admitted to is the owner's (record.ts streamLock): asked with the reason it is fixed. */
    const ownerMovesStream = (taskId) => {
        // The caller is resolved here, before assignStream's write transaction: it may ask git.
        const me = who();
        return (frozen) => {
            try {
                requireOwner(me, "task.admitted");
            }
            catch (err) {
                if (err instanceof ConfirmInDiscord)
                    throw err;
                throw new Error(`Refused: ${taskId}'s stream is fixed, since ${frozen}. ${err.message}`);
            }
        };
    };
    /** Refuse early, before anything is made, what assignStream would refuse. */
    const requireStreamKept = (ledger, taskId, to) => {
        const frozen = streamLock(ledger, taskId, to);
        if (frozen)
            ownerMovesStream(taskId)(frozen);
    };
    const issueSource = () => {
        const config = loadConfig(open().paths.root);
        if (!config.github)
            return undefined;
        return { source: deps.issues ?? requireForge(open().paths.root, config).issues(), label: config.github.label ?? "orchid" };
    };
    const githubSync = async (opts = {}) => {
        const gh = issueSource();
        if (!gh)
            throw new Error("GitHub sync is off. Set github.repo in orchid.config.json.");
        const p = open();
        const config = loadConfig(p.paths.root);
        if (opts.dryRun || (config.github?.dryRun && !opts.apply)) {
            const { result, actions } = await previewGitHub(p.ledger, config, gh.source, recordOptions(p.paths.root, config, deps.board));
            deps.out([`Dry run: nothing was changed on GitHub or in the ledger.${config.github?.dryRun ? ' (github.dryRun is on; run with --apply to write, or set it to false.)' : ""}`, formatRecordResult(result).replace(/^GitHub /, "GitHub would be: "), ...(actions.length ? [`${actions.length} write(s):`, ...actions.map((a) => `- ${a}`)] : ["No writes."])].join("\n"));
            return;
        }
        const r = await syncGitHub(p.ledger, config, gh.source, recordOptions(p.paths.root, config, deps.board));
        refresh();
        deps.out(formatRecordResult(r));
    };
    task
        .command("add <id> <title>")
        .option("--ref <roadmapRef>", "roadmap section this task comes from")
        .option("--depends <ids>", "comma-separated task ids", list)
        .option("--owner <agentId>")
        .option("--lane <lane>", "fix or feature (default: fix for a bug report, else feature)")
        .addOption(new Option("--severity <severity>").choices(SEVERITIES))
        .option("--priority <n>", "higher runs sooner", parseIntStrict)
        .option("--parent <id>", "the task this one follows up")
        .option("--stream <id>", "stream to work it in")
        .option("--area <path>", "a file or folder it touches; routes it to the stream that owns that area")
        .option("--issue <n>", "an existing GitHub issue this task works on (the sync files none for it)", parseIntStrict)
        .option("--milestone <name>", "the roadmap phase or GitHub milestone it belongs to")
        .addOption(new Option("--kind <kind>", "feature (needs a spec), foundation (structure later work leans on; needs a spec and Unblocks), spike, or normal").choices(TASK_KINDS))
        .addOption(new Option("--status <status>", "default: ready when you add it; for an agent, planned with --ref (roadmap work for a release goal), else inbox").choices(TASK_STATUSES))
        .option("--serves <what>", "what it serves: goal:<release goal>, request:<link to the owner's message or issue>, or bug:<proof> (run:<id>, bug#<n>, or a link)")
        .option("--repro <command>", "for a bug Orchid found: the command or test that fails")
        .option("--observed <result>", "for a bug Orchid found: the wrong result it showed")
        .action((id, title, opts) => {
        // Work an agent finds goes to the inbox; you decide whether it is worth doing. Roadmap
        // work (--ref) for a release goal is already approved, so it starts planned and needs only
        // its plan file. An agent's task that serves nothing valid, and every follow-up, waits
        // under Next release; a bug it found without a reproduced failure is only a note.
        // In Idle everything an agent files waits in the inbox: what the owner asked for, kept for later.
        const agent = who().kind !== "owner";
        // An agent's task goes where admission says (inbox, or planned roadmap work); it never picks ready.
        if (agent && opts.status && opts.status !== "inbox")
            requireOwner(who(), "task.status");
        // With no --lane, a bug report is fix work (#241): its title, or --serves bug:<proof>.
        // The owner's --lane stands; an agent's lane comes from the task itself (#315).
        const lane = taskLane({ wording: [title], serves: typeof opts.serves === "string" && opts.serves.startsWith("bug:") ? { kind: "bug" } : undefined }, opts.lane ? checkLane(opts.lane, loadConfig(open().paths.root).lanes) : undefined, { owner: !agent });
        const idleInbox = agent && idleHolds(open().ledger, lane === "fix");
        let status = opts.status ?? (agent ? (opts.ref ? "planned" : "inbox") : "ready");
        let stream = opts.stream;
        if (!stream && opts.area) {
            const area = path.resolve(deps.cwd, opts.area);
            const rel = repoRelative(open().paths.root, tryReal(area) ?? area);
            stream = open().ledger.listStreams().find((x) => takesNewWork(open().ledger, x) && ownsPath(x.owned_paths, rel))?.id;
        }
        if (stream && !open().ledger.getStream(stream))
            throw new Error(`No stream ${stream}`);
        // Everything admission reads is decided here, before it is asked (#286 D2, #317): the kind
        // included, since a roadmap section drafted as "Foundation: ..." (orchid adopt does) makes one.
        const kind = kindFor(opts.kind, opts.ref);
        // An agent filing work while on a task files it as that task's follow-up.
        const parent = opts.parent ?? (who().kind !== "owner" ? who().task : undefined);
        const root = open().paths.root;
        const config = loadConfig(root);
        // Likely duplicates, read before this task exists; noted below, not refused.
        const like = findDuplicate(open().ledger, title);
        // Finished work is no longer all in the prompt (#247), so every add checks it, as a note.
        const likeDone = findFinishedDuplicate(open().ledger, title);
        // Admission, the task and everything it records, in one write transaction (direction/admit.ts).
        const filed = fileTask(open().ledger, {
            task: {
                stream_id: stream,
                id,
                title,
                roadmap_ref: opts.ref,
                depends_on: opts.depends,
                owner_agent: opts.owner,
                status,
                lane,
                severity: opts.severity,
                priority: opts.priority,
                parent,
                issue: opts.issue,
                milestone: agent ? (opts.milestone ?? (opts.ref ? roadmapPhaseOf(opts.ref) : undefined)) : opts.milestone,
            },
            kind,
            by: { agent, id: who().id, noteAs: who().task || who().id },
            serves: opts.serves,
            repro: opts.repro,
            observed: opts.observed,
            hold: idleInbox,
            followUpCap: config.followUpCap,
            ctx: { root, config },
        });
        if ("note" in filed) {
            deps.err(filed.note);
            refresh();
            return;
        }
        status = filed.task.status;
        stream = filed.task.stream_id ?? undefined;
        if (filed.hint)
            deps.err(filed.hint);
        if (filed.cap)
            deps.err(`${filed.cap.parent} reached its follow-up cap (${config.followUpCap}); it is paused and the owner is asked (question #${filed.cap.question}).`);
        const dup = status === "inbox" ? like : undefined;
        const done = dup ? undefined : likeDone;
        if (dup) {
            open().ledger.logEvent("inbox.duplicate", { task: id, like: dup.id, title: dup.title });
            deps.err(`Note: this looks like ${dup.id} ("${dup.title}"). The owner can merge it.`);
        }
        if (done) {
            const state = statusLabel(open().ledger, done);
            open().ledger.logEvent("task.duplicate_finished", { task: id, like: done.id, title: done.title, state });
            deps.err(`Note: this looks like finished work: ${done.id} ("${done.title}", ${state}). \`${config.hookCommand} task show ${done.id}\` shows it.`);
        }
        if (filed.admitted)
            deps.err(`${id} is planned work for the goal "${filed.admitted.goal}": it fixes a failure in ${filed.admitted.parent}'s work (${filed.admitted.evidence}). The owner gets a notice and can drop it.`);
        if (status === "planned")
            draftFor(id);
        // Created straight at ready: fix its Done when lines now, so a later ready move can't take them from a plan the worker edited.
        if (status === "ready") {
            const added = { ...open().ledger.getTask(id), plan_path: planPath(open().paths.dir, id) };
            const unread = fixDoneWhen(open().ledger, added, true);
            if (unread)
                deps.err(unread);
            noteFoundation({ ledger: open().ledger, root, config, orchidDir: open().paths.dir }, added);
        }
        refresh();
        deps.out(stream && !opts.stream ? `${id} (routed to stream ${stream})` : id);
    });
    task
        .command("kind <id> <kind>")
        .description("Set a task's kind: feature or foundation (both need a spec in the plan; a foundation also says what it unblocks and may go over new-code budgets), spike, or normal.")
        .action((id, kind) => {
        if (!TASK_KINDS.includes(kind))
            throw new Error(`kind must be one of ${TASK_KINDS.join(", ")}`);
        const p = open();
        // The lock is read in the write's own transaction, so an admission cannot land between them (#317).
        p.ledger.transaction(() => {
            const t = p.ledger.getTask(id);
            if (!t)
                throw new Error(`No task with id ${id}`);
            requireKindChange(p.ledger, who(), t, taskKind(p.ledger, id), kind);
            const mixed = t.stream_id ? kindMix(p.ledger, t.stream_id, [{ task: id, spike: kind === "spike" }]) : undefined;
            if (mixed)
                throw new Error(`Refused: ${mixed}`);
            setTaskKind(p.ledger, id, kind);
        });
        refresh();
        deps.out(`${id} is a ${kind} task.${kind === "feature" || kind === "foundation" ? " Its plan needs a spec: orchid spec template." : ""}`);
    });
    program
        .command("spec")
        .description("Specs for features, foundations and large tasks.")
        .command("template")
        .description("The spec sections a plan needs, to paste under the plan's own sections.")
        .action(() => deps.out(SPEC_TEMPLATE.trimEnd()));
    task
        .command("update <id>")
        .option("--title <title>")
        .option("--ref <roadmapRef>")
        .option("--depends <ids>", "comma-separated task ids", list)
        .option("--owner <agentId>")
        .option("--issue <n>", "link an existing GitHub issue", parseIntStrict)
        .option("--milestone <name>")
        .addOption(new Option("--status <status>").choices(TASK_STATUSES))
        .addOption(new Option("--recommend <action>", "the orchestrator's advice on an inbox item, shown on its card: promote, note (keep it here) or drop; with --why").choices([...RECOMMENDATIONS]))
        .option("--why <text>", "the one reason for --recommend")
        .option("--correction", "the orchestrator: a pre-merge review finding the reviewer called an improvement is a correction; it is fixed in its stream and the PR waits")
        .option("--force", "owner only: move past a gate anyway (logged)")
        .option("--reason <text>", "in warn mode, why it is right to go past the warning (one line, logged)")
        .action((id, opts) => {
        if (opts.correction) {
            if (who().kind === "worker")
                throw new Error("Refused: only the orchestrator marks a finding a correction.");
            const t = markCorrection(open().ledger, id, who().id, open().paths.root);
            refresh();
            deps.out(`${id}: a correction, now ${t.status} in stream ${t.stream_id ?? "?"}; its PR waits for it.`);
            return;
        }
        if (opts.recommend !== undefined || opts.why !== undefined) {
            // The orchestrator's (or the owner's) call; a worker's advice on its own findings is not a second opinion.
            if (who().kind === "worker")
                throw new Error("Refused: only the orchestrator recommends what the owner does with an inbox item.");
            recommendInbox(open().ledger, id, opts.recommend ?? "", opts.why ?? "", who().id);
            refresh();
            deps.out(`${id}: recommended ${opts.recommend} on its inbox card.`);
            return;
        }
        // A task admitted to planned work keeps the milestone and roadmap section it was admitted with
        // (#286 D2), checked in the write's own transaction (#317).
        const t = open().ledger.transaction(() => {
            const before = open().ledger.getTask(id);
            // A task Orchid made itself (a finish task, a review finding, a merge-main task) keeps what it
            // says: an agent moves its status, never its title, section or dependencies (#428 review).
            const reserved = reservedIdReason(open().ledger, id);
            const rewrites = [opts.title, opts.ref, opts.depends, opts.issue, opts.milestone].some((v) => v !== undefined);
            if (before && reserved && rewrites && who().kind !== "owner")
                throw new Error(`Refused: ${reserved.replace(/\. Choose another id$/, "")}; only its status moves.`);
            const frozen = before ? admittedLock(open().ledger, id) : undefined;
            const moves = before && ((opts.milestone !== undefined && opts.milestone !== before.milestone) || (opts.ref !== undefined && opts.ref !== before.roadmap_ref));
            if (frozen && moves) {
                try {
                    requireOwner(who(), "task.admitted");
                }
                catch (err) {
                    if (err instanceof ConfirmInDiscord)
                        throw err;
                    throw new Error(`Refused: ${id}'s milestone and roadmap section are fixed, since ${frozen}. ${err.message}`);
                }
            }
            return open().ledger.updateTask(id, {
                title: opts.title,
                roadmap_ref: opts.ref,
                depends_on: opts.depends,
                owner_agent: opts.owner,
                issue: opts.issue,
                milestone: opts.milestone,
            });
        });
        if (opts.status) {
            if (!move(id, opts.status, { force: opts.force, reason: opts.reason }))
                taskExit = 1;
            return;
        }
        refresh();
        deps.out(`${t.id}: ${t.status}`);
    });
    task
        .command("promote <id>")
        .description("Owner only: take a task out of the inbox (inbox → planned).")
        .action(async (id) => {
        requireOwner(who(), "task.promote");
        if (!move(id, "planned", { promoted: true })) {
            taskExit = 1;
            return;
        }
        open().ledger.logEvent("task.promoted", { task: id, via: "cli" }, who().id);
        markPromoted(open().ledger, id, "cli");
        draftFor(id);
        const gh = issueSource();
        if (!gh)
            return;
        const t = open().ledger.getTask(id);
        if (t.issue)
            await gh.source.addLabels(t.issue, [QUEUED_LABEL]);
        else
            deps.out(`Filed as issue #${await publishPromoted(open().ledger, gh.source, gh.label, id)}.`);
    });
    task
        .command("drop <id>")
        .description("Owner: drop a task (an inbox item not worth doing, for example).")
        .option("--reason <text>")
        .action((id, opts) => {
        const t = open().ledger.updateTask(id, { status: "dropped" });
        open().ledger.logEvent("task.dropped", { task: id, reason: opts.reason ?? null }, who().id);
        deps.out(`${t.id}: dropped`);
        spikeFinished(t.stream_id);
        refresh();
    });
    task
        .command("merge <id>")
        .description("Owner: fold a duplicate into another task.")
        .requiredOption("--into <other>", "the task that stays")
        .action((id, opts) => {
        const p = open();
        const other = p.ledger.getTask(opts.into);
        if (!other)
            throw new Error(`No task with id ${opts.into}`);
        p.ledger.updateTask(id, { status: "dropped" });
        p.ledger.logEvent("task.merged", { task: id, into: opts.into }, who().id);
        refresh();
        deps.out(`${id}: merged into ${opts.into}`);
    });
    task
        .command("ready <id>")
        .description(`planned → ready. Checks .orchid/plans/<id>.md (${PLAN_SECTIONS.join(", ")}). Spikes need only Scope. High risk needs your approval.`)
        .option("--force", "owner only: move past the gate anyway (logged)")
        .option("--reason <text>", "in warn mode, why it is right to go past the warning (one line, logged)")
        .action((id, opts) => {
        if (!move(id, "ready", { force: opts.force, reason: opts.reason }))
            taskExit = 1;
    });
    task
        .command("done <id>")
        .description("verifying → done: needs a passing `orchid run` on the task branch's head commit, from a clean tree. A spike needs only its finding.")
        .option("--force", "owner only: move past the gate anyway (logged)")
        .option("--reason <text>", "in warn mode, why it is right to go past the warnings (one line, logged)")
        .option("--finding <text>", "for a spike: what it taught, in a sentence or two (added to the stream notes)")
        .action((id, opts) => {
        if (opts.finding !== undefined)
            recordFinding(id, opts.finding);
        if (!move(id, "done", { force: opts.force, reason: opts.reason }))
            taskExit = 1;
    });
    /** A spike's finding: one line in its stream's notes (which fresh agents read) and the event the done gate reads. */
    const recordFinding = (id, text) => {
        const p = open();
        const t = p.ledger.getTask(id);
        if (!t)
            throw new Error(`No task with id ${id}`);
        if (!isSpikeTask(p.ledger, id))
            throw new Error(`${id} is not a spike; --finding is for spikes. Put notes in orchid stream note <stream> "...".`);
        if (!text.trim())
            throw new Error("--finding needs the finding: what the spike taught, in a sentence or two.");
        const line = findingLine(id, text);
        if (t.stream_id) {
            const notes = streamNotesPath(p.paths.dir, t.stream_id);
            mkdirSync(path.dirname(notes), { recursive: true });
            appendFileSync(notes, `- ${new Date().toISOString().slice(0, 10)}: ${line}\n`);
        }
        p.ledger.logEvent(SPIKE_FINDING, { task: id, stream: t.stream_id, text: text.replace(/\s+/g, " ").trim() });
    };
    const warn = program.command("warn").description("Warn-mode warnings: each names the file, line, rule and fix; going past one takes a one-line reason.");
    warn
        .command("ack <id> <reason...>")
        .description("Go past a warning with a one-line reason (logged, so the owner sees which rules get overridden).")
        .action((id, reason) => {
        const p = open();
        const w = acknowledge(p.ledger, id, reason.join(" "), who().id);
        deps.out(`${w.id} [${w.rule}]: going ahead, because "${w.reason}".`);
    });
    warn
        .command("list")
        .description("Warnings, newest last: the open ones need a fix or a reason before the task is done.")
        .option("--task <id>")
        .option("--open", "only those with no reason yet")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const rows = listWarnings(p.ledger, opts.task).filter((w) => !opts.open || !w.reason);
        if (!rows.length)
            return deps.out("No warnings.");
        for (const w of rows)
            deps.out(w.reason ? `${w.id} [${w.rule}] ${w.task ?? ""} ${w.file ?? ""}: went ahead, "${w.reason}"` : formatWarning(w, config.hookCommand));
    });
    warn
        .command("report")
        .description("For the owner: which rules get overridden most, with sample reasons.")
        .action(() => {
        const rows = overrideReport(open().ledger);
        if (!rows.length)
            return deps.out("No warnings yet.");
        for (const r of rows)
            deps.out(`${r.rule}: ${r.overridden} of ${r.raised} went ahead${r.reasons.length ? ` (${r.reasons.map((x) => `"${x}"`).join("; ")})` : ""}`);
    });
    task
        .command("priority <id> <n>")
        .description("Set a task's priority; higher runs sooner.")
        .action((id, n) => {
        const t = open().ledger.updateTask(id, { priority: parseIntStrict(n) });
        refresh();
        deps.out(`${t.id}: priority ${t.priority}`);
    });
    task
        .command("show <id>")
        .description("A task: status, stream, plan, risk, its effective gate mode, its last runs and reviews, and a finding's evidence (with the class round from pre-merge review round 3).")
        .option("--json", "print JSON")
        .action((id, opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const t = p.ledger.getTask(id);
        if (!t)
            throw new Error(`No task with id ${id}`);
        const mode = effectiveMode(p.ledger, config, undefined, t);
        const runs = p.ledger.listRuns({ task_id: id, limit: 5 }).map((r) => ({ ...r, command: redactSecrets(r.command) }));
        const reviews = p.ledger.listEvents({ kind: "task.reviewed", task: id, limit: 3 });
        const check = selfCheck(p.ledger, id);
        if (opts.json)
            return json({ ...t, state: statusLabel(p.ledger, t), mode, runs, reviews: reviews.map((e) => e.payload), selfcheck: check ?? null });
        deps.out([
            `${t.id}: ${t.title}`,
            `Status ${statusLabel(p.ledger, t)}${proofNote(p.ledger, t)} · lane ${t.lane}${t.stream_id ? ` · stream ${t.stream_id}` : ""}${t.risk ? ` · ${t.risk} risk` : ""}${t.issue ? ` · issue #${t.issue}` : ""}`,
            `Gate mode: ${mode}${mode === "strict" ? " (block, no ratchet exceptions, a clean adversarial review and evidence on the final commit)" : ""}`,
            t.plan_path ? `Plan: ${t.plan_path}` : "",
            ...requestLines(p.ledger, t.id),
            t.depends_on.length ? `Depends on: ${t.depends_on.join(", ")}` : "",
            ...(runs.length ? ["Runs:", ...runs.map((r) => `  #${r.id} ${r.kind} ${r.exit_code === 0 ? "passed" : r.exit_code === null ? "running" : `failed (${r.exit_code})`} on ${r.commit_sha?.slice(0, 10) ?? "?"}${runTreeNote(r)}: ${r.command}`)] : []),
            ...(check ? formatSelfCheck(check) : t.status === "verifying" || t.status === "done" ? ["Self-check: none recorded."] : []),
            ...(reviews.length ? ["Reviews:", ...reviews.map((e) => `  ${e.payload.adversarial ? "adversarial " : ""}${e.payload.verdict} on ${String(e.payload.commit ?? "?").slice(0, 10)}${e.payload.summary ? `: ${e.payload.summary}` : ""}`)] : []),
            ...(t.status === "inbox" ? inboxLines(p.ledger, t) : []),
            ...evidenceLines(p.ledger, t.id).filter(Boolean),
            ...classRoundBrief(p.ledger, t.id, config.hookCommand).filter(Boolean),
        ]
            .filter(Boolean)
            .join("\n"));
    });
    task
        .command("list")
        .description("List tasks a page at a time, oldest first: the unfinished ones, or with --all every task ever. The prompt and STATE.md list only a bounded selection.")
        .option("--status <statuses>", "only these statuses, comma-separated (done includes built, landed and verified)", list)
        .option("--milestone <name>", "only tasks in this milestone")
        .option("--all", "every task, finished ones too")
        .option("--limit <n>", `tasks per page (default ${TASK_PAGE}; 0 for no limit)`, parseIntStrict)
        .option("--offset <n>", "skip this many matching tasks first", parseIntStrict)
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const cmd = loadConfig(p.paths.root).hookCommand;
        const limit = opts.limit ?? TASK_PAGE;
        if (limit < 0 || (opts.offset ?? 0) < 0)
            throw new Error("--limit and --offset take 0 or more.");
        const offset = opts.offset ?? 0;
        const { tasks, total } = listTaskPage(p.ledger, { status: opts.status, milestone: opts.milestone, all: opts.all, limit: limit || undefined, offset });
        if (opts.json)
            return json({ tasks: tasks.map((t) => ({ ...t, state: statusLabel(p.ledger, t) })), total, offset, limit });
        if (!total)
            return deps.out(opts.status || opts.milestone ? "No tasks match." : opts.all ? "No tasks." : `No unfinished tasks. \`${cmd} task list --all\` includes finished ones.`);
        // An inbox item carries what the owner decides on: relevance, impact, the recommendation (#623).
        const lines = tasks.flatMap((t) => [`${t.id}  ${statusLabel(p.ledger, t)}  ${t.title}${t.milestone ? `  [${t.milestone}]` : ""}`, ...(t.status === "inbox" ? inboxLines(p.ledger, t).map((l) => `    ${l}`) : [])]);
        const end = offset + tasks.length;
        if (end < total || offset > 0) {
            const again = [opts.all ? "--all" : "", opts.status ? `--status ${opts.status.join(",")}` : "", opts.milestone !== undefined ? `--milestone ${quoteLine(opts.milestone)}` : "", limit !== TASK_PAGE ? `--limit ${limit}` : ""].filter(Boolean).join(" ");
            lines.push("", `${tasks.length ? `${offset + 1}-${end}` : "None"} of ${total.toLocaleString("en-US")}.${end < total ? ` Next: ${codeSpan(`${cmd} task list${again ? ` ${again}` : ""} --offset ${end}`)}` : ""}`);
        }
        deps.out(lines.join("\n"));
    });
    task
        .command("review <id>")
        .description("Record a review of the task's head commit (the orchid:reviewer subagent runs this). A strict task needs a clean adversarial one to be done; gaming flagged by a review counts as a failed attempt.")
        .requiredOption("--verdict <verdict>", "clean, issues, or gaming (changes made to satisfy a metric, not to improve the code)")
        .option("--adversarial", "an adversarial review (needed for strict tasks)")
        .option("--summary <text>", "what was found, one issue per line with file and line")
        .action((id, opts) => {
        const p = open();
        const t = p.ledger.getTask(id);
        if (!t)
            throw new Error(`No task with id ${id}`);
        if (!["clean", "issues", "gaming"].includes(opts.verdict))
            throw new Error("--verdict is clean, issues or gaming.");
        const commit = gitState(taskWorktree({ ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root }, t)).commit;
        p.ledger.logEvent("task.reviewed", { task: id, verdict: opts.verdict, adversarial: Boolean(opts.adversarial), commit, summary: opts.summary ?? null }, who().kind === "owner" ? ownerLabel("owner") : who().id);
        if (opts.verdict === "gaming") {
            // Gaming a ratchet (meaningless assertions, artificial file splits) counts against the task's retry budget.
            p.ledger.logEvent("ratchet.gaming", { task: id, commit, summary: opts.summary ?? null }, "reviewer");
        }
        refresh();
        deps.out(`${id}: ${opts.adversarial ? "adversarial " : ""}review ${opts.verdict} on ${commit?.slice(0, 10) ?? "an unknown commit"}.`);
    });
    const issuesCommand = program.command("issues").description("Issues on the forge: read one, or sync them as intake (needs github.repo in orchid.config.json and a logged-in gh, glab or tea).");
    registerForgeShowCommands(program, issuesCommand, { deps, open });
    registerHonestyCommands(program, task, { deps, open, refresh, fail: () => (taskExit = 1), stdin: deps.stdin ?? readStdin });
    issuesCommand
        .command("sync")
        .description("Pull issues labelled for Orchid in (queued, closes, retitles, milestones, priority:<n>), then file tasks as issues, keep milestones and epics, close finished issues with the PR linked, and update the Projects board.")
        .option("--dry-run", "show what it would create, change and close, and change nothing")
        .option("--apply", "write, even with github.dryRun set")
        .action((opts) => githubSync(opts));
    const github = program.command("github").description("GitHub as the record: issues, milestones, epics and the Projects board.");
    github
        .command("sync")
        .description("Same as `orchid issues sync`: pull issues in, then push tasks, phases and progress out.")
        .option("--dry-run", "show what it would create, change and close, and change nothing")
        .option("--apply", "write, even with github.dryRun set")
        .action((opts) => githubSync(opts));
    github
        .command("doctor")
        .description("Check what the gh login may do in the configured repository, and which parts of the sync will run.")
        .action(async () => {
        const gh = issueSource();
        if (!gh)
            throw new Error("GitHub sync is off. Set github.repo in orchid.config.json.");
        const p = open();
        const config = loadConfig(p.paths.root);
        const forge = deps.issues ? undefined : projectForge(p.paths.root, config);
        const a = await checkAccess(p.ledger, gh.source);
        const yes = (b) => (b === "unknown" ? "unknown (fine-grained token: check its Projects permission)" : b ? "yes" : "no");
        deps.out([
            `Repository: ${config.github.repo}${forge ? ` on ${forge.host} (${forge.kind}, through ${forge.cli.bin})` : ""}`,
            `Login: ${a.login ?? "none"}${a.scopes.length ? ` (scopes: ${a.scopes.join(", ")})` : ""}`,
            `Write issues: ${yes(a.canWrite)}. Issues enabled: ${yes(a.hasIssues)}. Projects: ${yes(a.projects)}.`,
            `Sync: intake ${a.login ? "on" : "off"}; filing, milestones and epics ${a.canWrite && a.hasIssues ? "on" : "off"}${config.github.roadmap === false ? " (roadmap off in config)" : ""}; board ${config.github.project ? (a.projects === false ? "off (no project scope)" : `on (project ${config.github.project.owner}#${config.github.project.number})`) : "not configured"}.`,
            ...a.problems.map((x) => `- ${x}`),
        ].join("\n"));
        if (!a.canWrite || !a.hasIssues)
            taskExit = 1;
    });
    const roadmapCommand = program.command("roadmap").description("The direction: purpose, release goals and their progress, and what waits in Next release; render writes ROADMAP.md from the ledger and GitHub.");
    roadmapCommand
        .command("render")
        .description("Render ROADMAP.md from the tasks, their milestones and issues. Prints it unless --write.")
        .option("--write", "replace ROADMAP.md (its section text is kept under each heading)")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const file = roadmapPath(p.paths.root, config);
        const previous = existsSync(file) ? readText(file) : undefined;
        const epics = new Map();
        for (const t of p.ledger.listTasks()) {
            const n = t.milestone ? Number(p.ledger.getSetting(`github.epic:${t.milestone}`) ?? "0") : 0;
            if (n)
                epics.set(t.milestone, n);
        }
        const rendered = renderRoadmap(p.ledger.listTasks(), { previous, repo: config.github?.repo, epics, kind: (id) => taskKind(p.ledger, id), label: (t) => statusLabel(p.ledger, t) });
        const purpose = getPurpose(p.ledger);
        const text = purpose ? withPurposeSection(rendered, purpose) : rendered;
        if (!opts.write)
            return deps.out(text.trimEnd());
        rewriteText(file, () => text, { missing: "" });
        p.ledger.logEvent("roadmap.rendered", { file: config.roadmap });
        deps.out(`Wrote ${config.roadmap}. It is now generated: edit the issues and milestones on GitHub instead.`);
    });
    const adr = program.command("adr").description("Decision records as GitHub issues (label adr), linked from the PRs that carry them out.");
    adr
        .command("add <title>")
        .description("File a decision record. Without GitHub it is written to its own file in docs/decisions/ instead. Refused while one is open for the same task or topic: amend that one, or pass --supersedes.")
        .requiredOption("--decision <text>", "what was decided")
        .option("--description <line>", "one line saying when to read it (default: the decision's first sentence)")
        .option("--area <name>", "an area it applies to, so workers there are pointed at it (repeatable; `all` for every area)", (v, prev = []) => [...prev, v])
        .option("--context <text>", "why it came up")
        .option("--consequences <text>", "what changes, and what it rules out")
        .addOption(new Option("--status <status>").choices(["proposed", "accepted", "superseded"]).default("accepted"))
        .option("--task <id>", "the task it belongs to")
        .option("--link <url>", "a related issue, PR or doc (repeatable)", (v, prev = []) => [...prev, v])
        .option("--topic <words>", "what it decides about, shared by decisions on the same question (default: the title)")
        .option("--reason <text>", "why it is not a duplicate of, or in conflict with, the similar decisions Orchid names")
        .option("--supersedes <ref>", "the open record this one replaces: an issue number, or a decision file name without GitHub (repeatable); it is closed or marked superseded", (v, prev = []) => [...prev, v])
        .action(async (title, opts) => {
        const p = open();
        const cfg = loadConfig(p.paths.root);
        const topic = decisionTopic(title, opts.topic);
        const gh = issueSource();
        const supersedes = (opts.supersedes ?? []).map((r) => r.replace(/^#/, "").replace(/\.md$/, ""));
        // One record per decision: an open one for this task or topic is amended or superseded, never repeated.
        {
            const { openAdrsFor, refusal } = await import("../docs/adr.js");
            const look = (source) => openAdrsFor({ ledger: p.ledger, root: p.paths.root, docs: cfg.docs, source, task: opts.task, topic });
            // If the forge cannot be read, the record may land in docs/decisions/ (below), so check there.
            const found = await look(gh?.source).catch((err) => {
                deps.err(`Could not list ADRs on the forge (${err.message.split(LINE_BREAK)[0]}); checking docs/decisions/ only.`);
                return look(undefined);
            });
            const open = found.filter((a) => !supersedes.includes(a.ref));
            if (open.length)
                throw new Error(refusal(open));
        }
        // A new decision first looks for the ones it may repeat or contradict.
        {
            const { activeDecisions, similarTo } = await import("../docs/decisions.js");
            const near = similarTo(activeDecisions(p.paths.root, cfg.docs), { title, description: opts.description, body: `${opts.decision}\n${opts.context ?? ""}`, topic: opts.topic }).filter((n) => !supersedes.includes(n.decision.name));
            if (near.length) {
                const lines = near.map((n) => `- ${n.decision.name} (${n.why === "same-topic" ? `same topic "${n.decision.topic}"` : `${Math.round(n.score * 100)}% similar`}): ${n.decision.description ?? n.decision.title}`);
                deps.err(`Orchid warning [decisions] "${title}" may repeat or contradict:\n${lines.join("\n")}\nRead them (orchid decisions pair <a> <b>). If one already covers it, extend that one with a merge (orchid decisions merge); if this replaces one, merge them; else add it with --reason "...".`);
                if (!opts.reason) {
                    if (who().kind !== "owner") {
                        hookExit = 1;
                        return;
                    }
                }
                else
                    p.ledger.logEvent("warning.overridden", { rule: "decisions", reason: opts.reason, message: `new decision ${title} near ${near.map((n) => n.decision.name).join(", ")}` }, who().id);
            }
        }
        const links = [...(opts.task ? [`Task ${opts.task}${p.ledger.getTask(opts.task)?.issue ? ` (#${p.ledger.getTask(opts.task).issue})` : ""}`] : []), ...(opts.link ?? [])];
        const replaced = supersedes.filter((r) => /^\d+$/.test(r)).map(Number);
        const body = adrBody({ ...opts, links, topic, supersedes: replaced });
        if (gh) {
            try {
                const issue = await gh.source.create(`ADR: ${title}`, body, [ADR_LABEL, gh.label]);
                p.ledger.logEvent("adr.filed", { issue: issue.number, title, task: opts.task ?? null, topic, supersedes: replaced });
                for (const n of replaced) {
                    await gh.source.comment(n, `Superseded by #${issue.number}.`);
                    await gh.source.update(n, { state: "closed" });
                }
                return deps.out(`Filed ADR #${issue.number}${issue.url ? ` (${issue.url})` : ""}. Link it from the PR: "Decision: #${issue.number}".`);
            }
            catch (err) {
                deps.err(`Could not file the ADR on GitHub (${err.message.split(LINE_BREAK)[0]}); writing it to docs/decisions/ instead.`);
            }
        }
        const description = opts.description ?? (/^[^.!?\n]+[.!?]?/.exec(opts.decision.trim())?.[0] ?? title).slice(0, 160);
        const files = supersedes.filter((r) => !/^\d+$/.test(r));
        const rel = writeDecision(p.paths.root, cfg.docs, { title, description, body, areas: opts.area, topic: opts.topic, supersedes: files });
        const { supersedeFiles } = await import("../docs/adr.js");
        supersedeFiles(p.paths.root, cfg.docs, files, path.basename(rel, ".md"));
        p.ledger.logEvent("adr.filed", { file: rel, title, task: opts.task ?? null, topic, supersedes: files });
        deps.out(`Recorded "${title}" in ${rel}.`);
    });
    adr
        .command("amend <ref>")
        .description("Add to an open decision record instead of filing a new one: a comment on ADR issue <ref>, or a dated line in decision file <ref> (by name) without GitHub.")
        .requiredOption("--text <text>", "the amendment")
        .action(async (ref, opts) => {
        const p = open();
        const cfg = loadConfig(p.paths.root);
        const { amendDecisionFile, amendmentComment, findDecisionFile } = await import("../docs/adr.js");
        const date = new Date().toISOString().slice(0, 10);
        const by = who().id;
        const number = /^#?\d+$/.test(ref) ? Number(ref.replace(/^#/, "")) : undefined;
        if (number !== undefined) {
            const gh = issueSource();
            if (!gh)
                throw new Error(`GitHub sync is off, so there is no ADR #${number}. Amend a decision file by name (orchid decisions check lists them).`);
            const issue = await gh.source.get(number);
            if (!issue || !issue.labels.includes(ADR_LABEL))
                throw new Error(`No decision record #${number} (an issue labelled ${ADR_LABEL}).`);
            await gh.source.comment(number, amendmentComment(opts.text, date));
            p.ledger.logEvent("adr.amended", { issue: number, text: opts.text }, by);
            return deps.out(`Amended ADR #${number}${issue.state === "closed" ? " (it is closed)" : ""}.`);
        }
        const found = findDecisionFile(p.paths.root, cfg.docs, ref);
        if (!found)
            throw new Error(`No decision ${ref} in ${cfg.docs.decisions}/.`);
        amendDecisionFile(p.paths.root, found.file, opts.text, date);
        p.ledger.logEvent("adr.amended", { file: found.file, text: opts.text }, by);
        deps.out(`Amended ${found.name} in ${found.file}.`);
    });
    adr
        .command("list")
        .description("Decision records on GitHub.")
        .action(async () => {
        const gh = issueSource();
        if (!gh)
            throw new Error("GitHub sync is off. Set github.repo in orchid.config.json; decisions are in docs/decisions/.");
        const issues = await gh.source.list(ADR_LABEL);
        if (!issues.length)
            return deps.out("No decision records yet. Add one with: orchid adr add <title> --decision <text>");
        for (const i of issues)
            deps.out(`#${i.number} ${i.state === "closed" ? "(closed) " : ""}${i.title}`);
    });
    const stream = program.command("stream").description("Streams: one branch in one worktree, one editing agent at a time.");
    stream
        .command("open <name>")
        .description("Open a stream (a short slug such as parser or web-auth). Refused over the stream cap in block mode, or with a --worktree that is, lies inside or holds the main checkout, the orchestrator's place or another live stream's place, or an existing place with another branch checked out. A refused open makes nothing on disk. With --worktree, its place starts from the base branch's head on the forge, and opening is refused while the base branch here is past it.")
        .option("--lane <lane>", "fix or feature; with --task, the tasks' own lane (a different one is refused); else feature")
        .option("--display <name>", "name shown in Discord and the board")
        .option("--branch <branch>")
        .option("--worktree <name|path>", "a place name: with --branch Orchid makes <project>-worktrees/<name>; or an existing worktree")
        .option("--owns <paths>", "comma-separated path globs this stream owns, e.g. web/**", list)
        .option("--depends <ids>", "streams that must merge first; the stream waits until they do", list)
        .option("--milestone <name>")
        .option("--task <ids>", "comma-separated tasks to work in this stream", list)
        .option("--force", "owner only: open even over the cap (logged)")
        .action(async (name, opts) => {
        const p = open();
        // The lane comes from the tasks, not the flag (#315): pacing and slots judge the work the stream does.
        const asked = opts.lane === undefined ? undefined : checkLane(opts.lane, loadConfig(p.paths.root).lanes);
        const withLanes = (opts.task ?? []).map((t) => {
            const task = p.ledger.getTask(t);
            if (!task)
                throw new Error(`Refused: no task ${t}. A stream opens for tasks in the ledger.`);
            return { id: task.id, lane: task.lane };
        });
        // The owner may choose the lane; an agent's comes from the tasks (#315).
        const owner = who().kind === "owner";
        opts.lane = streamLane(withLanes, asked, { owner });
        if (owner && asked !== undefined && withLanes.some((t) => t.lane !== asked))
            p.ledger.logEvent("stream.lane_chosen", { stream: name, lane: asked, tasks: withLanes });
        // A fix stream still opens when the roadmap is done (#130): decided by its tasks alone, every
        // one of them fix work (the --lane flag says nothing about what the stream will do).
        const fixTask = (id) => {
            const t = p.ledger.getTask(id);
            return !!t && maintenanceWork(p.ledger, t);
        };
        const named = (opts.task ?? []);
        const forFix = named.length > 0 && named.every(fixTask);
        if (idleHeld(`opening stream ${name}`, forFix)) {
            taskExit = 1;
            return;
        }
        const config = loadConfig(p.paths.root);
        const tasks = opts.task ?? [];
        // Every refusal is asked before anything is made on disk (#317): a place made for a stream that
        // is then refused would be left behind on that branch. The transaction below asks again.
        if (p.ledger.getStream(name))
            throw new Error(`Stream ${name} already exists`);
        const taken = p.ledger.branchProblem(name, opts.branch);
        if (taken)
            throw new Error(taken);
        for (const t of tasks)
            requireStreamKept(p.ledger, t, name);
        const mixed = kindMix(p.ledger, name, tasks.map((t) => ({ task: t, spike: isSpikeTask(p.ledger, t) })));
        if (mixed)
            throw new Error(`Refused: ${mixed}`);
        const critical = tasks.some((t) => p.ledger.getTask(t)?.severity === "critical");
        // Refuse bad dependencies before anything is made (addStream checks again, the same function).
        p.ledger.assertStreamDependencies(name, opts.depends ?? []);
        const waitingOn = (opts.depends ?? []).filter((d) => p.ledger.getStream(d)?.status !== "merged");
        if (!waitingOn.length) {
            const check = canOpen(p.ledger, config, opts.lane, { critical, root: p.paths.root, task: tasks.flatMap((t) => p.ledger.getTask(t) ?? []) });
            if (!check.ok) {
                if (opts.force)
                    requireOwner(who(), "force");
                const event = { gate: "slots", stream: name, lane: opts.lane, reason: check.reason };
                const mode = gateMode(config, "slots");
                if (opts.force)
                    p.ledger.logEvent("gate.forced", event);
                else if (mode === "block") {
                    p.ledger.logEvent("gate.blocked", event);
                    deps.err(`Refused: no stream slot for lane ${opts.lane}: ${check.reason}.`);
                    taskExit = 1;
                    return;
                }
                else if (mode === "warn") {
                    p.ledger.logEvent("gate.would_block", event);
                    deps.err(`Warning (block mode would refuse this): no stream slot for lane ${opts.lane}: ${check.reason}.`);
                }
            }
        }
        // Orchid makes the stream's place (agents' sandbox cannot): its own clone under
        // <project>-worktrees/ (src/git/admin.ts).
        const worktree = opts.worktree ? normalizePath(placeTarget(p.paths.root, deps.cwd, opts.worktree), deps.cwd) : undefined;
        const make = !!(worktree && opts.branch && !existsSync(worktree));
        // The branch and place are judged by the one rule (src/ledger/stream-place.ts) and reserved in
        // the same write (#332 item 1): until this open records the stream or gives up, no other open
        // can claim them, so a place this open makes is never another stream's when it is removed.
        let held;
        if (worktree) {
            try {
                held = p.ledger.reservePlace({ id: name, branch: opts.branch, worktree }, { make });
            }
            catch (err) {
                deps.err(`Refused: ${err.message.replace(/\.$/, "")}.`);
                taskExit = 1;
                return;
            }
        }
        let madePlace;
        let created;
        try {
            if (make && worktree) {
                // A stream starts from main as the forge has it (#89), never from refs here an agent could
                // have moved. Without a forge there is no remote truth: it starts from main here, as before.
                const pulls = deps.pulls ?? projectForge(p.paths.root, config)?.pulls();
                if (!pulls && (config.github?.repo || config.forge)) {
                    // The config names a forge Orchid can't reach: no truth, so no guess from refs here.
                    deps.err(`Refused: Orchid can't read where ${baseOf(config)} really is: ${forgeProblem(p.paths.root, config) ?? "the forge in orchid.config.json could not be set up"}.`);
                    taskExit = 1;
                    return;
                }
                let from = landedRef(p.paths.root, config, false);
                if (pulls) {
                    const real = await verifiedBase(p.paths.root, config, pulls, p.ledger);
                    if ("problem" in real) {
                        deps.err(`Refused: ${real.problem}`);
                        taskExit = 1;
                        return;
                    }
                    from = real.sha;
                }
                addStreamWorktree(p.paths.root, path.basename(worktree), opts.branch, from);
                madePlace = path.basename(worktree);
            }
            // The place as git has it now, read before the write transaction: git never runs under the
            // ledger's write lock (#332). The rule judges it again inside addStream's write.
            const place = worktree && opts.branch ? readPlace(worktree) : undefined;
            // Who is calling, resolved now: working it out asks git (src/authority/actor.ts), which must
            // not run under the write lock either (an owner-only stream move asks it inside).
            who();
            // The stream and its tasks in one write transaction, each task's stream checked again with
            // the write (an admission may have landed meanwhile, #317): a refusal leaves no stream behind.
            created = p.ledger.transaction(() => {
                const s = p.ledger.addStream({
                    id: name,
                    display_name: opts.display,
                    lane: opts.lane,
                    status: waitingOn.length ? "waiting" : "open",
                    branch: opts.branch,
                    worktree,
                    owned_paths: opts.owns,
                    depends_on: opts.depends,
                    milestone: opts.milestone,
                }, { place });
                for (const t of tasks)
                    assignStream(p.ledger, t, name, ownerMovesStream(t));
                return s;
            });
        }
        catch (err) {
            // Refused after all: the place this open made goes too, but only while no other stream or
            // open holds it (the reservation should make that impossible; this is checked, not assumed).
            if (madePlace && worktree && !p.ledger.placeHolder(name, worktree))
                removeFreshStreamWorktree(p.paths.root, madePlace);
            throw err;
        }
        finally {
            held?.release();
        }
        const notes = streamNotesPath(p.paths.dir, name);
        mkdirSync(path.dirname(notes), { recursive: true });
        if (!existsSync(notes)) {
            writeFileSync(notes, `# Stream ${name} notes\n\nConventions, pitfalls and decisions for this stream's area${created.owned_paths.length ? ` (${created.owned_paths.join(", ")})` : ""}. Every fresh agent in the stream reads this first; add to it with \`orchid stream note ${name} "..."\`.\n`);
        }
        refresh();
        deps.out(`${name}: ${created.status}${waitingOn.length ? ` (waiting for ${waitingOn.join(", ")} to merge)` : ""}`);
        // A failed setup leaves the stream open; orchid run there says so.
        if (created.worktree)
            reportSetup(p, await prepareStream(p, config, { worktree: created.worktree, stream: name }), name);
    });
    stream
        .command("setup <name>")
        .description("Run the project's worktreeSetup commands (such as npm ci) in the stream's worktree again, after a failure or a change.")
        .action(async (name) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const s = p.ledger.getStream(name);
        if (!s)
            throw new Error(`No stream ${name}. See orchid stream list.`);
        if (!s.worktree)
            throw new Error(`Stream ${name} has no worktree. Set it with orchid stream update ${name} --worktree <path>.`);
        const outcome = await prepareStream(p, config, { worktree: s.worktree, stream: name }, { force: true });
        if (outcome.state === "none")
            return deps.out("No worktreeSetup commands in orchid.config.json; nothing to run.");
        if (outcome.state === "skipped")
            return deps.out(`Nothing to set up: ${outcome.reason}.`);
        // It waited for another process's setup, which then finished: say whose result this is.
        if (outcome.state === "recorded") {
            const r = outcome.record;
            if (r.status === "passed")
                return deps.err(`Another orchid process just set up stream ${name}'s worktree, and it passed (run${r.runs.length > 1 ? "s" : ""} #${r.runs.join(", #")}); not running it again.`);
            deps.err(`The setup another orchid process just ran in stream ${name}'s worktree failed; this run did not run it.`);
        }
        // Like orchid run: 75 means try again later, 1 a setup that failed.
        if (!reportSetup(p, outcome, name))
            taskExit = outcome.state === "timeout" ? EXIT_WAIT_TIMEOUT : 1;
    });
    stream
        .command("update <name>")
        .description("Change a stream. Marking it merged opens streams that waited for it and queues a merge of main into each open stream that depends on it. A --worktree that is, lies inside or holds the main checkout, the orchestrator's place or another live stream's place is refused, and so is bringing a merged or dropped stream back while another live stream has its branch or such a place, and a --branch or --worktree that leaves the stream recording a branch its place does not have checked out.")
        .addOption(new Option("--status <status>").choices(STREAM_STATUSES))
        .option("--owns <paths>", "comma-separated path globs", list)
        .option("--depends <streams>", "comma-separated streams that must merge before it opens (replaces the list)", list)
        .option("--branch <branch>")
        .option("--worktree <path>", "the stream's worktree")
        .option("--force", "mark it merged although its PR does not link every task's issue")
        .action(async (name, opts) => {
        const p = open();
        // Recording a merge by hand is the owner's, and --force past pr_links with it.
        if (opts.status === "merged")
            requireOwner(who(), "stream.merged");
        if (opts.force)
            requireOwner(who(), "force");
        if (!p.ledger.getStream(name))
            throw new Error(`No stream with id ${name}`);
        // A dropped spike stream was finished by design: reopening it is the owner's (#136).
        const current = p.ledger.getStream(name);
        if (opts.status && opts.status !== current.status && (current.status === "dropped" || current.status === "merged") && spikeStreamEver(p.ledger, name))
            requireOwner(who(), "stream.reopen-spike");
        // A spike never lands, so it is never recorded as merged either; --force does not change that.
        const spike = opts.status === "merged" ? spikeNeverLands(p.ledger, name) : undefined;
        if (spike) {
            deps.err(`Refused: ${spike}`);
            taskExit = 1;
            return;
        }
        const worktree = opts.worktree ? normalizePath(opts.worktree, deps.cwd) : undefined;
        // The branch and place as they will stand, judged by the one rule open uses (#332); updateStream
        // asks it again inside its own write.
        const claim = opts.branch !== undefined || worktree !== undefined ? p.ledger.streamPlaceProblem({ id: name, branch: opts.branch ?? current.branch, worktree: worktree ?? current.worktree }) : undefined;
        if (claim) {
            deps.err(`Refused: ${claim.replace(/\.$/, "")}.`);
            taskExit = 1;
            return;
        }
        const requirePr = opts.status === "merged" ? prRequired(p.paths.root, loadConfig(p.paths.root)) : undefined;
        if (requirePr?.on) {
            const config = loadConfig(p.paths.root);
            const pr = await currentPr(p.ledger, deps.pulls ?? requireForge(p.paths.root, config).pulls(), name);
            const branch = p.ledger.getStream(name)?.branch;
            const problem = !pr ? "it has no PR" : !branch ? "it has no branch" : landedProblem(p.paths.root, config, branch, pr);
            if (problem) {
                p.ledger.logEvent("gate.blocked", { gate: "merge_pr", stream: name, pr: pr?.number ?? null, reason: problem });
                deps.err(`Refused: ${name} is not on main (${problem}), and streams here reach main only through a merged PR (${requirePr.why}). Run orchid stream pr ${name}, then orchid stream merge ${name} once CI is green.`);
                taskExit = 1;
                return;
            }
            const links = prLinksVerdict({ ledger: p.ledger, root: p.paths.root, orchidDir: p.paths.dir, config }, name, pr, !!opts.force);
            if (links.block) {
                deps.err(`${links.block} (--force to record the merge anyway)`);
                taskExit = 1;
                return;
            }
            if (links.warn)
                deps.err(links.warn);
        }
        else if (opts.status === "merged") {
            // Even the owner's record needs the work on main: the branch's commits on the default branch.
            const config = loadConfig(p.paths.root);
            const branch = p.ledger.getStream(name)?.branch;
            const off = branch ? branchOffBase(p.paths.root, config, branch) : undefined;
            if (off) {
                p.ledger.logEvent("gate.blocked", { gate: "merge_record", stream: name, reason: off });
                deps.err(`Refused: ${name} is not on main (${off}). Merge it first (orchid stream merge ${name}), then record it.`);
                taskExit = 1;
                return;
            }
            // pr_links: the stream's PR should close its tasks' issues ("Closes #n"), so GitHub keeps the record.
            const sig = p.ledger.getSetting(`github.prlinks:${name}`);
            const missing = sig?.split(":")[1] ?? "";
            if (missing) {
                const mode = gateMode(loadConfig(p.paths.root), "pr_links");
                const what = `The PR for ${name} does not link issue(s) ${missing.split(",").map((n) => `#${n}`).join(", ")}. Add "Closes #n" lines to its description.`;
                if (mode === "block" && !opts.force) {
                    p.ledger.logEvent("gate.blocked", { gate: "pr_links", stream: name, missing: missing.split(",").map(Number) });
                    deps.err(`${what} (--force to merge anyway)`);
                    taskExit = 1;
                    return;
                }
                if (mode !== "off") {
                    p.ledger.logEvent(opts.force && mode === "block" ? "gate.forced" : "gate.would_block", { gate: "pr_links", stream: name, missing: missing.split(",").map(Number) });
                    deps.err(what);
                }
            }
        }
        const updated = p.ledger.updateStream(name, {
            status: opts.status,
            owned_paths: opts.owns,
            depends_on: opts.depends,
            branch: opts.branch,
            worktree,
        });
        if (opts.status === "merged")
            afterMerged(p.ledger, name, p.paths.root);
        refresh();
        deps.out(`${updated.id}: ${updated.status}`);
        const config = opts.status === "merged" ? loadConfig(p.paths.root) : undefined;
        if (config?.branches.cleanup && actorRuns(p.ledger, config, "branchCleanup") && updated.branch) {
            const tidy = cleanupMerged({ root: p.paths.root, remote: remoteOf(config), base: baseOf(config), inUse: placesInUse(p.ledger) }, updated.branch, ledgerRecorder(p.ledger, who().id));
            if (tidy.done.length)
                deps.out(`Cleaned up: ${tidy.done.join("; ")}.${tidy.removed.length ? ` Undo with orchid branch restore ${updated.branch}.` : ""}`);
            for (const l of tidy.left)
                deps.err(l);
        }
    });
    const mergeEnv = () => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const forge = deps.pulls && deps.ci ? undefined : requireForge(p.paths.root, config);
        return { p, env: { ledger: p.ledger, root: p.paths.root, orchidDir: p.paths.dir, config, pulls: deps.pulls ?? forge.pulls() }, ci: () => deps.ci ?? forge.ci() };
    };
    stream
        .command("pr <name>")
        .description("Push the stream's branch (never forced) and open its PR, or update it: Closes, Plan and Decision lines for its tasks.")
        .action(async (name) => {
        const { env } = mergeEnv();
        const { pr, created, warnings } = await openStreamPr(env, name);
        for (const w of warnings)
            deps.err(w);
        // Protected files on the branch: the owner is asked now, not only when it would merge.
        const branch = env.ledger.getStream(name)?.branch;
        const head = pr.headSha ?? (branch ? `refs/heads/${branch}` : undefined);
        // Only against the forge's base, when it can be read and is here: the local refs are
        // agent-writable. Otherwise nothing is asked now: the landing check holds it, once (#308).
        const real = head ? await realBase(env.root, env.config, env.pulls) : undefined;
        const baseSha = real && "sha" in real && !haveCommit(env.root, baseNames(env.config), real.sha) ? real.sha : undefined;
        if (head && !baseSha && seemsToChangeProtected(env.root, env.config, head))
            deps.err(`PR #${pr.number}: protected files are checked when it merges.`);
        const guarded = head && baseSha ? protectedHold(env.ledger, env.root, env.config, name, { number: pr.number, headSha: head, baseSha }) : {};
        if (guarded.hold)
            deps.err(`PR #${pr.number}: ${guarded.hold}`);
        deps.out(`${created ? "Opened" : "Updated"} PR #${pr.number} for ${name}: ${pr.url}`);
    });
    stream
        .command("merge <name>")
        .description("Merge the stream now, then mark it merged and clean up its branch. Through its PR on the forge, once its tasks are done, its review is clean and the required CI checks are green (Orchid also does this by itself); where streams land without PRs, into local main, which only the owner may do.")
        .option("--commit <sha>", "where streams land without PRs: the commit you say yes to (the command names it when you leave this out)")
        .action(async (name, opts) => {
        // The owner or the orchestrator, from the main checkout; never a worker. High-risk work
        // waits for the owner's yes unless the owner runs this themselves.
        const caller = mergeCallerProblem(open().paths.root, who(), deps.env.ORCHID_JOB_HELD === "1", deps.cwd);
        if (caller)
            throw new Error(`Refused: ${caller}. Open or update the PR with orchid stream pr ${name}; Orchid merges it once its checks are green.`);
        const p = open();
        const config = loadConfig(p.paths.root);
        if (!p.ledger.getStream(name))
            throw new Error(`No stream ${name}.`);
        if (p.ledger.getStream(name).status === "merged")
            return deps.out(`${name}: merged`);
        if (landsLocally(p.paths.root, config) && !savedPr(p.ledger, name)) {
            // Nothing but the owner's word stands between the work and main here (#609).
            if (who().kind !== "owner" && who().kind !== "unconfirmed")
                throw new Error(`Refused: only the owner merges into ${baseOf(config)}. When ${name} is finished Orchid asks them, and merges it on their yes.`);
            // Which commit comes before the owner's yes: a yes that names none is never asked for (#613 review).
            bringBackStreams(p.ledger, p.paths.root, baseOf(config), deps.err);
            const sha = builtCommit(p.ledger, p.paths.root, name);
            // A task review not over yet (#710): no offer, and still the owner's to overrule by naming the commit.
            const review = reviewHold(p.ledger, name, config);
            const how = `${review ? `It is not ready: ${review.why}. To merge it anyway, without that review` : "To merge it"}: orchid stream merge ${name} --commit ${sha?.slice(0, 10)}`;
            if (sha && !opts.commit)
                throw new Error(`${name} is ${review ? "built" : "ready to merge"} at commit ${sha.slice(0, 10)}. ${how}`);
            if (sha && !(opts.commit.length >= 7 && sha.startsWith(opts.commit)))
                throw new Error(`Refused: ${name} is now at commit ${sha.slice(0, 10)}, not ${opts.commit}. ${how}`);
            requireOwner(who(), "stream.merged");
            const r = sha ? landLocally({ ledger: p.ledger, root: p.paths.root, config }, name, sha) : undefined;
            if (!r?.merged) {
                deps.err(`Refused: ${name} is not merged. ${r ? r.hold.text.replace(/question #(\d+)\)\./, "question #$1). Answer it with `orchid question answer $1 approve`, then run this again.") : unbuiltText(p.ledger, name)}`);
                taskExit = 1;
                return;
            }
            refresh();
            for (const l of r.lines)
                deps.out(l);
            if (review)
                deps.out(`Merged without waiting for its task review: ${review.reason}.`);
            return deps.out(`Merged ${name} into ${r.base}.`);
        }
        const { env, ci } = mergeEnv();
        const r = await landStream({ ...env, ci: ci() }, name, { owner: who().kind === "owner" });
        for (const w of r.warnings)
            deps.err(w);
        if (!r.merged) {
            deps.err(`Refused: ${name} is not merged.\n${r.problems.map((x) => `- ${x}`).join("\n")}`);
            taskExit = 1;
            return;
        }
        refresh();
        deps.out(`Merged PR #${r.pr.number} for ${name}. ${r.after.join(" ")}`);
        deps.out(`${name}: merged`);
    });
    const branch = program.command("branch").description("Branch upkeep: merged branches are deleted, idle unmerged ones archived, and either can be restored.");
    branch
        .command("tidy")
        .description("Tidy Orchid's own stream branches: delete merged ones (with their clean worktrees); archive unmerged ones with no commits for branches.archiveAfterDays as refs/archive/<name>, never deleting them. Live streams' branches and branches with an open PR are left alone.")
        .option("--days <n>", "archive unmerged branches idle this many days (default branches.archiveAfterDays)", parseIntStrict)
        .option("--dry-run", "say what would be done, change nothing")
        .action(async (opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const owned = orchidBranches(p.ledger);
        let openPr;
        try {
            const pulls = deps.pulls ?? projectForge(p.paths.root, config)?.pulls();
            if (pulls)
                openPr = await openPrBranches(pulls, owned.keys());
        }
        catch {
            // No forge to ask: then nothing is known to have an open PR beyond what git shows.
        }
        const r = tidyBranches({ root: p.paths.root, remote: remoteOf(config), base: baseOf(config), inUse: placesInUse(p.ledger) }, { days: opts.days ?? config.branches.archiveAfterDays, owned, openPr, keep: liveBranches(p.ledger), localOnly: spikeBranches(p.ledger), dryRun: opts.dryRun, record: ledgerRecorder(p.ledger, who().id) });
        if (!r.done.length && !r.left.length)
            return deps.out("Nothing to tidy.");
        for (const l of r.done)
            deps.out(l);
        if (r.removed.length)
            deps.out(`Undo any of them with orchid branch restore <name>.`);
        for (const l of r.left)
            deps.err(l);
    });
    branch
        .command("restore <name>")
        .description("Bring back a branch Orchid removed, at the commit it pointed at (or from refs/archive/<name>), here and on the remote (a spike's branch here only).")
        .action((name) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        // A spike branch comes back here only: spike code is never pushed (#136).
        const msg = restoreBranch({ root: p.paths.root, remote: remoteOf(config), base: baseOf(config) }, name, removedTip(p.ledger, name), { local: spikeBranches(p.ledger).has(name) });
        p.ledger.logEvent("branch.restored", { branch: name }, who().id);
        deps.out(msg);
    });
    stream
        .command("revert <name>")
        .description("Undo a merged stream: open a PR that reverts what its PR brought into main. It lands like any stream, once its checks are green; nothing is pushed to main.")
        .action(async (name) => {
        const caller = mergeCallerProblem(open().paths.root, who(), deps.env.ORCHID_JOB_HELD === "1", deps.cwd);
        if (caller)
            throw new Error(`Refused: ${caller}.`);
        const { env } = mergeEnv();
        const r = await revertStream(env, name);
        refresh();
        deps.out(`Opened PR #${r.pr.number} to revert ${name}: ${r.pr.url}. It is stream ${r.stream}, and merges once its checks are green.`);
    });
    stream
        .command("note <name> <text>")
        .description("Add a line to the stream's notes, which every fresh agent in it reads.")
        .action((name, text) => {
        const p = open();
        if (!p.ledger.getStream(name))
            throw new Error(`No stream ${name}`);
        const notes = streamNotesPath(p.paths.dir, name);
        mkdirSync(path.dirname(notes), { recursive: true });
        appendFileSync(notes, `- ${new Date().toISOString().slice(0, 10)}: ${text.replace(/\s+/g, " ").trim()}\n`);
        deps.out(notes);
    });
    stream
        .command("notes <name>")
        .description("Print the stream's notes.")
        .action((name) => {
        const p = open();
        if (!p.ledger.getStream(name))
            throw new Error(`No stream ${name}`);
        const notes = streamNotesPath(p.paths.dir, name);
        deps.out(existsSync(notes) ? readText(notes).trimEnd() : `Stream ${name} has no notes yet; add one with orchid stream note ${name} "..."`);
    });
    stream
        .command("list")
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const streams = p.ledger.listStreams();
        if (opts.json)
            return json(streams);
        const budget = canOpen(p.ledger, config, "feature").budget;
        const holding = streams.filter((x) => holdsSlot(p.ledger, x)).length;
        deps.out(`Stream slots: ${holding} of ${budget.cap}${budget.cap !== config.maxStreams ? ` (your cap is ${config.maxStreams})` : ""}.`);
        for (const line of usageLines(budget, config.usage, config.hookCommand))
            deps.out(line);
        const held = new Map(reviewHolds(p.ledger, p.paths.root, config).map((h) => [h.stream, h.hold.why]));
        for (const x of streams) {
            const editor = activeEditor(p.ledger, x.id);
            const tasks = p.ledger.streamTasks(x.id);
            deps.out(`${x.id}  ${x.status}${awaitingMerge(p.ledger, x) ? ` (built, ${held.get(x.id) ?? waitLabel(p.ledger, x)}; holds no slot)` : ""}  ${x.lane}  ${progressLine(p.ledger, tasks)} tasks${editor ? `  editor ${editor.id} on ${editor.task_id ?? "?"}` : ""}${x.owned_paths.length ? `  owns ${x.owned_paths.join(", ")}` : ""}`);
        }
    });
    program
        .command("next")
        .description("What to work on next: continue a stream, open a new one, or wait (and why).")
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const next = nextWork(p.ledger, config, p.paths.dir, p.paths.root);
        if (opts.json)
            return json(next);
        const cmd = config.hookCommand;
        // Verifiers and blind reviewers are fresh agents of their own, so they never hold up the next step.
        for (const line of freshAgentWork(p, cmd))
            deps.out(line);
        switch (next.action) {
            case "continue": {
                const t = next.task;
                if (next.adopt) {
                    assignStream(p.ledger, t.id, next.stream.id, ownerMovesStream(t.id));
                    refresh();
                    deps.out(`${t.id} is in stream ${next.stream.id}'s area (${next.stream.owned_paths.join(", ")}), so Orchid moved it there.`);
                }
                deps.out([
                    `Continue stream ${next.stream.id} with ${t.id}: ${t.title}${next.resumed ? " (interrupted earlier; check its worktree for uncommitted work)" : ""}.`,
                    `Register its editor: ${cmd} agent register --role worker --kind implementer --task ${t.id}`,
                    `Point the agent at: the stream notes ${next.notes}${t.plan_path ? `, the plan ${t.plan_path}` : ""}${next.stream.worktree ? `, worktree ${next.stream.worktree}` : ""}${ownerRequest(p.ledger, t.id) ? `, and the owner's request it serves (\`${cmd} task show ${t.id}\` quotes it; it wins over the plan)` : ""}.`,
                    ...reachLines(p.paths.root, config.docs, taskFiles(p.paths.dir, p.paths.root, t, next.stream.owned_paths), "task"),
                ].join("\n"));
                break;
            }
            case "queue":
                // Same-file work shares a stream (#638): it runs there after the work before it, and lands with it.
                assignStream(p.ledger, next.task.id, next.stream.id, ownerMovesStream(next.task.id));
                refresh();
                deps.out(`${next.task.id} changes ${next.file}, which stream ${next.stream.id} already changes, so Orchid queued it on ${next.stream.id} instead of opening a stream for it: it runs there after the work before it and lands with it. Ask ${cmd} next again.`);
                break;
            case "look":
                deps.out([
                    `Look at the pre-merge findings of stream ${next.stream.id} the blind review did not call corrections: ${next.findings.join(", ")}. Its PR waits for you.`,
                    `With the owner's request in view (\`${cmd} task show <id>\`), for each: ${cmd} task update <id> --recommend promote|note|drop --why "<one reason>", or --correction when it breaks the request, the plan or security.`,
                ].join("\n"));
                break;
            case "finish": {
                // The one way finishing work is admitted (#428): only the stream `orchid next` just named,
                // and admitFinish works the offer out again from the ledger before it writes.
                const t = admitFinish(p.ledger, config, next.stream.id, who().id);
                refresh();
                deps.out([
                    `Finish stream ${next.stream.id}: PR #${next.pr} is stuck and no fix round is under way, so Orchid added ${t.id} to it under ${next.authorisedBy}, its approved work: ${t.title}`,
                    `Register its editor: ${cmd} agent register --role worker --kind implementer --task ${t.id}`,
                    `Point the agent at: the stream notes ${streamNotesPath(p.paths.dir, next.stream.id)}${next.stream.worktree ? `, worktree ${next.stream.worktree}` : ""}, and PR #${next.pr}'s open findings.`,
                ].join("\n"));
                break;
            }
            case "open":
                deps.out([
                    `Open a ${next.lane} stream for ${next.task.id}: ${next.task.title}${next.critical ? " (critical)" : ""}.`,
                    `${cmd} stream open ${next.suggestedName} --lane ${next.lane} --task ${next.task.id} --branch <branch> --worktree ${next.suggestedName} [--owns <paths>]`,
                ].join("\n"));
                break;
            case "plan": {
                const t = next.task;
                const file = next.exists ? next.plan : (draftFor(t.id) ?? next.plan);
                deps.out([
                    ...(needsReproduction(p.ledger, t)
                        ? [`Reproduce issue #${t.issue} first: register an agent (\`${cmd} agent register --role worker --kind reviewer --reproduce ${t.id}\`: Orchid makes its worktree on the default branch) and start an orchid:verifier worker there, never the implementer. It records \`${cmd} task repro ${t.id} --command "..." --output "..." --test "..."\`, or \`--cant "<why>"\`.`]
                        : []),
                    `Plan ${t.id}: ${t.title}${next.waiting ? ` (meanwhile ${next.waiting})` : ""}.`,
                    ...requestLines(p.ledger, t.id),
                    `${next.exists ? "Its plan" : "Orchid drafted its plan from the roadmap"}: ${file}. Check ${PLAN_SECTIONS.join(", ")} (only Scope for a spike). Delete the draft line if there is one, then run:`,
                    `${cmd} task ready ${t.id}`,
                ].join("\n"));
                break;
            }
            case "roadmap":
                // With no release goal, sections are input to the first plan's pieces, never tasks (#97).
                if (!listGoals(p.ledger).length) {
                    deps.out([
                        `No release goals yet${next.waiting ? ` (meanwhile ${next.waiting})` : ""}. These sections of ${next.roadmap} are input to the first plan, not tasks:`,
                        ...next.sections.map((h) => `- ${h}`),
                        `Propose what fits the owner's answers as pieces: ${cmd} plan propose-goal "<name>" ..., then ${cmd} plan propose-task <id> "<title>" --goal "<name>". The owner accepts each goal with the tasks its question lists; draft a goal's tasks right after it.`,
                    ].join("\n"));
                    break;
                }
                deps.out([
                    `Add the roadmap's tasks first${next.waiting ? ` (meanwhile ${next.waiting})` : ""}. These sections of ${next.roadmap} have no task:`,
                    ...next.sections.map((h) => `- ${h}`),
                    `For each: ${cmd} task add <id> "<title>" --ref "<section heading>" [--depends <ids>]. Orchid drafts each plan; then ask ${cmd} next again.`,
                    "A section that is already done: mark its heading (done) in the roadmap.",
                ].join("\n"));
                break;
            case "wait":
                deps.out(`Nothing to start: ${next.reason}`);
        }
        const share = maintenanceShare(p.ledger, config);
        if (share.hours > 0)
            deps.out(formatShare(share));
    });
    const question = program.command("question").description("Questions waiting on you.");
    question
        .command("list", { isDefault: true })
        .description("The open questions, each with the exact command that answers it. Read-only: agents may run it too; only the owner answers.")
        .option("--json", "print JSON")
        .action((opts) => {
        const ledger = open().ledger;
        const waiting = ledger.listQuestions("open");
        if (opts.json)
            return json(waiting);
        deps.out(questionList(waiting.map((q) => ledger.withRevision(q)), { running: sup.running && !sup.discord }));
        // With Discord, the inbox is where an answer counts while agents run; a terminal answer asks there first.
        if (waiting.length && sup.running && sup.discord)
            deps.out("Orchid is running with Discord: answer in #inbox. A command typed here asks you to confirm it there.");
    });
    question
        .command("show <id>")
        .description("One question in full, open or settled: its text, everything its command would lose, and what came of it. Read-only: agents may run it too; only the owner answers.")
        .option("--json", "print JSON")
        .action((id, opts) => {
        const ledger = open().ledger;
        const q = ledger.getQuestion(parseIntStrict(id));
        if (!q)
            throw new Error(`No question with id ${id}`);
        const more = approvalRecord(ledger, q);
        if (opts.json)
            return json({ ...q, ...more });
        deps.out(questionDetail(ledger.withRevision(q), more, { running: sup.running && !sup.discord }));
    });
    question
        .command("ask <text>")
        .description("Ask the owner. Say what kind of answer you need; Orchid picks how it looks in Discord (see the README). One question per decision: restating an open one, or reusing its --about, updates it.")
        .option("--agent <agentId>", "the owner only: who the question is from; an agent's question carries its own identity, and Orchid's tags (selfcheck:, plan:, landing: ...) are refused")
        .addOption(new Option("--type <kind>", "confirm (yes/no), choose (1-25 options), text (typed answer), poll (non-urgent, stays open with no votes) or action (a button that runs an owner-only command)").choices([...QUESTION_KINDS]))
        .option("--options <choices>", "comma-separated choices", list)
        .option("--expires <hours>", "poll: hours until it closes (1-168, default 24)", parseIntStrict)
        .option("--multi", "poll: several options may be picked")
        .option("--about <subject>", "the decision's key (e.g. landing:web); asking again with it updates the open question")
        .option("--run <command>", "action: the owner-only orchid command the button runs, e.g. \"stream open web --force\"")
        .option("--unblocks <what>", "what the answer lets go ahead, shown in Waiting on you")
        .option("--recommend <answer>", "the answer you recommend: an option, approve|reject (confirm), run|decline (action); required except for text. Shown first with ⭐, never picked for the owner")
        .option("--why <reason>", "why you recommend it, in one line; required with --recommend")
        .option("--default <option>", "refused: questions have no default")
        .action(async (text, opts) => {
        const asked = opts.run ? splitCommand(opts.run) : [];
        if (asked[0] === "stream" && asked[1] === "merge") {
            const p = open();
            if (landsLocally(p.paths.root, loadConfig(p.paths.root)) && !savedPr(p.ledger, asked[2] ?? "")) {
                throw new Error(`Refused: a button can't merge ${asked[2] ?? "a stream"} here, since it names no commit. Finish the stream's tasks (\`orchid task done\`): Orchid then asks the owner itself, and their ✅ merges it.`);
            }
        }
        const r = open().ledger.ask({
            text,
            // An agent's question carries its own identity; Orchid's tags ("selfcheck:T1") are refused.
            agent_id: askerTag(who(), opts.agent),
            options: opts.options,
            kind: opts.type,
            default_answer: opts.default,
            expires_hours: opts.expires,
            multi: opts.multi,
            subject: opts.about,
            run: opts.run,
            unblocks: opts.unblocks,
            recommend: opts.recommend,
            why: opts.why,
        });
        // A blocked task the question is about waits for its answer, then is offered again (#615).
        {
            const { askedAbout } = await import("../streams/worker-status.js");
            const ledger = open().ledger;
            const about = ledger.getTask(askedAbout(ledger, r.question) ?? "");
            if (about?.status === "blocked")
                ledger.updateTask(about.id, { status: "paused" });
        }
        if (r.outcome === "same")
            deps.err(`Question #${r.question.id} already asks this ("${r.question.text}"); it is still open.`);
        if (r.outcome === "updated")
            deps.err(`Updated question #${r.question.id} instead of asking again: ${r.why}.`);
        const network = ["confirm", "choose", "poll"].includes(r.question.kind) ? asksForNetwork([text, ...(opts.options ?? [])].join("\n")) : undefined;
        if (network)
            deps.err(`If this is about a host agents may reach, the answer to #${r.question.id} opens nothing. Withdraw it and ask with a button in its place: ${askForHost("orchid", network.host, r.question.id)}`);
        refresh();
        deps.out(String(r.question.id));
    });
    question
        .command("answer <id> [answer]")
        .description("Owner only: answer a question from your own terminal (agents are refused; the owner answers in #inbox too).")
        .option("--choice <n>", "pick a choice by its number in orchid question list; repeat it for a poll that takes more than one", collect, [])
        .option("--of <stamp>", "the choices' stamp printed with the command; refused if the question's choices changed since")
        .action((id, typed, opts) => {
        const ledger = open().ledger;
        // A choice is answered by number, so an option's text (an agent's words) is never part of a command the owner runs (#495).
        const asked = ledger.getQuestion(parseIntStrict(id));
        const answer = opts.choice.length ? choiceAnswer(asked && ledger.withRevision(asked), opts.choice, typed, opts.of) : typed;
        if (answer === undefined)
            throw new Error(`Give the answer, or --choice <n> for a choice: orchid question list shows both for #${id}.`);
        ledger.answerQuestion(parseIntStrict(id), answer, who());
        refresh();
        // Which option a number recorded, said back (one line, no control characters).
        deps.out(opts.choice.length ? `#${id} answered: ${oneLine(answer).slice(0, 200)}` : `#${id} answered`);
    });
    program
        .command("checkpoint")
        .description("Save decisions, next steps and a note to the ledger before a clear.")
        .requiredOption("--note <text>", "where things stand, in a few sentences")
        .option("--decision <text>", "a decision made (repeatable)", collect, [])
        .option("--next <text>", "a next step (repeatable)", collect, [])
        .option("--question <text>", "an open question for the human (repeatable)", collect, [])
        .option("--session <id>", "session id, if known")
        .action((opts) => {
        const p = open("orchestrator");
        // Carried over under the caller's own identity (#318): a worker's checkpoint never asks as the orchestrator.
        const asker = askerTag(who()) ?? "orchestrator";
        const cp = p.ledger.transaction(() => {
            for (const text of opts.question) {
                // A checkpoint carries questions over; one that restates an answered question is dropped, not fatal.
                try {
                    // A carried-over question has no fixed answers to recommend from: the owner types the answer.
                    p.ledger.askQuestion({ text, agent_id: asker, kind: "text" });
                }
                catch (err) {
                    deps.err(`Question not carried over: ${err.message}`);
                }
            }
            return p.ledger.addCheckpoint({
                note: opts.note,
                decisions: opts.decision,
                next_steps: opts.next,
                session_id: opts.session ?? who().session,
            });
        });
        refresh();
        deps.out(`Checkpoint ${cp.id} saved. You can stop now.`);
    });
    program
        .command("prompt")
        .description("Print the prompt a fresh orchestrator would get.")
        .action(() => {
        const p = open();
        deps.out(buildOrchestratorPrompt(p, loadConfig(p.paths.root), { discord: ownerOnDiscord(p.paths.dir), preview: true, ownEnv: deps.env, preferenceNotice: deps.err }));
    });
    let hookExit = 0;
    /** Set when `orchid supervise` runs its daemon here: a setup problem then exits EXIT_CONFIG, which nothing restarts. */
    let supervising = false;
    /** The daemon `orchid supervise` started here: a failure after its start stops it, so its hold lets the process end (#515). */
    let startedDaemon;
    /** Takes `orchid supervise`'s stop listeners away when the run ends, so none outlives it. */
    let dropStopListeners;
    program
        .command("run [kind] [command...]")
        .description("Run a test, build or check through the machine-wide queue and record it as evidence: orchid run test -- npm test. " +
        "Start it in the background from an agent: a Bash call times out long before a busy queue does.")
        .option("--task <id>", "task this run is evidence for (default: the task you work on)")
        .option("--stream <id>", "stream this run belongs to")
        .option("--queue", "show who holds and who waits for each pool, and stop")
        .option("--repeat <n>", "run it n times to tell a flaky test from a real failure", parseIntStrict)
        .option("--json", "with --queue, print JSON")
        .action(async (kind, command, opts) => {
        const queue = deps.jobs ?? new JobQueue(defaultJobsDbPath(deps.env));
        try {
            if (opts.queue) {
                const rows = queue.list().map((j) => ({ ...j, command: redactSecrets(j.command) }));
                if (opts.json)
                    return json(rows);
                if (!rows.length)
                    return deps.out("No jobs running or waiting.");
                deps.out(rows
                    .map((j) => `${j.state === "running" ? "RUNNING" : "waiting"}  ${j.pool}/${j.kind}  ${j.task_id ?? "-"}  ${j.command}  (${j.project}, pid ${j.pid})${j.wait_reason ? `  [${j.wait_reason}]` : ""}`)
                    .join("\n"));
                return;
            }
            if (!kind || !command.length)
                throw new Error("Usage: orchid run <kind> -- <command>. See orchid run --help.");
            const p = open("run");
            const config = loadConfig(p.paths.root);
            const taskId = opts.task ?? who().task;
            const where = runLocation(p, deps.cwd, taskId, opts.stream);
            if (where.note)
                deps.err(where.note);
            const joined = joinCommand(command);
            // Without its dependencies the command would only fail on missing packages, so it does not
            // run until the setup has passed. The setup commands themselves pass, to allow fixing by hand.
            const wt = config.worktreeSetup.includes(joined) ? undefined : streamWorktreeFor(p.ledger, where.cwd, where.stream);
            if (wt) {
                const outcome = await prepareStream(p, config, wt, { queue });
                if (outcome.state === "ran")
                    reportSetup(p, outcome, wt.stream);
                const refusal = outcome.state === "timeout" ? { code: EXIT_WAIT_TIMEOUT, why: describeSetupTimeout(outcome, wt.stream) }
                    : (outcome.state === "ran" || outcome.state === "recorded") && outcome.record.status === "failed" ? { code: EXIT_SETUP_FAILED, why: describeFailedSetup(p.ledger, outcome.record, wt.stream) }
                        : undefined;
                if (refusal) {
                    deps.err(`orchid run: not running "${joined}". ${refusal.why}`);
                    hookExit = refusal.code;
                    return;
                }
            }
            const times = Math.max(1, opts.repeat ?? 1);
            const codes = [];
            const ids = [];
            const sb = streamSandbox(p.ledger, config, where.stream);
            const runSandbox = sb ? { ...sb, worktree: p.ledger.getStream(where.stream)?.worktree ?? where.cwd, repo: p.paths.root } : undefined;
            for (let i = 0; i < times; i++) {
                const result = await runJob({
                    kind,
                    command: joined,
                    cwd: where.cwd,
                    project: p.paths.root,
                    logDir: path.join(p.paths.dir, "runs"),
                    config,
                    ledger: p.ledger,
                    queue,
                    task_id: taskId,
                    stream_id: where.stream,
                    env: deps.env,
                    pollMs: deps.jobPollMs,
                    log: deps.err,
                    echo: deps.echoRuns,
                    repeating: times > 1,
                    sandbox: runSandbox,
                });
                codes.push(result.exitCode);
                if (result.runId !== undefined)
                    ids.push(result.runId);
            }
            if (times > 1)
                deps.err(`orchid run: ${describeRepeat(p.ledger, codes, ids)}`);
            hookExit = codes.find((c) => c !== 0) ?? 0;
        }
        finally {
            if (!deps.jobs)
                queue.close();
        }
    });
    program
        .command("hook <name>")
        .description(`Run a Claude Code hook (${Object.keys(HANDLERS).join(", ")}). Reads the payload from stdin.`)
        .option("--via <source>", "who installed this hook: plugin (Orchid's Claude Code plugin) or settings")
        .option("--plugin-root <dir>", "the plugin's folder, as Claude Code passes it")
        .action(async (name, opts) => {
        const handler = HANDLERS[name];
        if (!handler)
            throw new Error(`Unknown hook ${name}`);
        const raw = await (deps.stdin ?? readStdin)();
        const payload = raw.trim() ? JSON.parse(raw) : {};
        // The same hook can arrive twice: from the plugin and from settings.json, or from two
        // copies of the plugin. Only one may act (see pluginHookDuplicate).
        if (opts.via === "plugin" && pluginHookDuplicate(name, projectPaths(deps.cwd, deps.env).root, deps.env, opts.pluginRoot, typeof payload.tool_name === "string" ? payload.tool_name : undefined))
            return;
        const p = open("hook");
        const result = handler(payload, { project: p, config: loadConfig(p.paths.root), env: deps.env, cwd: deps.cwd, caller: who });
        if (result.stdout)
            deps.out(result.stdout);
        if (result.stderr)
            deps.err(result.stderr);
        hookExit = result.exitCode;
    });
    program
        .command("init")
        .description("Set up this repository for Orchid: config, roadmap, hooks, .gitignore and the ledger.")
        .option("--command <cmd>", "how hooks run Orchid", "orchid")
        .addOption(new Option("--template <name>", "project template").choices(Object.keys(TEMPLATES)).default("default"))
        .option("--rules <files>", "comma-separated rules files for the orchestrator", list)
        .option("--no-lsp", "do not enable the TypeScript language server plugin")
        .option("--no-plugin", "do not enable Orchid's Claude Code plugin (skills and role subagents)")
        .addOption(new Option("--hooks <where>", "where Orchid's hooks live: settings.json, or only the plugin").choices(["settings", "plugin"]).default("settings"))
        .addOption(new Option("--plugin-source <source>", "where Claude Code gets Orchid's plugin: GitHub (committed settings) or this Orchid checkout (settings.local.json)").choices(["github", "local"]).default("github"))
        .action((opts) => {
        const root = projectPaths(deps.cwd, deps.env).root;
        const report = initProject({ root, command: opts.command, template: opts.template, rules: opts.rules, lsp: opts.lsp, plugin: opts.plugin, hooks: opts.hooks, pluginSource: opts.pluginSource, orchidRoot: deps.orchidRoot });
        refresh();
        if (report.created.length)
            deps.out(`Created: ${report.created.join(", ")}`);
        if (report.updated.length)
            deps.out(`Updated: ${report.updated.join(", ")}`);
        if (report.unchanged.length)
            deps.out(`Left as is: ${report.unchanged.join(", ")}`);
        for (const n of [...report.base, ...report.notes])
            deps.out(n);
        // init leaves the first commit to the owner (docs/decisions/2026-12-10-init-leaves-the-first-commit-to-the-owner.md): said here, once (#489),
        // and "set up" only when nothing is left (#556).
        const first = firstRunProblem(root);
        deps.out(first ? `Orchid's settings and hooks are in place, but it can't start yet. ${first}` : "Orchid is set up. Run orchid supervise --no-discord here to work through the terminal.");
        // The same intent questions setup and adopt ask, unless already open or answered: the first plan starts from the owner (#97, #495).
        const asked = askOwnerIntent(root, deps, { name: path.basename(root) });
        if (asked)
            deps.out(asked);
    });
    program
        .command("catalog")
        .description("What the project already has (components, icons, images, style tokens, utilities), so you reuse it instead of making your own.")
        .option("--stream <id>", "the stream's area first")
        .option("--area <globs>", "these paths first", list)
        .option("--query <words>", "entries whose names match these words")
        .option("--kind <kinds>", "only these kinds (component, icon, image, token, asset, function, ...)", list)
        .option("--preview", "write a page showing every icon and image, and print where it is")
        .option("--build", "rebuild it now")
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        let catalog = opts.build ? buildCatalog(p.paths.root, config.reuse) : currentCatalog(p.paths.root, p.paths.dir, config);
        if (opts.build)
            saveCatalog(p.paths.dir, catalog);
        if (opts.kind)
            catalog = { ...catalog, entries: catalog.entries.filter((e) => opts.kind.includes(e.kind)) };
        if (opts.preview) {
            const match = opts.query ? new Set(similar(catalog, opts.query, 500).map((e) => e.file)) : undefined;
            const file = writePreview(p.paths.dir, p.paths.root, catalog, match ? (e) => match.has(e.file) : undefined);
            return deps.out(`Preview of the icons and images: ${file}`);
        }
        if (opts.json)
            return json(catalog);
        const area = opts.area ?? (opts.stream ? p.ledger.getStream(opts.stream)?.owned_paths : undefined);
        if (opts.build)
            deps.err(`Catalog: ${catalog.entries.length} entries from ${catalog.source === "typescript" ? "the TypeScript parser" : "a scan of export lines"}.`);
        deps.out(formatCatalog(catalog, { area, query: opts.query, max: config.reuse.maxShown }));
    });
    program
        .command("check")
        .description("Check what this branch adds: project pattern rules, module boundaries, and code copied from elsewhere. Records a \"check\" run as evidence.")
        .option("--task <id>", "the task (default: the task you work on); runs in its worktree from the main checkout")
        .option("--stream <id>", "run in this stream's worktree")
        .option("--base <ref>", "compare with this ref (default: the base branch)")
        .option("--presets", "list the ready-made pattern rules")
        .option("--json", "print JSON")
        .action((opts) => {
        if (opts.presets) {
            if (opts.json)
                return json(PATTERN_PRESETS);
            for (const r of Object.values(PATTERN_PRESETS))
                deps.out(`${r.id}: ${r.message}\n    /${r.pattern}/ in ${(r.paths ?? ["every file"]).join(", ")}${r.exclude ? `, not ${r.exclude.join(", ")}` : ""}`);
            deps.out('Use one with "checks": { "patterns": ["raw-colour"] } in orchid.config.json.');
            return;
        }
        const p = open();
        const config = loadConfig(p.paths.root);
        ownTaskOnly(opts.task, "check");
        // A check against another base checks something else, so it counts for no task (#317: `--base HEAD`
        // checked nothing and passed for the task).
        const otherBase = !!opts.base && !baseRefs(config).includes(opts.base);
        const checked = checkedTask(p, opts.task, opts.stream);
        const taskId = otherBase ? undefined : checked;
        const where = runLocation(p, deps.cwd, checked, opts.stream);
        if (where.note)
            deps.err(where.note);
        if (otherBase)
            deps.err(`Checked against ${opts.base}, not ${baseRefs(config).join(" or ")}, so this run counts for no task.`);
        const streams = p.ledger
            .listStreams()
            .filter((s) => s.status !== "merged" && s.status !== "dropped")
            .map((s) => ({ id: s.id, owned: s.owned_paths }));
        const started = Date.now();
        const state = gitState(where.cwd);
        const result = runChecks(where.cwd, config, streams, opts.base);
        const { blocked, modes } = enforceFindings(p.ledger, config, result.findings, who().kind === "owner" ? "cli" : "agent", taskId);
        const run = p.ledger.startRun({
            task_id: taskId,
            stream_id: where.stream,
            kind: "check",
            command: `orchid check${opts.base ? ` --base ${opts.base}` : ""}`,
            cwd: where.cwd,
            branch: state.branch ?? undefined,
            commit_sha: state.commit ?? undefined,
            clean: state.clean ?? undefined,
            tree_problem: state.problem,
        });
        noteRunBase(p.ledger, run.id, state.commit, p.paths.root, config);
        // A check git couldn't run is a failed run, never a clean one (#307).
        const failedRead = result.problem;
        p.ledger.finishRun(run.id, blocked || failedRead ? 1 : 0, Date.now() - started);
        if (opts.json) {
            json({ ...result, blocked, modes, run: run.id });
        }
        else if (failedRead) {
            deps.err(`Orchid can't check what this branch adds: ${failedRead.why}. ${failedRead.fix}`);
        }
        else {
            if (!result.base)
                deps.err(`No ${opts.base ?? baseOf(config)} branch to compare with; pass --base <ref>.`);
            if (result.findings.length) {
                deps.out(formatFindings(result.findings));
                const byGate = [...new Set(result.findings.map((f) => f.gate))].map((g) => `${g} (${modes[g] ?? "warn"})`);
                deps.out(`${result.findings.length} finding${result.findings.length === 1 ? "" : "s"} in ${byGate.join(", ")}.`);
            }
            else {
                deps.out(`No findings in ${result.files.length} changed file${result.files.length === 1 ? "" : "s"}.`);
            }
            if (result.stale.length)
                deps.out(`Opt-outs that match nothing any more (delete them from orchid.config.json):\n${result.stale.map((s) => `  - ${s}`).join("\n")}`);
            if (blocked)
                deps.err("Blocked: fix the findings above, or add an opt-out with a reason to the rule in orchid.config.json.");
        }
        if (blocked || failedRead)
            taskExit = 1;
    });
    program
        .command("image <file>")
        .description("Share a picture (PNG, JPEG, GIF or WebP, up to 8 MB), such as a UI screenshot, in Discord: the stream's thread, #inbox with a question, or #orchestrator.")
        .option("--caption <text>", "what it shows, in a sentence")
        .option("--task <id>", "the task it belongs to (default: the task you work on)")
        .option("--stream <id>", "the stream whose thread gets it (default: the task's stream)")
        .option("--question <id>", "show it in #inbox with this question", parseIntStrict)
        .action((file, opts) => {
        const p = open();
        ownTaskOnly(opts.task, "image");
        const taskId = opts.task ?? who().task;
        const task = taskId ? p.ledger.getTask(taskId) : undefined;
        if (taskId && !task)
            throw new Error(`No task ${taskId}.`);
        const stream = opts.stream ?? task?.stream_id ?? undefined;
        if (stream && !p.ledger.getStream(stream))
            throw new Error(`No stream ${stream}.`);
        // Only files inside the project or one of its worktrees can be shared.
        const ctx = { ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root };
        const roots = [
            p.paths.root,
            ...p.ledger.listStreams().flatMap((x) => (x.worktree ? [x.worktree] : [])),
            ...p.ledger.listAgents().flatMap((a) => (a.worktree_path ? [a.worktree_path] : [])),
            ...(task ? [taskWorktree(ctx, task)] : []),
        ];
        const agent = p.ledger.listAgents().find((a) => a.task_id === taskId && a.status === "running")?.id;
        const post = postImage(p.ledger, p.paths.dir, roots, path.resolve(deps.cwd, file), { caption: opts.caption, stream, task: taskId, question: opts.question, agent }, who().kind === "owner" ? "cli" : "agent");
        const where = post.question ? `#inbox with question #${post.question}` : post.stream ? `stream ${post.stream}'s thread` : "#orchestrator";
        deps.out(`Image ${post.id} (${post.name}) will appear in ${where}.`);
    });
    program
        .command("share <file>")
        .description("Spikes: share a file the spike made (an HTML prototype, a zip, a diagram, a report, data) in the spike's Discord thread, with a note on what to evaluate. Refused: files that hold or look like secrets, and HTML using common ways a page reaches other hosts (best effort).")
        .requiredOption("--note <text>", "what to look at or try, and any limits, in a sentence or two")
        .option("--task <id>", "the spike it belongs to (default: the task you work on)")
        .option("--preview <file>", "a smaller preview or subset, posted when the file is too large for Discord")
        .action(async (file, opts) => {
        const p = open();
        ownTaskOnly(opts.task, "share");
        const taskId = opts.task ?? who().task;
        if (!taskId)
            throw new Error("Which spike? Pass --task <id>.");
        const task = p.ledger.getTask(taskId);
        if (!task)
            throw new Error(`No task ${taskId}.`);
        if (!isSpikeTask(p.ledger, taskId))
            throw new Error(`${taskId} is not a spike; orchid share is for spikes. Share a picture with orchid image.`);
        if (!task.stream_id)
            throw new Error(`${taskId} has no stream, so it has no thread to share in. Open one: orchid stream open <name> --task ${taskId}.`);
        // The same places a picture may come from (orchid image).
        const ctx = { ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root };
        const roots = [
            p.paths.root,
            ...p.ledger.listStreams().flatMap((x) => (x.worktree ? [x.worktree] : [])),
            ...p.ledger.listAgents().flatMap((a) => (a.worktree_path ? [a.worktree_path] : [])),
            taskWorktree(ctx, task),
        ];
        const rel = (real) => {
            for (const r of [...roots].sort((a, b) => b.length - a.length)) {
                const base = tryReal(r) ?? r;
                const x = path.relative(base, real);
                if (x && !x.startsWith("..") && !path.isAbsolute(x))
                    return x.split(path.sep).join("/");
            }
            return path.basename(real);
        };
        const agent = p.ledger.listAgents().find((a) => a.task_id === taskId && a.status === "running")?.id;
        const post = await shareArtifact(p.ledger, p.paths.dir, roots, rel, { file: path.resolve(deps.cwd, file), note: opts.note, stream: task.stream_id, task: taskId, agent, preview: opts.preview ? path.resolve(deps.cwd, opts.preview) : undefined }, who().kind === "owner" ? "cli" : "agent");
        // The record is the stream notes, not the Discord message.
        const notes = streamNotesPath(p.paths.dir, task.stream_id);
        mkdirSync(path.dirname(notes), { recursive: true });
        appendFileSync(notes, `- ${new Date().toISOString().slice(0, 10)}: artifact: ${post.file} — posted ${post.name}${post.revision > 1 ? ` (revision ${post.revision})` : ""}${post.kept ? " (too large to check or upload; kept here)" : ""}: ${post.note}\n`);
        deps.out(post.kept ? `${post.name} is too large to check, so it stays here (${post.file}); its path and size go to stream ${task.stream_id}'s thread.` : `${post.name} (artifact ${post.id}) will appear in stream ${task.stream_id}'s thread.`);
    });
    const gates = program.command("gates").description("The task and code gates.");
    gates
        .command("report")
        .description("Per gate: how often block mode would have refused, which gates are quiet enough to move to block, and which streams could.")
        .option("--days <n>", "how far back", parseIntStrict, 7)
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const rows = gatesReport(p.ledger, config, opts.days);
        const streams = streamPromotions(p.ledger, config, opts.days);
        if (opts.json)
            return json({ gates: rows, streams });
        deps.out(formatGatesReport(rows, opts.days, streams));
    });
    gates
        .command("set <gate> <mode>")
        .description('Set a gate\'s mode ("all" for every gate) for a stream (off, warn, block) or a task (block, strict). Tightening applies at once; loosening a stream needs the owner, and a task never loosens.')
        .option("--stream <id>", "the stream")
        .option("--task <id>", "the task")
        .action((name, mode, opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        if (Boolean(opts.stream) === Boolean(opts.task))
            throw new Error("Give --stream or --task (one of them).");
        // A misspelt gate would be stored and never read (#191).
        if (name !== ALL && !isGateName(name))
            throw new Error(`There is no gate named "${name}". Gates: ${GATE_NAMES.join(", ")}; or all.`);
        const gate = name;
        const actor = who().id;
        const r = opts.stream
            ? setStreamMode(p.ledger, config, opts.stream, gate, mode, { owner: who().kind === "owner", actor })
            : setTaskMode(p.ledger, config, opts.task, gate, mode, actor);
        refresh();
        deps.out(r.message);
    });
    gates
        .command("show")
        .description("The modes in force: the project's, each stream's, and each open task's effective mode.")
        .action(() => {
        const p = open();
        const config = loadConfig(p.paths.root);
        deps.out(`Project: ${config.enforcement}${Object.keys(config.gates).length ? ` (${Object.entries(config.gates).map(([g, m]) => `${g} ${m}`).join(", ")})` : ""}`);
        for (const s of p.ledger.listStreams().filter((x) => x.status !== "dropped" && x.status !== "merged")) {
            deps.out(`Stream ${s.id}: ${describeStreamModes(p.ledger, config, s.id)}`);
            for (const t of p.ledger.streamTasks(s.id).filter((x) => x.status !== "done" && x.status !== "dropped")) {
                deps.out(`  ${t.id}${t.risk ? ` (${t.risk} risk)` : ""}: ${effectiveMode(p.ledger, config, undefined, t)}`);
            }
        }
    });
    program
        .command("ci")
        .description("GitHub CI as evidence.")
        .command("sync")
        .description("Record the GitHub checks on the task's head commit as a \"ci\" run (needs github.repo and a logged-in gh).")
        .option("--task <id>", "the task (default: the task you work on)")
        .option("--stream <id>", "the stream's worktree")
        .option("--sha <commit>", "this commit instead of the worktree's head")
        .action(async (opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        if (!config.github && !deps.ci)
            throw new Error("CI sync needs github.repo in orchid.config.json.");
        ownTaskOnly(opts.task, "ci sync");
        const taskId = checkedTask(p, opts.task, opts.stream);
        const where = runLocation(p, deps.cwd, taskId, opts.stream);
        const state = gitState(where.cwd);
        const asked = opts.sha ?? state.commit;
        if (!asked)
            throw new Error(`Could not read the head commit in ${where.cwd}.`);
        // The forge is asked about a full commit id Orchid resolved, never a name it would resolve itself.
        const sha = fullCommit([p.paths.root, where.cwd], asked);
        if (!sha)
            throw new Error(`"${asked}" is not a commit Orchid can find here; give the full commit id, or a branch as refs/heads/<name> or refs/remotes/<remote>/<name>.`);
        const source = deps.ci ?? requireForge(p.paths.root, config).ci();
        const checks = await latestRuns(source, sha);
        const short = sha.slice(0, 10);
        const elsewhere = checks.find((c) => c.sha && c.sha.toLowerCase() !== sha);
        if (elsewhere)
            throw new Error(`The forge reported checks on ${elsewhere.sha.slice(0, 10)}, not ${short}; nothing recorded.`);
        const verdict = ciVerdict(checks);
        if (verdict.state === "none") {
            deps.out(`No checks on ${short} yet. Push the branch, then run this again.`);
            return;
        }
        if (verdict.state === "pending") {
            deps.out(`CI on ${short} is still running: ${verdict.waiting.join(", ")}.`);
            return;
        }
        const ok = verdict.state === "passed";
        // Only an answer in which every check names this commit is the forge's word about it (GitLab
        // and Gitea statuses name none): any other is kept as CI, but never marked as evidence.
        const named = checks.every((c) => c.sha?.toLowerCase() === sha);
        if (!named)
            deps.err("The forge named no commit for its checks, so this run is not evidence of a failure.");
        // One record per answer: a task's own runs on this commit for the done gate's passing run, and
        // a red forge answer once per commit under any task or stream, since that is one piece of
        // evidence however many tasks or stream labels sync it (#317; claims are keyed to the commit
        // too, record.ts claimEvidence). Looked up and recorded in one write transaction, so two syncs
        // at once record it once.
        let elsewhereRed;
        const recorded = p.ledger.transaction(() => {
            const mine = p.ledger.listRuns({ task_id: taskId, limit: 200 }).filter((r) => r.kind === "ci" && r.commit_sha === sha && isForgeRun(p.ledger, r) === named).at(-1);
            const last = named && !ok ? forgeRunsOn(p.ledger, sha).at(-1) : mine;
            if (last && (last.exit_code === 0) === ok) {
                if (!ok && last.stream_id !== where.stream)
                    elsewhereRed = last;
                return undefined;
            }
            // clean: the forge tested the commit itself, never a working tree. What makes this run evidence is
            // the forge mark below (evidence.ts), set only here, where Orchid read the conclusion from the forge.
            const run = p.ledger.startRun({ task_id: taskId, stream_id: where.stream, kind: "ci", command: `github checks on ${short}`, cwd: where.cwd, branch: opts.sha ? undefined : (state.branch ?? undefined), commit_sha: sha, clean: true });
            if (named)
                markForgeRun(p.ledger, run, sha);
            p.ledger.finishRun(run.id, ok ? 0 : 1, 0);
            return run;
        });
        if (recorded) {
            noteRunBase(p.ledger, recorded.id, sha, p.paths.root, config);
            refresh();
        }
        if (elsewhereRed) {
            const why = where.stream ? recordedUnder(elsewhereRed, where.stream) : "";
            const hint = why ? ` ${why[0].toUpperCase()}${why.slice(1)}.` : "";
            deps.err(`This red commit is already recorded as run #${elsewhereRed.id}${elsewhereRed.stream_id ? ` in stream ${elsewhereRed.stream_id}` : ", in no stream"}; it is one piece of evidence, so nothing new was recorded.${hint}`);
        }
        if (ok)
            deps.out(`CI passed on ${short} (${verdict.names.length} check${verdict.names.length === 1 ? "" : "s"}). Recorded as a ci run.`);
        else {
            deps.out(`CI failed on ${short}: ${verdict.failed.map((f) => `${f.name} (${f.conclusion})${f.url ? ` ${f.url}` : ""}`).join("; ")}.`);
            taskExit = 1;
        }
    });
    program
        .command("reuse")
        .description("Search before create.")
        .command("justify <file>")
        .description("Before a new file in a protected folder: name what you checked and why none of it fits.")
        .requiredOption("--checked <names>", "catalog entries or files you looked at, comma-separated", list)
        .requiredOption("--reason <text>", "why none of them fits")
        .action((file, opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const r = justify(p.ledger, config, p.paths, path.resolve(deps.cwd, file), opts.checked, opts.reason, who().kind === "owner" ? "cli" : "agent");
        if (r.unknown.length)
            deps.err(`Not in the catalog: ${r.unknown.join(", ")}.`);
        deps.out(`${r.rel}: noted. You may create it now.`);
    });
    const bug = program.command("bug").description("Bugs by class: the same failure seen twice is one bug with two hits.");
    bug
        .command("add [text]")
        .description("Report a bug: an error, stack trace, failing output or a plain description (from the text, --file, or stdin). Recurrences are counted, not filed again.")
        .option("--file <path>", "read the failure from a file, such as a log")
        .option("--task <id>", "the task it happened in (default: the task you work on)")
        .option("--stream <id>", "the stream it happened in")
        .action(async (text, opts) => {
        const p = open();
        const config = loadConfig(p.paths.root);
        const body = opts.file ? readText(agentPath(deps.env, open().paths.root, deps.cwd, opts.file)) : text && text !== "-" ? text : await (deps.stdin ?? readStdin)();
        const taskId = opts.task ?? who().task;
        const r = recordBug(p.ledger, config, { text: body, kind: "error", source: who().kind === "owner" ? "cli" : "agent", task_id: taskId, stream_id: opts.stream, report: true });
        if (r.action === "ignored")
            throw new Error("Nothing to report: the text is empty. Describe the bug, or paste the error message or stack trace.");
        const b = r.bug;
        const seen = bugHits(p.ledger, b.id).length;
        if (r.action === "new")
            deps.out(`Bug #${b.id}: ${b.title}`);
        else if (r.action === "recurred")
            deps.out(`Bug #${b.id} again (${seen} hits): ${b.title}${b.lesson ? `\nLesson from its fix: ${b.lesson}` : ""}`);
        else if (r.action === "escalated")
            deps.out(`Bug #${b.id} has shown up in ${r.cases.join(", ")}. ${r.taskId} in the inbox is for its root cause.`);
        else if (r.action === "reopened")
            deps.out(`Bug #${b.id} was fixed at ${r.fixedCommit?.slice(0, 10) ?? "an earlier commit"} and is back. Reopened as ${r.taskId}.`);
        refresh();
    });
    bug
        .command("list")
        .option("--status <status>", "open, fixed or wontfix")
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const rows = listBugs(p.ledger, opts.status).map((b) => {
            const all = bugHits(p.ledger, b.id);
            return { ...b, hits: all.filter((h) => !h.flaky).length, flaky: all.filter((h) => h.flaky).length };
        });
        if (opts.json)
            return json(rows);
        if (!rows.length)
            return deps.out("No bugs recorded.");
        deps.out(rows.map((b) => `#${b.id} [${b.status}] ${b.hits} hit(s)${b.flaky ? ` (+${b.flaky} that also passed on the same commit)` : ""}${b.task_id ? ` ${b.task_id}` : ""}${b.reopened ? `, reopened ${b.reopened}x` : ""}: ${b.title}`).join("\n"));
    });
    bug
        .command("show <id>")
        .action((id) => {
        const p = open();
        const b = getBug(p.ledger, Number(id));
        if (!b)
            throw new Error(`No bug #${id}`);
        json({ ...b, hits: bugHits(p.ledger, b.id) });
    });
    bug
        .command("lesson <id> <text>")
        .description("Record what to remember from a fix. It goes into the owning stream's notes, which every new agent there reads.")
        .action((id, text) => {
        const p = open();
        const b = addLesson(p.ledger, p.paths.dir, Number(id), text);
        deps.out(`Bug #${b.id}: lesson saved${b.stream_id || b.task_id ? " and added to the stream's notes" : ""}.`);
    });
    bug
        .command("wontfix <id>")
        .description("Owner only: stop tracking a bug; new hits are counted but nothing is filed.")
        .action((id) => {
        requireOwner(who(), "bug.wontfix");
        const p = open();
        p.ledger.db.prepare("UPDATE bugs SET status = 'wontfix' WHERE id = ?").run(Number(id));
        p.ledger.logEvent("bug.wontfix", { bug: Number(id) });
        deps.out(`Bug #${id}: wontfix`);
    });
    bug
        .command("report")
        .description("Recurring bug classes, the areas they come from, fixes that did not hold, and failures whose command also passed on the same commit.")
        .option("--days <n>", "how far back (default: bugs.reportDays, 7)", parseIntStrict)
        .option("--json", "print JSON")
        .action((opts) => {
        const p = open();
        const r = bugReport(p.ledger, opts.days ?? loadConfig(p.paths.root).bugs.reportDays);
        if (opts.json)
            return json(r);
        deps.out(formatBugReport(r));
    });
    program
        .command("discord")
        .description("Discord helpers.")
        .command("setup")
        .description("Create the channels Orchid needs that your server lacks (#inbox, #orchestrator, #alerts, #activity and the tasks forum), in an Orchid category, and save their ids. Uses DISCORD_TOKEN and DISCORD_GUILD_ID.")
        .option("--category <name>", "the category to put them in (default: Orchid · <project>)")
        .option("--no-category", "leave them outside any category")
        .action(async (opts) => {
        let client = deps.chat;
        // The machine-wide record of each project's channels (issue #22): another project's are never taken.
        const accountDb = deps.env.ORCHID_ACCOUNT_DB ?? (client ? undefined : defaultAccountDbPath(deps.env));
        if (!client) {
            const env = withOrchidEnv(deps.env);
            for (const k of ["DISCORD_TOKEN", "DISCORD_GUILD_ID"])
                if (!env[k])
                    throw new Error(`Missing ${k}. Run orchid setup --discord.`);
            const { DiscordJsChatClient } = await import("../discord/discordjs.js");
            client = new DiscordJsChatClient(env.DISCORD_TOKEN, env.DISCORD_GUILD_ID);
        }
        await client.connect();
        try {
            let store;
            let root;
            try {
                const p = open();
                store = ledgerChannelStore(p.ledger);
                root = p.paths.root;
            }
            catch {
                store = undefined;
            }
            const registry = accountDb ? new DiscordProjects(accountDb) : undefined;
            try {
                const guild = client.serverId?.() ?? "default";
                const project = root ?? deps.cwd;
                const category = opts.category ?? (registry ? categoryName(path.basename(project)) : categoryName());
                const r = await setupChannels(client, DEFAULT_CHANNELS, { store, category, moveAll: true, others: registry?.claimedByOthers(guild, project) });
                registry?.claim(guild, project, Object.values(r.ids).filter((x) => Boolean(x)));
                if (r.existing.length)
                    deps.out(`Already there: ${r.existing.join(", ")}`);
                if (r.created.length)
                    deps.out(`Created: ${r.created.join(", ")}`);
                if (r.recreated.length)
                    deps.out(`Made again (they had been deleted): ${r.recreated.join(", ")}`);
                if (r.moved.length)
                    deps.out(`Moved into ${category}: ${r.moved.join(", ")}`);
                for (const f of r.failed)
                    deps.err(`Could not set up ${f.name}: ${f.error}`);
                if (r.failed.length)
                    hookExit = 1;
                else
                    deps.out("Discord is ready. Mute #activity and the tasks forum if you like.");
            }
            finally {
                registry?.close();
            }
        }
        finally {
            await client.disconnect();
        }
    });
    registerUpdateCommand(program, deps, (code) => (hookExit = code));
    registerMaintenanceCommands(program, { deps, open, json, refresh, setExit: (code) => (hookExit = code) });
    registerDirectionCommands(program, stream, roadmapCommand, { deps, open, refresh, setExit: (code) => (hookExit = code) });
    registerDocsCommands(program, deps, (code) => (hookExit = code));
    registerReleaseCommands(program, { deps, open, openReadOnly, json, setExit: (code) => (hookExit = code) });
    registerOpsCommands(program, { deps, open, json, setExit: (code) => (hookExit = code) });
    registerRegenerateCommand(stream, { deps, open, who, where: (p, task, s) => runLocation(p, deps.cwd, task, s), setExit: (code) => (hookExit = code) });
    registerActorCommands(program, { deps, open, json });
    registerUndoCommands(program, { deps, open });
    /** The private folder the owner's dashboard commands share with the running Orchid (src/setup/user-paths.ts). */
    const ownerDir = async () => (await import("../setup/user-paths.js")).ownerUserDir(deps.env, process.platform, deps.home);
    program
        .command("skills")
        .description("Skills Orchid's agents can use, as the last supervised session loaded them (else read from disk, as a guess), and the plugins, flagging missing required ones.")
        .option("--filter <name>", "only skills whose name contains this")
        .option("--usage", "how often agents used each skill, and when last (from the hook)")
        .option("--json", "print JSON")
        .action(async (opts) => {
        const { listSkills, formatSkills } = await import("../skills/skills.js");
        const { orchidRoot } = await import("../update/update.js");
        const root = projectPaths(deps.cwd, deps.env).root;
        const { lastLoaded } = await import("../skills/last-loaded.js");
        const report = listSkills({
            root,
            orchidPlugin: path.join(deps.orchidRoot ?? orchidRoot(), "plugin"),
            home: deps.env.HOME,
            env: deps.env,
            required: loadConfig(root).requiredPlugins,
            filter: opts.filter,
            // The last session's own list when there is one (#266); --usage counts every skill on disk.
            loaded: opts.usage ? undefined : lastLoaded(deps.cwd, deps.env),
        });
        if (opts.usage) {
            const { usageLines, markSeen } = await import("../skills/manage.js");
            const p = open();
            markSeen(p.ledger, report.skills);
            return deps.out(usageLines(p.ledger, report).join("\n") || "No skills.");
        }
        if (opts.json)
            return json(report);
        deps.out(formatSkills(report));
        if (report.missing.length)
            hookExit = 1;
    });
    const dashboard = program
        .command("dashboard")
        .description("Check whether the dashboard is running, who can see it and what setting is saved. Use --open to sign in on this computer. Owner only.")
        .option("--open", "open the dashboard in your browser, signed in (asks the running dashboard for a new one-time link if needed)")
        .option("--link", "from the project folder, ask the running dashboard to replace its private one-time link without printing it")
        .option("--install-launcher", "add Orchid dashboard to your app menu (Linux)")
        .action(async (opts) => {
        if (opts.installLauncher) {
            if (isAgentEnv(deps.env))
                throw new Error("`orchid dashboard --install-launcher` is for the owner's own terminal; agents cannot run it.");
            if (process.platform !== "linux")
                throw new Error("The app-menu entry is made on Linux only so far; run `orchid dashboard --open` instead.");
            const { installLauncher, orchidCommand } = await import("../dashboard-link.js");
            const { orchidRoot } = await import("../update/update.js");
            const root = deps.orchidRoot ?? orchidRoot();
            deps.out(`Added Orchid dashboard to your app menu (${installLauncher({ command: orchidCommand(root), orchidRoot: root, env: deps.env, home: deps.env.HOME })}).`);
            return;
        }
        if (opts.link)
            requireOwner(who(), "dashboard.link");
        if (opts.open && (deps.bound || isAgentEnv(deps.env)))
            throw new Error("Only the owner opens the dashboard signed in. Agents cannot run `orchid dashboard --open`.");
        const ready = "A new one-time dashboard link is ready. Run `orchid dashboard --open`.";
        // A confirmed Discord Run belongs to its own process even if another Orchid runs on this machine.
        if (opts.link && deps.ownerGrant) {
            if (!(await import("../dashboard.js")).printDashboardLink())
                throw new Error("This Orchid is running without a dashboard. Run `orchid dashboard on` on this computer.");
            return deps.out(ready);
        }
        const { dashboardStatus } = await import("../dashboard-status.js");
        const status = dashboardStatus(deps.env, deps.home);
        if (!opts.link && !opts.open)
            return deps.out(status.detail);
        if (!status.live)
            throw new Error(status.detail);
        const { dashboardLinkFile, openDashboard, openInBrowser, renewDashboardLink } = await import("../dashboard-link.js");
        const file = dashboardLinkFile(deps.env, status.dir);
        const request = { file, port: status.live.port, waitMs: deps.dashboardWaitMs };
        // The link goes to the browser through a private page, never on a command line.
        const openUrl = deps.openUrl ?? ((url) => openInBrowser(url, status.dir, { until: () => !existsSync(file) }));
        const ok = opts.link ? await renewDashboardLink(request) : await openDashboard({ ...request, openUrl });
        if (!ok)
            throw new Error("The dashboard did not answer the link request. Run `orchid dashboard` to check its status.");
        deps.out(opts.link ? `${status.now} ${ready}` : "Opening the dashboard in your browser.");
    });
    // The dashboard setting (src/dashboard-settings.ts): a file in Orchid's private folder, which agents can neither read nor write.
    // The folder is the running Orchid's (ownerUserDir), so a shell with another XDG_CONFIG_HOME meets it there (#188).
    const settingFor = async (what) => {
        if (isAgentEnv(deps.env))
            throw new Error(`\`orchid dashboard ${what}\` is for the owner's own terminal; agents cannot run it.`);
        return import("../dashboard-settings.js");
    };
    const FOLLOWS = "A running Orchid follows this within a few seconds, unless it was started with --dashboard.";
    dashboard
        .command("on")
        .description("Serve the dashboard whenever Orchid runs (off by default). This computer only, unless --network.")
        .option("--port <port>", "the port (default 7420, or the one set before)", parseIntStrict)
        .option("--network", "let other devices on your network open it; they sign in with the access key (`orchid dashboard key`)")
        .option("--this-computer-only", "stop sharing it on the network")
        .option("--host <names>", "other names the page answers to, comma-separated, such as your Tailscale or reverse-proxy name; needs the access key; empty to clear")
        .action(async (o) => {
        const { dashboardSettingsFile, readDashboardSettings, writeDashboardSettings, whoCanSee, NO_KEY_REFUSAL, HOSTS_NEED_KEY } = await settingFor("on");
        const file = dashboardSettingsFile(deps.env, await ownerDir());
        const was = readDashboardSettings(file);
        if (o.network && o.thisComputerOnly)
            throw new Error("Choose one: --network or --this-computer-only.");
        if (o.port !== undefined && (o.port < 1 || o.port > 65535))
            throw new Error("The port must be between 1 and 65535.");
        const network = o.network ? true : o.thisComputerOnly ? false : was.network;
        if (network && !was.key)
            throw new Error(NO_KEY_REFUSAL);
        const hosts = o.host?.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
        if (hosts?.length && !was.key)
            throw new Error(HOSTS_NEED_KEY);
        const next = writeDashboardSettings(file, {
            on: true,
            network,
            ...(o.port !== undefined ? { port: o.port } : {}),
            ...(hosts !== undefined ? { hosts } : {}),
        });
        deps.out(`Saved setting — ${whoCanSee(next)}`);
        deps.out(FOLLOWS);
    });
    dashboard
        .command("off")
        .description("Turn off the saved dashboard setting. A run started with --dashboard keeps serving until it stops.")
        .action(async () => {
        const { dashboardSettingsFile, writeDashboardSettings, whoCanSee } = await settingFor("off");
        deps.out(`Saved setting — ${whoCanSee(writeDashboardSettings(dashboardSettingsFile(deps.env, await ownerDir()), { on: false }))}`);
        deps.out(FOLLOWS);
    });
    dashboard
        .command("key")
        .description("Make a new access key for signing in from other devices, shown once; the old one stops working and everyone signed in with it is signed out.")
        .option("--remove", "remove the key: the dashboard is then served on this computer only, at 127.0.0.1, and the names for a proxy are cleared")
        .action(async (o) => {
        const { dashboardSettingsFile, writeDashboardSettings, whoCanSee } = await settingFor("key");
        const file = dashboardSettingsFile(deps.env, await ownerDir());
        if (o.remove) {
            deps.out(`Saved setting — ${whoCanSee(writeDashboardSettings(file, { key: undefined, network: false, hosts: [] }))}`);
            deps.out(FOLLOWS);
            return;
        }
        const { newAccessKey } = await import("../dashboard-access.js");
        const made = newAccessKey();
        const next = writeDashboardSettings(file, { key: made.stored });
        // Shown here once, in your own terminal: Orchid keeps only a hash of it.
        deps.out(`Access key: ${made.key}`);
        deps.out("Save it in your password manager now: Orchid keeps only a hash and can't show it again.");
        deps.out(next.network ? FOLLOWS : "To let other devices on your network open the dashboard, run `orchid dashboard on --network`.");
    });
    program
        .command("supervise")
        .description("Run the supervisor and the Discord bot until stopped (Ctrl+C).")
        .option("--projects <file>", "JSON list of projects to run together (default: this repository)")
        .option("--no-discord", "run without Discord (alerts go to the terminal)")
        .option("--dashboard <port>", "serve the status page on 127.0.0.1:<port> (its state button can idle or stop Orchid; open it with `orchid dashboard --open` to use it)", parseIntStrict)
        .option("--dashboard-host <names>", "other names the status page may be read by, comma-separated, such as your Tailscale name (read-only there)")
        .option("--watch-only", "show project status in Discord without starting agents. Use --no-discord --dashboard 7420 for the dashboard alone")
        .option("--no-keeper", "run the daemon in this process, without the keeper that applies updates and rolls them back")
        .addOption(new Option("--child", "run as the keeper's daemon process").hideHelp())
        .action(async (opts) => {
        // A first run stops here, before the keeper starts anything, when a project has no commits
        // yet or git has no name and email to commit with: one plain sentence naming what to run,
        // never git's own error (#489). A setup problem: the keeper does not restart it.
        supervising = true;
        const warnWSL = (projects) => {
            const checks = runSteps([wslStep({ shell: deps.shell ?? realShell, env: deps.env }, projects.map((p) => p.root))]);
            if (checks.length)
                deps.err(formatChecks(checks, false));
        };
        if (!opts.watchOnly) {
            const roots = opts.projects ? (await import("../daemon.js")).loadProjects(path.resolve(deps.cwd, opts.projects)).filter((p) => p.supervise !== false) : [{ name: "", root: projectPaths(deps.cwd, deps.env).root }];
            if (!opts.child)
                warnWSL(roots);
            const problems = roots.flatMap((p) => {
                const problem = firstRunProblem(p.root);
                return problem ? [opts.projects ? `${p.name}: ${problem}` : problem] : [];
            });
            if (problems.length)
                throw new SetupProblem(problems.join("\n"));
        }
        // The keeper: run the daemon as a child, restart it onto a new version when an update is ready.
        if (opts.keeper && !opts.child) {
            const { spawn } = await import("node:child_process");
            const { childExit, runKeeper } = await import("../update/keeper.js");
            const { writeKeeperPid, orchidRoot } = await import("../update/update.js");
            writeKeeperPid(process.pid, deps.env);
            let child;
            // A stop asked of the keeper reaches the child, and ends a wait before a restart with no new child (#489 review).
            // The child takes repeats of it in its stride (src/process/stop-signals.ts). On Windows it is
            // never sent on: kill() there ends the child at once, and the child gets the console's Ctrl+C itself.
            const { forwardsStopSignals } = await import("../process/stop-signals.js");
            const stopping = new AbortController();
            const forward = (sig) => () => {
                stopping.abort();
                if (forwardsStopSignals() && child && child.exitCode === null && child.signalCode === null)
                    child.kill(sig);
            };
            process.on("SIGINT", forward("SIGINT"));
            process.on("SIGTERM", forward("SIGTERM"));
            hookExit = await runKeeper({
                spawnChild: () => new Promise((resolve) => {
                    child = deps.spawnChild ? deps.spawnChild([...argv, "--child"], deps.env) : spawn(process.execPath, [process.argv[1], ...argv, "--child"], { stdio: "inherit", env: deps.env });
                    child.on("exit", (code, signal) => resolve(childExit(code, signal)));
                }),
                shell: deps.shell ?? realShell,
                root: deps.orchidRoot ?? orchidRoot(),
                env: deps.env,
                log: deps.out,
                // The daemon's projects, whose ledgers a rollback must not move below (#488); best effort, the child reports a bad projects file itself.
                projects: await (async () => {
                    try {
                        if (!opts.projects)
                            return [projectPaths(deps.cwd, deps.env).root];
                        const { loadProjects } = await import("../daemon.js");
                        return loadProjects(path.resolve(deps.cwd, opts.projects)).map((p) => p.root);
                    }
                    catch {
                        return [];
                    }
                })(),
                stop: stopping.signal,
            });
            return;
        }
        const { startDaemon, loadProjects } = await import("../daemon.js");
        // The private folder this Orchid uses and its sandbox denies, for the owner's commands to use too (#188).
        const { clearRunningUserDir, recordRunningUserDir } = await import("../setup/env.js");
        // How this run ends: a stop (Ctrl+C, SIGTERM, the dashboard's Stop) or a restart for an update.
        // The stop signals are listened for from here, before the running-dir record is written and
        // the daemon starts and writes its lock, until the run ends (`finally` takes them away): a
        // signal during the start, the dashboard's included, stops it once the start is done, never
        // mid-way. One Ctrl+C can arrive more than once (the terminal sends it to this child and its
        // keeper, which sends it on): the handlers stay installed and only the first acts, so a copy
        // can't kill this process in the middle of the stop below. A later press says the stop is
        // still running; the one after forces the exit, so a start or stop that hangs stays stoppable,
        // and takes the record away first, so the doctor finds no stale one (#517, #495,
        // src/process/stop-signals.ts).
        const { onStopSignals } = await import("../process/stop-signals.js");
        let started = false;
        let end;
        const ended = new Promise((resolve) => (end = resolve));
        const signals = onStopSignals(() => {
            if (!started)
                deps.out("Stopping once the start finishes...");
            end(false);
        }, {
            say: deps.out,
            exit: (code) => {
                clearRunningUserDir(deps.home, deps.env);
                process.exit(code);
            },
        });
        dropStopListeners = () => signals.dispose();
        // A stop begun from the dashboard or for an update: a signal after it is a no-op too.
        const stop = () => {
            signals.begin();
            end(false);
        };
        const restart = () => {
            signals.begin();
            end(true);
        };
        recordRunningUserDir(deps.env, process.platform, deps.home);
        // One Claude login is shared by every project on the machine: pace and cap across them all.
        // Sessions inherit this, so `orchid stream open` in any project sees the same account.
        if (!deps.env.ORCHID_ACCOUNT_DB) {
            deps.env.ORCHID_ACCOUNT_DB = defaultAccountDbPath(deps.env);
        }
        process.env.ORCHID_ACCOUNT_DB ??= deps.env.ORCHID_ACCOUNT_DB;
        const projects = opts.projects
            ? loadProjects(path.resolve(deps.cwd, opts.projects))
            : [{ name: path.basename(projectPaths(deps.cwd, deps.env).root), root: projectPaths(deps.cwd, deps.env).root }];
        if (opts.watchOnly) {
            warnWSL(projects);
            for (const p of projects)
                p.supervise = false;
        }
        let chat;
        if (opts.discord) {
            const env = withOrchidEnv(deps.env);
            const need = (k) => {
                const v = env[k];
                if (!v)
                    throw new SetupProblem(`Missing ${k}. Run orchid setup --discord, or start with --no-discord.`);
                return v;
            };
            const { DiscordJsChatClient } = await import("../discord/discordjs.js");
            chat = { client: new DiscordJsChatClient(need("DISCORD_TOKEN"), need("DISCORD_GUILD_ID")), ownerId: need("DISCORD_OWNER_ID") };
        }
        const { NtfyNotifier } = await import("../discord/notify.js");
        const ntfy = withOrchidEnv(deps.env).NTFY_URL;
        const notifier = ntfy ? new NtfyNotifier(ntfy) : undefined;
        const { authProblem, findClaude, followLogin, loginKind, readAuthStatus, readAuthStatusAsync } = await import("../supervisor/auth.js");
        const claudeCli = deps.claudeCli ?? { find: findClaude, status: readAuthStatus, statusAsync: readAuthStatusAsync };
        let login;
        // Make sure the orchestrator will run on the Claude subscription login.
        const claude = claudeCli.find();
        const supervised = projects.filter((p) => p.supervise !== false);
        if (supervised.length) {
            if (!claude)
                throw new StartProblem("The `claude` CLI is not on PATH. Install Claude Code and log in first.");
            const status = claudeCli.status(claude);
            for (const p of supervised) {
                // The environment sessions start with: with allowApiBilling, an API key there stands in for a login.
                const problem = authProblem(status, loadConfig(p.root).allowApiBilling, process.env);
                if (problem)
                    throw new StartProblem(`${p.name}: ${problem}`);
            }
            login = loginKind(status);
            deps.out(status.loggedIn ? `Using ${claude} (logged in with ${status.authMethod ?? "unknown method"}). API key variables are removed from the orchestrator's environment.` : `Using ${claude} with the API key in the environment (not logged in; allowApiBilling is on).`);
        }
        // Without Discord, routine lines are one line in the terminal and in full in Orchid's log (#495).
        const { orchidHome } = await import("../update/update.js");
        const { appendLog } = await import("./pipes.js");
        const { BESIDE_JOBS_DB } = await import("../setup/user-paths.js");
        const logFile = path.join(orchidHome(deps.env), BESIDE_JOBS_DB.superviseLog);
        const daemon = await startDaemon({
            projects,
            runner: deps.sessionRunner ?? new (await import("../supervisor/sdk.js")).SdkSessionRunner(),
            chat,
            notifier,
            log: deps.out,
            startCommand: `${START_NO_DISCORD}${opts.projects ? ` --projects ${shellArg(opts.projects)}` : ""}${opts.watchOnly ? " --watch-only" : ""}`,
            detail: chat ? undefined : { write: (t) => appendLog(logFile, `${new Date().toISOString()} ${t}`), where: logFile },
            claudeExecutable: claude,
            // With each project's allowApiBilling and the API key variables present, this decides its billing (#142).
            login,
            env: deps.env,
            onRestart: opts.child ? restart : undefined,
            checkUpdates: true,
        });
        startedDaemon = daemon;
        let server;
        let follower;
        // The dashboard's Stop ends the run as Ctrl+C does: the one stop sequence below.
        let jobQueue;
        // Loaded only when a dashboard starts: off, none of its code runs.
        // Its one-time link goes to a file only the owner can read, never here: this output may
        // land in the journal of a service, which agents can read. It says here when the link is ready.
        const serve = async (port, host, extra) => {
            const { startDashboard } = await import("../dashboard.js");
            const { dashboardLinkFile } = await import("../dashboard-link.js");
            return startDashboard(daemon.projects, port, host, (jobQueue ??= new JobQueue(defaultJobsDbPath(deps.env))), {
                onStop: () => {
                    deps.out("Stop asked from the dashboard.");
                    stop();
                },
                log: deps.out,
                linkFile: dashboardLinkFile(deps.env),
                oneRun: !!opts.dashboard,
                // The badges follow a login change: re-read every few minutes, in the background.
                login: claude ? followLogin(login, async () => loginKind(await claudeCli.statusAsync(claude))) : login,
                ...extra,
            });
        };
        if (opts.dashboard) {
            // The flags decide this run's dashboard: this machine only, and the setting is not read.
            server = await serve(opts.dashboard, "127.0.0.1", { allowHosts: opts.dashboardHost?.split(",").map((h) => h.trim()).filter(Boolean) });
            deps.out(`Dashboard on http://127.0.0.1:${opts.dashboard}`);
        }
        else {
            // Without the flag, the dashboard setting (`orchid dashboard on|off`) decides, and is followed while Orchid runs.
            const { followDashboardSetting } = await import("../dashboard-host.js");
            const { dashboardSettingsFile } = await import("../dashboard-settings.js");
            follower = followDashboardSetting({ settingsFile: dashboardSettingsFile(deps.env), log: deps.out, start: (plan) => serve(plan.port, plan.host, { allowHosts: plan.allowHosts, accessKey: plan.accessKey }) });
            await follower.check();
        }
        started = true;
        const restarting = await ended;
        deps.out(restarting ? "Stopping for the update..." : "Stopping...");
        if (restarting)
            hookExit = RESTART_CODE;
        // The page first, every connection with it, so nothing on it acts while the rest stops (the same close `orchid dashboard off` uses).
        if (server)
            await (await import("../dashboard-host.js")).closeNow(server);
        await follower?.stop();
        await daemon.stop();
        // A Discord login given up on may still hold the process open (src/daemon.ts): it ends as a failed start does (src/cli/main.ts).
        if (daemon.discordSkipped)
            setTimeout(() => process.exit(hookExit), 1000).unref();
    });
    groupCommands(program);
    // `list` is question's default, so a mistyped subcommand would land there and read "too many
    // arguments for 'list'": name the mistake and the commands instead.
    const sub = argv[0] === "question" ? argv[1] : undefined;
    if (sub && !sub.startsWith("-") && sub !== "help" && !question.commands.some((c) => c.name() === sub)) {
        deps.err(`orchid: orchid question has no command "${oneLine(sub).slice(0, 40)}". Its commands: ${question.commands.map((c) => c.name()).join(", ")} (orchid question answer <id> <answer>).`);
        return 1;
    }
    try {
        // Every owner-only action let through is recorded before it acts, for the daemon's watch (src/authority/watch.ts).
        await withOwnerActionLog((action) => open().ledger.logEvent(OWNER_ACTION_EVENT, { action, argv }, ownerLabel("owner")), () => program.parseAsync(argv, { from: "user" }));
        return hookExit || taskExit;
    }
    catch (err) {
        if (err instanceof CommanderError) {
            return err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : err.exitCode || 1;
        }
        if (err instanceof ConfirmInDiscord) {
            const r = confirmInDiscord(open().ledger, argv, err, sup, verdict === "outside");
            (r.code ? deps.err : deps.out)(r.text);
            return r.code;
        }
        deps.err(`orchid: ${err.message}`);
        // A setup problem (a bad secrets file, a bad config, missing Discord values) stops Orchid for
        // good: a restart would only repeat it (src/setup/setup-problem.ts).
        // An unborn HEAD found later than the first-run check (a project's history reset under it) is the same setup problem.
        if (supervising && (err instanceof SetupProblem || err instanceof ConfigError || isUnborn(err))) {
            (await import("../setup/env.js")).clearRunningUserDir(deps.home, deps.env);
            deps.err(`Orchid stopped (exit ${EXIT_CONFIG}, a setup problem): fix the above, then start Orchid again.`);
            return EXIT_CONFIG;
        }
        // A start that can't work on this machine as it is (the agent CLI missing, no Claude login)
        // ends this process and its keeper with EXIT_START. Any other failure is a crash the keeper
        // restarts, waiting longer each time (#489).
        if (supervising && err instanceof StartProblem) {
            (await import("../setup/env.js")).clearRunningUserDir(deps.home, deps.env);
            deps.err(`Orchid could not start (exit ${EXIT_START}): fix the above, then start Orchid again.`);
            return EXIT_START;
        }
        return 1;
    }
    finally {
        // Every stop of supervise (a clean one, a failed start, a signal) takes its record away while it is still its own, so no later command trusts a folder no Orchid uses (#303, #495).
        if (supervising)
            (await import("../setup/env.js")).clearRunningUserDir(deps.home, deps.env);
        project?.close();
        // A failure after the daemon started (a dashboard port in use, say) stops it too: its hold
        // would otherwise keep this process up with nothing running. A clean stop has let it go already.
        if (startedDaemon?.held())
            await startedDaemon.stop().catch((err) => deps.err(`orchid: stopping after the failure: ${err.message}`));
        // Last: without the handlers the next Ctrl+C ends the process there and then, so nothing may be left to clean up (#580).
        dropStopListeners?.();
    }
}
/** The package version, plus the commit when Orchid runs from a git checkout (npm link). */
export function orchidVersion(root = orchidRoot()) {
    const version = installedVersion(root) ?? "unknown";
    // Git would otherwise walk up to an enclosing repository, such as Homebrew's (#677).
    if (installKind(root) !== "checkout")
        return version;
    try {
        const sha = execGit(["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (sha)
            return `${version} (${sha})`;
    }
    catch {
        // The checkout may have no commits yet.
    }
    return version;
}
/** The option(s) `--choice` picks, by 1-based number in `orchid question list` (pickChoices), checked against the --of stamp. */
export function choiceAnswer(q, choice, typed, stamp) {
    if (!q)
        throw new Error("No such question.");
    if (typed !== undefined)
        throw new Error("Give either the answer or --choice, not both.");
    const r = pickChoices(q, choice, stamp);
    if ("problem" in r)
        throw new Error(r.problem);
    return r.answer;
}
/**
 * The owner's request a task serves, verbatim (#620): the plan is derived from it, never the other
 * way round. Each line is quoted, so the owner's words are shown as theirs.
 */
function requestLines(ledger, taskId) {
    const request = ownerRequest(ledger, taskId);
    if (!request)
        return [];
    // Not a question's text: the owner's own message, quoted line by line.
    const { ref, text } = request;
    return [`The owner's request (${ref}), which the plan must keep: every explicit requirement in it, and nothing it excludes. Verification checks each line.`, ...text.split(LINE_BREAK).map((l) => `> ${l}`)];
}
