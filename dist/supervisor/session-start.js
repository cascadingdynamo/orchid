import { sessionEnv } from "./session-env.js";
/**
 * What lasts as long as one session, the orchestrator's and each worker's alike (#331): its sandbox
 * plan, made again before each command, what it loaded, and the skills it runs. sessionStartOptions
 * takes one, so no session starts without it; it ends with the session, so nothing in it outlives it.
 */
export class SessionLife {
    identity;
    plan;
    remake;
    /** The running session, once it has started. */
    session;
    /** What the session's own init said it loaded. */
    loaded;
    /** The skill each of its agents started last (agentOf). */
    skills = new Map();
    /** `remake`: the plan as it would be now, with the plugin folders the session loaded once it has said. */
    constructor(identity, plan, remake) {
        this.identity = identity;
        this.plan = plan;
        this.remake = remake;
    }
    /** The plan again (it reads the disk and the ledger), pushed to the running session when it changed. Throws when it can't. */
    async refresh() {
        if (this.plan.mode !== "sandboxed" || !this.session?.updateSandbox)
            return;
        const next = this.remake(this.loaded?.plugins.map((p) => p.path));
        if (!next.settings || JSON.stringify(next.settings) === JSON.stringify(this.plan.settings))
            return;
        await this.session.updateSandbox(next.settings);
        this.plan = next;
    }
}
export function sessionStartOptions(input) {
    const { config, pluginDir } = input;
    const { plan } = input.life;
    return {
        cwd: input.cwd,
        sessionId: input.sessionId,
        systemPromptAppend: input.systemPromptAppend,
        firstMessage: input.firstMessage,
        sandbox: plan.settings,
        env: sessionEnv({ ...input.env, config, planEnv: plan.env, pluginDir }),
        claudeExecutable: input.claudeExecutable,
        permissionMode: config.permissionMode,
        ...input.model,
        allowedTools: config.allowedTools,
        ...(input.tools ? { tools: input.tools } : {}),
        plugins: pluginDir ? [pluginDir] : undefined,
        settingSources: ["user", "project", "local"],
        canUseTool: input.hooks.canUseTool,
        onSkill: input.hooks.onSkill,
        afterBash: input.hooks.afterBash,
    };
}
