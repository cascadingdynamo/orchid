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
    /** Settings whose push failed since the last that worked: the session may run under any of them, or under the plan's. */
    unsure = [];
    last = Promise.resolve();
    /**
     * The plan again (it reads the disk and the ledger), pushed to the running session when it changed,
     * one push at a time. Throws when it can't; SandboxStillWider when the session may then allow more
     * than the plan does, so nothing may run in it.
     */
    refresh() {
        const mine = this.last.then(() => this.push());
        this.last = mine.catch(() => { });
        return mine;
    }
    async push() {
        if (this.plan.mode !== "sandboxed" || !this.session?.updateSandbox)
            return;
        const next = this.remake(this.loaded?.plugins.map((p) => p.path));
        if (!next.settings || (!this.unsure.length && JSON.stringify(next.settings) === JSON.stringify(this.plan.settings)))
            return;
        const before = [this.plan.settings, ...this.unsure];
        try {
            await this.session.updateSandbox(next.settings);
        }
        catch (err) {
            this.unsure.push(next.settings);
            if (before.some((s) => !s || allowsMore(s, next.settings)))
                throw new SandboxStillWider(err.message);
            throw err;
        }
        this.unsure = [];
        this.plan = next;
    }
}
/** A push that takes something away failed: the session may still allow it. */
export class SandboxStillWider extends Error {
}
/** Whether `a` allows anything `b` doesn't. A difference in anything but the four file lists and the hosts counts. */
function allowsMore(a, b) {
    const beyond = (x, y) => x.some((e) => !y.includes(e));
    const rest = (s) => JSON.stringify({ ...s, filesystem: null, network: { ...s.network, allowedDomains: null } });
    return (beyond(a.filesystem.allowWrite, b.filesystem.allowWrite) ||
        beyond(a.filesystem.allowRead, b.filesystem.allowRead) ||
        beyond(b.filesystem.denyWrite, a.filesystem.denyWrite) ||
        beyond(b.filesystem.denyRead, a.filesystem.denyRead) ||
        beyond(a.network.allowedDomains, b.network.allowedDomains) ||
        rest(a) !== rest(b));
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
