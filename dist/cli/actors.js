import { existsSync } from "node:fs";
import path from "node:path";
import { callerOf, requireOwner, UNCONFIRMED_VAR } from "../authority/index.js";
import { ACTORS, actorHeld, enterIdle, idleStatus, idleStatusText, isPaused, ownerLeaveIdle, ownerSpendFreely, ownerSpendPaced, setPaused, spendFreelyText, switchKey } from "../actors/index.js";
import { usageBudget } from "../streams/usage.js";
import { modeLine, usageLines } from "../streams/usage-hold.js";
import { Account, defaultAccountDbPath } from "../streams/account.js";
import { configOrDefaults, loadConfig } from "../config.js";
/** `orchid idle` and `orchid actors`. */
export function registerActorCommands(program, ctx) {
    const { deps } = ctx;
    const who = () => callerOf(deps).id;
    const ownerOnly = () => {
        requireOwner(callerOf(deps), "idle");
    };
    const configFor = (root) => configOrDefaults(root, (problem) => deps.err(`${problem} This command can't read your working hours from it, and a running Orchid may not follow them until it loads.`));
    program
        .command("idle [state]")
        .description("Idle: the orchestrator keeps chatting with its context, and no new development starts. `orchid idle` turns it on, `orchid idle off` turns it off, `orchid idle status` shows it.")
        .action((state) => {
        const p = ctx.open();
        const s = (state ?? "on").toLowerCase();
        if (s === "status") {
            // The reason and the next change come from the one formatter every status display uses (#415).
            return deps.out(idleStatusText(idleStatus(p.ledger, configFor(p.paths.root))));
        }
        if (s !== "on" && s !== "off")
            throw new Error("Use `orchid idle`, `orchid idle off` or `orchid idle status`.");
        ownerOnly();
        if (s === "on")
            deps.out(enterIdle(p.ledger, who()) ? "Idle: no new development; running work finishes. `orchid idle off` turns it off." : "Already idle.");
        else
            deps.out(ownerLeaveIdle(p.ledger, who(), configFor(p.paths.root)) ? "Idle is off; development continues." : "Not idle.");
    });
    // The same stored pause as /orchid pause and /orchid resume (#120). Run from Discord's Run in the
    // daemon's process, the supervisor follows it at once (daemon.ts); with no daemon, at the next start.
    for (const verb of ["pause", "resume"]) {
        program
            .command(verb)
            .description(verb === "pause"
            ? "Stop all Claude use, as /orchid pause does: the orchestrator and its workers stop, running tasks are marked paused, and Orchid's own jobs hold until `orchid resume`. Owner only."
            : "Lift a pause, as /orchid resume does: the orchestrator starts again, interrupted tasks first. Owner only.")
            .option("--all", "every Orchid project on this machine (each one supervised on this account)")
            .action(async (opts) => {
            if (opts.all)
                return everyProject(verb);
            const p = ctx.open();
            requireOwner(callerOf(deps), "pause");
            if (verb === "pause") {
                if (isPaused(p.ledger))
                    return deps.out("Already paused.");
                setPaused(p.ledger, true);
                deps.out(deps.ownerGrant ? "Paused." : "Paused: the orchestrator does not start until `orchid resume`.");
            }
            else {
                // "Resume" covers every state that holds work (#538). Idle is its own owner decision (an
                // authority-watch revert asks the owner to redo the change first), so it is named, not lifted.
                const st = idleStatus(p.ledger, configFor(p.paths.root));
                const idle = st.state === "working" ? [] : [idleStatusText(st)];
                if (!isPaused(p.ledger))
                    return deps.out(["Not paused.", ...idle].join(" "));
                setPaused(p.ledger, false);
                deps.out([deps.ownerGrant ? "Resumed." : "Pause lifted: the orchestrator starts when `orchid supervise` runs.", ...idle].join(" "));
            }
        });
    }
    /**
     * `--all`: the same command in each project the account database knows, each judged on its own
     * (a supervised one asks in its own #inbox, or refuses without Discord). An agent is refused here.
     */
    const everyProject = async (verb) => {
        // Refuse an agent here; the owner's command is checked and recorded in each project, not here.
        const who = callerOf(deps);
        if (who.kind !== "owner" && who.kind !== "unconfirmed")
            requireOwner(who, "pause");
        const account = new Account(defaultAccountDbPath(deps.env));
        let roots;
        try {
            roots = account.projectRoots().filter((r) => existsSync(path.join(r, ".orchid", "orchid.db")));
        }
        finally {
            account.close();
        }
        if (!roots.length)
            throw new Error("No Orchid projects are recorded on this machine yet: each one is recorded once `orchid supervise` runs it.");
        const here = deps.ownerGrant ? ctx.open().paths.root : undefined;
        const { runCli } = await import("./app.js");
        let failed = 0;
        for (const root of roots) {
            const { [UNCONFIRMED_VAR]: _, ...env } = deps.env;
            // Discord's grant is for this project only: another daemon would take the write for forged.
            const code = await runCli([verb], { ...deps, cwd: root, env, ownerGrant: root === here ? deps.ownerGrant : undefined, out: (t) => deps.out(`[${path.basename(root)}] ${t}`), err: (t) => deps.err(`[${path.basename(root)}] ${t}`) });
            if (code)
                failed++;
        }
        if (failed)
            throw new Error(`${failed} of ${roots.length} project(s) did not ${verb}; see above.`);
    };
    // "Spend freely until the reset" (#232): the same owner action as /orchid usage in Discord.
    const usage = program.command("usage").description("Usage pacing: how it is set and what holds work back. `orchid usage free-until-reset` turns pacing off until the next weekly reset; `orchid usage paced` turns it back on sooner.");
    usage
        .command("status", { isDefault: true })
        .description("The usage mode, and what holds work back now, if anything.")
        .action(() => {
        const p = ctx.open();
        const config = loadConfig(p.paths.root);
        const b = usageBudget(p.ledger, config);
        deps.out([modeLine(b, config.usage), ...usageLines(b, config.usage, config.hookCommand)].join("\n"));
    });
    usage
        .command("free-until-reset")
        .description("Spend freely until the next weekly reset: pacing is off, only usage.hardLimit stops new streams, and it ends by itself at the reset. Owner only.")
        .action(() => {
        const p = ctx.open();
        deps.out(spendFreelyText(ownerSpendFreely(p.ledger, callerOf(deps)), loadConfig(p.paths.root).hookCommand));
    });
    usage
        .command("paced")
        .description("End spending freely before the reset: pacing applies again as orchid.config.json sets it. Owner only.")
        .action(() => {
        const p = ctx.open();
        deps.out(ownerSpendPaced(p.ledger, callerOf(deps)) ? "Paced again: usage pacing applies as orchid.config.json sets it." : "Not spending freely: pacing already applies.");
    });
    program
        .command("actors")
        .description("What acts on its own: every autonomous part, its switch in orchid.config.json, and whether it runs now.")
        .option("--json", "print JSON")
        .action((opts) => {
        const p = ctx.open();
        const config = loadConfig(p.paths.root);
        const rows = ACTORS.map((a) => ({ ...a, switch: switchKey(a.name), held: actorHeld(p.ledger, config, a.name) ?? null }));
        if (opts.json)
            return ctx.json(rows);
        for (const r of rows) {
            const state = "safety" in r && r.safety ? "always on (safety)" : r.held === "off" ? "off" : r.held === "idle" ? "held (idle)" : r.held === "paused" ? "held (paused)" : "on";
            deps.out(`${r.name.padEnd(16)} ${state.padEnd(18)} ${r.kind.padEnd(12)} ${r.every}: ${r.does}`);
        }
    });
}
