import { execGit } from "../git/daemon-git.js";
import { callerOf, requireOwner } from "../authority/index.js";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { formatChecks, GIT_INSTALL, runDoctor } from "../setup/doctor.js";
import { lastLoaded } from "../skills/last-loaded.js";
import { orchidEnvFile, readEnvFile, withOrchidEnv, writeEnvFile } from "../setup/env.js";
import { runWizard, SAID_AT_THE_END } from "../setup/wizard.js";
import { orchidRoot, realShell, shellGit } from "../update/update.js";
import { kindOfHost, makeForge } from "../forge/forge.js";
import { applyAdopt, keptDraft, surveyProject, writeAdoptDrafts } from "../setup/adopt.js";
import { loadConfig } from "../config.js";
import { askIntent, foundInRepo } from "../direction/intent.js";
import { Project, projectPaths } from "../ledger/project.js";
import { PidSessionProbe } from "../ledger/reconcile.js";
import { fromGit } from "../git/reported-path.js";
import { answerLines } from "../ledger/answer-how.js";
/** Ctrl-C or the end of input at a prompt: setup stops there, after saying what is left (#556). */
export class PromptClosed extends Error {
    constructor() {
        super("Setup stopped.");
    }
}
/** A terminal prompt; `secret` answers are not echoed. Rejects with PromptClosed on Ctrl-C or end of input. */
export const terminalAsk = (question, options) => new Promise((resolve, reject) => {
    let answered = false;
    let muted = false;
    const output = new Writable({
        write(chunk, _enc, done) {
            if (!muted)
                process.stdout.write(chunk);
            done();
        },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    // Without this the prompt closes and its promise never settles, so nothing after it runs.
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
        if (answered)
            return;
        process.stdout.write("\n");
        reject(new PromptClosed());
    });
    rl.question(question, (answer) => {
        answered = true;
        rl.close();
        if (options?.secret)
            process.stdout.write("\n");
        resolve(answer);
    });
    muted = Boolean(options?.secret);
});
const INTENT_ASKED = { purpose: "the purpose", release: "what the next release should do", "out-of-scope": "what is out of scope" };
/**
 * A project's first plan starts from the owner (#97): ask the purpose, the next release and what is
 * out of scope, with what the repo already says as recommendations or listed input. Never set
 * anything on its own. A project with release goals is not asked.
 */
