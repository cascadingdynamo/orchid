import { SESSION_TOOLS } from "./permissions.js";
import { sessionEnv } from "./session-env.js";
export function sessionStartOptions(input) {
    const { config, plan, pluginDir } = input;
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
        disallowedTools: SESSION_TOOLS,
        ...(input.tools ? { tools: input.tools } : {}),
        plugins: pluginDir ? [pluginDir] : undefined,
        settingSources: ["user", "project", "local"],
        canUseTool: input.hooks.canUseTool,
        onSkill: input.hooks.onSkill,
        afterBash: input.hooks.afterBash,
    };
}
