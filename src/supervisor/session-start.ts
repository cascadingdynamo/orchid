import type { PlaceState, SandboxPlan } from "../authority/index.js";
import type { SandboxSettings } from "../authority/sandbox.js";
import type { OrchidConfig } from "../config.js";
import type { SessionModel } from "../models/session.js";
import { SESSION_TOOLS } from "./permissions.js";
import { sessionEnv, type SessionEnvInput } from "./session-env.js";
import type { OrchestratorSession, StartOptions } from "./session.js";
import type { SessionLoaded } from "../skills/skills.js";
import type { WorkerIdentity } from "./workers.js";

/** Who a session is, for its permissions: the orchestrator, or a worker in a session of its own (#106). */
export type SessionIdentity = { role: "orchestrator"; session: string } | WorkerIdentity;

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

/**
 * What lasts as long as one session, the orchestrator's and each worker's alike (#331): its sandbox
 * plan, made again before each command, what it loaded, and the skills it runs. sessionStartOptions
 * takes one, so no session starts without it; it ends with the session, so nothing in it outlives it.
 */
export class SessionLife {
  /** The running session, once it has started. */
  session?: OrchestratorSession;
  /** What the session's own init said it loaded. */
  loaded?: SessionLoaded;
  /** What a worker's place held at its first look at it, before anything it did (src/authority/approval.ts). */
  found?: PlaceState;
  /** And at the last look. */
  seen?: PlaceState;
  /** The skill each of its agents started last (agentOf). */
  readonly skills = new Map<string, { name: string; at: number; code: boolean }>();

  /** `remake`: the plan as it would be now, with the plugin folders the session loaded once it has said. */
  constructor(readonly identity: SessionIdentity, public plan: SandboxPlan, private readonly remake: (plugins?: string[]) => SandboxPlan) {}

  /** Settings whose push failed since the last that worked: the session may run under any of them, or under the plan's. */
  private unsure: SandboxSettings[] = [];
  private last: Promise<void> = Promise.resolve();

  /**
   * The plan again (it reads the disk and the ledger), pushed to the running session when it changed,
   * one push at a time. Throws when it can't; SandboxStillWider when the session may then allow more
   * than the plan does, so nothing may run in it.
   */
  refresh(): Promise<void> {
    const mine = this.last.then(() => this.push());
    this.last = mine.catch(() => {});
    return mine;
  }

  private async push(): Promise<void> {
    if (this.plan.mode !== "sandboxed" || !this.session?.updateSandbox) return;
    let next: SandboxPlan;
    try {
      next = this.remake(this.loaded?.plugins.map((p) => p.path));
    } catch (err) {
      throw new SandboxStillWider((err as Error).message);
    }
    if (!next.settings) throw new SandboxStillWider(next.reason);
    if ((!this.unsure.length && JSON.stringify(next.settings) === JSON.stringify(this.plan.settings))) return;
    const before = [this.plan.settings, ...this.unsure];
    try {
      await answered(this.session.updateSandbox(next.settings));
    } catch (err) {
      this.unsure.push(next.settings);
      if (err instanceof SandboxStillWider || before.some((s) => !s || allowsMore(s, next.settings!))) throw new SandboxStillWider((err as Error).message);
      throw err;
    }
    this.unsure = [];
    this.plan = next;
  }
}

/** The session may allow more than the plan does: a push that takes something away failed, one got no answer, or there is no plan. */
export class SandboxStillWider extends Error {}

/** How long Claude Code has to answer a push. */
export const PUSH_WAIT_MS = 10_000;

/** A push, given up on when it gets no answer: it may or may not have landed. */
async function answered(push: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new SandboxStillWider(`Claude Code gave no answer in ${PUSH_WAIT_MS / 1000} seconds`)), PUSH_WAIT_MS)));
  await Promise.race([push, late]).finally(() => clearTimeout(timer));
}

/** Whether `a` allows anything `b` doesn't. A difference in anything but the four file lists and the hosts counts. */
function allowsMore(a: SandboxSettings, b: SandboxSettings): boolean {
  const beyond = (x: string[], y: string[]) => x.some((e) => !y.includes(e));
  const rest = (s: SandboxSettings) => JSON.stringify({ ...s, filesystem: null, network: { ...s.network, allowedDomains: null } });
  return (
    beyond(a.filesystem.allowWrite, b.filesystem.allowWrite) ||
    beyond(a.filesystem.allowRead, b.filesystem.allowRead) ||
    beyond(b.filesystem.denyWrite, a.filesystem.denyWrite) ||
    beyond(b.filesystem.denyRead, a.filesystem.denyRead) ||
    beyond(a.network.allowedDomains, b.network.allowedDomains) ||
    rest(a) !== rest(b)
  );
}

export interface SessionStartInput {
  config: OrchidConfig;
  cwd: string;
  sessionId: string;
  systemPromptAppend: string;
  firstMessage: string;
  /** Its sandbox plan (planSandbox in sandboxing.ts: its settings and its caches' environment) and all else that lasts with it. */
  life: SessionLife;
  /** Who the session is and where Orchid's files are; the rest of its environment comes from the config and the plan. */
  env: Omit<SessionEnvInput, "config" | "planEnv" | "pluginDir">;
  /** Orchid's plugin, loaded into the session and named in its environment. */
  pluginDir?: string;
  claudeExecutable?: string;
  /** The only built-in tools the session has (a worker type's), else all of them. */
  tools?: string[];
  hooks: SessionHooks;
  /**
   * The session's model, its fallback and where Claude Code's reports of the model it runs go
   * (sessionModel in src/models/session.ts, #256). Required, so every session start picks and
   * records its model through the one call; without `models` in config it is `config.model`.
   */
  model: SessionModel;
}

export function sessionStartOptions(input: SessionStartInput): StartOptions {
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
    disallowedTools: SESSION_TOOLS,
    ...(input.tools ? { tools: input.tools } : {}),
    plugins: pluginDir ? [pluginDir] : undefined,
    settingSources: ["user", "project", "local"],
    canUseTool: input.hooks.canUseTool,
    onSkill: input.hooks.onSkill,
    afterBash: input.hooks.afterBash,
  };
}