export function askOwnerIntent(root, deps, input) {
    const p = new Project(projectPaths(root, deps.env), new PidSessionProbe(), { actor: "adopt" });
    try {
        const r = askIntent(p.ledger, input.name, foundInRepo(root, { roadmap: loadConfig(root).roadmap, description: input.description, milestones: input.milestones }));
        if (!r.asked.length)
            return undefined;
        const what = r.asked.map((q) => INTENT_ASKED[q.agent_id.slice("intent:".length)]);
        const list = what.length > 1 ? `${what.slice(0, -1).join(", ")}, and ${what.at(-1)}` : what[0];
        // Each with the exact command that answers it (src/ledger/answer-how.ts), the same as the supervise window prints (#495).
        return [
            `Asked you ${r.asked.length} question${r.asked.length === 1 ? "" : "s"} (${r.asked.map((q) => `#${q.id}`).join(", ")}): ${list}. Orchid drafts the plan from your answers, and you accept, change or drop each goal together with the tasks its question lists. Nothing is set until you answer.`,
            "Have a written brief? Run orchid plan brief <file> to review a draft answer to each question.",
            "Answer each here; orchid question list shows them in full:",
            ...answerLines(r.asked.map((q) => p.ledger.withRevision(q))),
            "Run orchid plan apply to use your answers now. Review and commit your project files, then run orchid supervise --no-discord for terminal use.",
        ].join("\n");
    }
    finally {
        p.close();
    }
}
function gitRoot(cwd) {
    try {
        return fromGit(execGit(["-C", cwd, "rev-parse", "--show-toplevel"], { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    }
    catch {
        return undefined;
    }
}
/**
 * Make `dir` a git repository with a first commit of what is already there (respecting any
 * .gitignore). The branch is the one git names (init.defaultBranch). git's own identity settings
 * are used, never changed: without a name and email to commit with (checked first, #489) the
 * commit is left for the user; setup's project step then says what to set and run (firstRunProblem).
 */
export function initRepository(shell, dir) {
    const git = (...args) => shellGit(shell, args, dir);
    const version = git("--version");
    if (!version.ok)
        return { message: "", error: version.kind === "missing" || version.kind === "error" ? `git is not installed. ${GIT_INSTALL}` : `${version.why}. ${version.fix}` };
    // git names the branch (init.defaultBranch, else its own default); Orchid lands work on whichever it is (#497).
    const init = git("init", "-q");
    if (!init.ok)
        return { message: "", error: init.why };
    const head = git("symbolic-ref", "--short", "HEAD");
    if (!head.ok)
        return { message: "", error: head.why };
    const branch = head.out.trim();
    const added = git("add", "-A");
    if (!added.ok)
        return { message: "", error: `Made ${dir} a git repository (branch ${branch}), but ${added.why}` };
    // Checked before the commit (#489): without a name and email git can't commit, and says so in its own words.
    const noIdentity = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].some((who) => {
        const r = git("var", who);
        return !r.ok && r.kind === "no-identity";
    });
    // What to set and run next is said once, by setup's project step (firstRunProblem), not here too.
    const later = `Made ${dir} a git repository (branch ${branch}), with no first commit yet: git has no name and email to commit with. ${SAID_AT_THE_END}`;
    if (noIdentity)
        return { message: later };
    const commit = git("commit", "-q", "--allow-empty", "-m", "chore: start the repository");
    if (!commit.ok) {
        if (commit.kind === "no-identity")
            return { message: later };
        return { message: `Made ${dir} a git repository (branch ${branch}), with no first commit yet: ${commit.why}. ${SAID_AT_THE_END}` };
    }
    return { message: `Made ${dir} a git repository (branch ${branch}) with a first commit of what was here.` };
}
export function registerSetupCommands(program, deps, setExit) {
    /**
     * `orchid setup --clear`: remove values from the secrets file. It is rewritten in place
     * (writeEnvFile), so every running sandbox keeps it hidden; deleting the file instead would leave
     * the next one Orchid makes readable to sandboxes already running (docs/guide/sandbox.md).
     */
    const clearSecrets = (list) => {
        const names = list.split(",").map((n) => n.trim()).filter(Boolean);
        const bad = names.find((n) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
        if (bad || !names.length) {
            deps.err(`${bad ? `"${bad}" is not a variable name` : "No names given"}. Name the values to clear, comma-separated, such as --clear ORCHID_GITHUB_TOKEN.`);
            setExit(1);
            return;
        }
        const file = orchidEnvFile(deps.env);
        const saved = readEnvFile(file);
        const set = names.filter((n) => n in saved);
        if (set.length)
            writeEnvFile(file, Object.fromEntries(set.map((n) => [n, undefined])), deps.env);
        if (set.length)
            deps.out(`Cleared ${set.join(", ")} in ${file}.`);
        for (const n of names.filter((n) => !set.includes(n)))
            deps.out(`${n} was not set in ${file}.`);
    };
    const setup = async (opts) => {
        let root = gitRoot(deps.cwd);
        if (!root) {
            const shell = deps.shell ?? realShell;
            const ask = opts.yes ? async () => "y" : (deps.ask ?? terminalAsk);
            const answer = (await ask(`${deps.cwd} is not a git repository yet. Orchid keeps every change on a branch, so it needs git. Make this folder a repository now (git init and a first commit)? [Y/n] `, { default: "y" })).trim();
            if (answer && !/^y(es)?$/i.test(answer)) {
                deps.err("Run `git init` here (or cd into your project), then `orchid setup` again.");
                setExit(1);
                return;
            }
            const r = initRepository(shell, deps.cwd);
            if (r.error) {
                deps.err(r.error);
                setExit(1);
                return;
            }
            deps.out(r.message);
            root = gitRoot(deps.cwd);
            if (!root) {
                setExit(1);
                return;
            }
        }
        const { DiscordJsChatClient } = await import("../discord/discordjs.js");
        const code = await runWizard({
            root,
            env: deps.env,
            shell: deps.shell ?? realShell,
            ask: deps.ask ?? terminalAsk,
            out: deps.out,
            yes: opts.yes,
            template: opts.template,
            discord: opts.discord,
            installPlugin: opts.pluginInstall === false ? false : opts.yes ? true : undefined,
            chat: deps.chat ? () => deps.chat : (token, guild) => new DiscordJsChatClient(token, guild),
            orchidPlugin: path.join(deps.orchidRoot ?? orchidRoot(), "plugin"),
        });
        setExit(code);
        if (code === 0 && process.platform === "linux") {
            // The owner opens the dashboard from the app menu, not a terminal (docs/guide/dashboard.md).
            const { installLauncher, orchidCommand } = await import("../dashboard-link.js");
            const root = deps.orchidRoot ?? orchidRoot();
            deps.out(`Added Orchid dashboard to your app menu (${installLauncher({ command: orchidCommand(root), orchidRoot: root, env: deps.env, home: deps.env.HOME })}).`);
        }
        if (code === 0) {
            const asked = askOwnerIntent(root, deps, { name: path.basename(root) });
            if (asked)
                deps.out(asked);
        }
    };
    program
        .command("setup")
        .description("Set Orchid up for this project in a few answers: prerequisites, a preset, the Claude Code plugin, and Discord if you want it.")
        .option("--template <name>", "the preset (default: detected from the files: node, python or default)")
        .option("--discord", "set up the Discord bot now")
        .option("--no-discord", "skip Discord (use the terminal)")
        .option("--no-plugin-install", "do not install Orchid's Claude Code plugin with the claude CLI")
        .option("-y, --yes", "take every default without asking")
        .option("--clear <names>", "only remove these values from Orchid's secrets file, comma-separated (such as ORCHID_GITHUB_TOKEN); the file is rewritten in place, never deleted")
        .action(async (opts) => {
        if (opts.clear !== undefined)
            return clearSecrets(opts.clear);
        try {
            await setup(opts);
        }
        catch (err) {
            if (!(err instanceof PromptClosed))
                throw err;
            deps.err(err.message);
            setExit(130);
        }
    });
    program
        .command("adopt")
        .description("Bring Orchid to a project that already exists: read it, and draft a roadmap, doc areas, a release preset and a warn-mode config in .orchid/adopt/ for you to review. --apply copies them into place.")
        .option("--apply", "copy the reviewed drafts into the project (never over a file you have)")
        .action(async (opts) => {
        const root = gitRoot(deps.cwd);
        if (!root) {
            deps.err("Not in a git repository. Run `orchid setup` here; it offers to make one.");
            setExit(1);
            return;
        }
        if (opts.apply) {
            requireOwner(callerOf(deps), "adopt.apply");
            const r = applyAdopt(root);
            if (r.copied.length)
                deps.out(`Applied: ${r.copied.join(", ")}.`);
            for (const file of r.kept)
                deps.out(keptDraft(root, file));
            if (r.settings)
                deps.out("Updated .claude/settings.json: Claude Code's credit lines follow attribution.claude.");
            deps.out("Run orchid setup for hooks and the plugin, then orchid health baseline. For terminal use, start with orchid supervise --no-discord.");
            return;
        }
        let milestones;
        const remote = surveyProject(root).remote;
        const kind = remote && kindOfHost(remote.host);
        if (remote && kind) {
            try {
                milestones = await (deps.issues ?? makeForge(kind, remote.repo, remote.host).issues()).listMilestones();
            }
            catch {
                milestones = undefined; // gh missing or not logged in: the layout and README still give a draft.
            }
        }
        const survey = surveyProject(root, { milestones });
        const r = writeAdoptDrafts(root, survey);
        deps.out(`Read ${survey.name}: ${survey.areas.length} area(s), ${survey.docs.length} doc(s), ${survey.tags.length} release tag(s)${milestones ? `, ${survey.milestones.length} open milestone(s)` : ""}.`);
        deps.out(`Drafted ${r.written.join(", ")}.`);
        const asked = askOwnerIntent(root, deps, { name: survey.name, description: survey.description, milestones: survey.milestones.map((m) => m.title) });
        if (asked)
            deps.out(asked);
        deps.out("Review .orchid/adopt/PLAN.md and edit the drafts, then run: orchid adopt --apply");
    });
    program
        .command("doctor")
        .description("Check everything Orchid needs on this machine and in this project, with how to fix each problem.")
        .option("--json", "print JSON")
        .action((opts) => {
        // A secrets file Orchid cannot read is one of the doctor's findings, not a crash.
        let env = deps.env;
        try {
            env = withOrchidEnv(deps.env);
        }
        catch {
            // runDoctor reports it (the "Secrets file" check).
        }
        const root = gitRoot(deps.cwd);
        const checks = runDoctor({ root, env, shell: deps.shell ?? realShell, orchidPlugin: path.join(deps.orchidRoot ?? orchidRoot(), "plugin"), loaded: root ? lastLoaded(root, deps.env) : undefined });
        deps.out(opts.json ? JSON.stringify(checks, null, 2) : formatChecks(checks));
        if (checks.some((c) => c.level === "fail"))
            setExit(1);
    });
}
