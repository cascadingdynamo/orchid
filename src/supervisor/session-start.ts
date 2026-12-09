import type { SandboxPlan } from "../authority/index.js";
import type { OrchidConfig } from "../config.js";
import { sessionEnv, type SessionEnvInput } from "./session-env.js";
import type { StartOptions } from "./session.js";

/**
 * The options every Claude session Orchid starts is given, the orchestrator's and each worker's
 * (#106, #317): one builder, so a feature wired into one session is wired into all of them. A guard
 * test (test/supervisor/session-start.test.ts) makes every `runner.start` call use it.
 */

/**
 * How Orchid answers and watches a session: its permission requests, the skills it starts (Claude
 * Code tells only the Skill PreToolUse hook, never canUseTool, #263) and its Bash output (the
 * sandbox's note on a read it hid, #264). All three are required, so no session goes without one.
 */
export interface SessionHooks {
  canUseTool: NonNullable<StartOptions["canUseTool"]>;
  onSkill: NonNullable<StartOptions["onSkill"]>;
  afterBash: NonNullable<StartOptions["afterBash"]>;
}

export interface SessionStartInput {
  config: OrchidConfig;
  cwd: string;
  sessionId: string;
  systemPromptAppend: string;
  firstMessage: string;
  /** The session's sandbox plan (sandboxInput in sandboxing.ts): its settings and its caches' environment. */
  plan: SandboxPlan;
  /** Who the session is and where Orchid's files are; the rest of its environment comes from the config and the plan. */
  env: Omit<SessionEnvInput, "config" | "planEnv" | "pluginDir">;
  /** Orchid's plugin, loaded into the session and named in its environment. */
  pluginDir?: string;
  claudeExecutable?: string;
  /** The only built-in tools the session has (a worker type's), else all of them. */
  tools?: string[];
  hooks: SessionHooks;
}

export function sessionStartOptions(input: SessionStartInput): StartOptions {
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
    model: config.model,
    allowedTools: config.allowedTools,
    ...(input.tools ? { tools: input.tools } : {}),
    plugins: pluginDir ? [pluginDir] : undefined,
    settingSources: ["user", "project", "local"],
    canUseTool: input.hooks.canUseTool,
    onSkill: input.hooks.onSkill,
    afterBash: input.hooks.afterBash,
  };
}
