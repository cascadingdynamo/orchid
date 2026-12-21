import { query, type HookCallbackMatcher, type HookEvent, type Options, type PermissionMode, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { programPath } from "../fs/program.js";
import { sandboxSupport, type SandboxSettings, type SandboxSupport } from "../authority/sandbox.js";
import { skillNameOf } from "../skills/skills.js";
import { SANDBOX_FAILED } from "./sandboxing.js";
import {
  AsyncQueue,
  type ContextUsage,
  type ModelEvent,
  type OrchestratorSession,
  type SessionEvent,
  type SessionRunner,
  type StartOptions,
  type UsageLimitInfo,
} from "./session.js";

/**
 * Runs the orchestrator through the Claude Agent SDK. Not covered by the offline
 * tests (it needs a Claude login); exercise it locally with `orchid supervise`.
 *
 * Checked against @anthropic-ai/claude-agent-sdk 0.3.x on 2026-12-04: `query()` with
 * a streaming prompt, `sessionId`, `getContextUsage()`, and `compact_boundary`
 * system messages.
 */
/** The SDK options for a session, apart from the prompt. Exported for tests. */
export function sdkOptions(options: StartOptions): Options {
  // `env` replaces the subprocess environment, so a variable left out (such as an
  // API key the supervisor removed) is really gone.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
  // SDK 0.3.345+ asks us to choose. Keep sandbox settings available at launch even on
  // Claude Code before 2.1.327. The locked 0.3.336 predates this field in Options.
  const sdkOptions: Options & { settingsDelivery: "argv" } = {
    settingsDelivery: "argv",
    cwd: options.cwd,
    sessionId: options.sessionId,
    systemPrompt: { type: "preset", preset: "claude_code", append: options.systemPromptAppend },
    env,
    // Load the user's, the project's and local settings: their skills, plugins, MCP servers and
    // CLAUDE.md, exactly as a plain `claude` in that folder would (checked against SDK 0.3.336:
    // omitting the option loads all three today, but say so rather than rely on the default).
    settingSources: options.settingSources ?? ["user", "project", "local"],
  };
  if (options.plugins?.length) sdkOptions.plugins = options.plugins.map((p) => ({ type: "local" as const, path: p }));
  if (options.permissionMode) sdkOptions.permissionMode = options.permissionMode as PermissionMode;
  if (options.model) sdkOptions.model = options.model;
  // Checked against SDK 0.3.336's Options.fallbackModel: used when the model is overloaded or unavailable (#256).
  if (options.fallbackModel) sdkOptions.fallbackModel = options.fallbackModel;
  // By its absolute path (src/fs/program.ts): a bare `claude` (claudePath) is never found in the session's working folder (#237).
  if (options.claudeExecutable) sdkOptions.pathToClaudeCodeExecutable = programPath(options.claudeExecutable);
  if (options.allowedTools?.length) sdkOptions.allowedTools = options.allowedTools;
  if (options.disallowedTools) sdkOptions.disallowedTools = options.disallowedTools;
  if (options.tools) sdkOptions.tools = options.tools;
  // Checked against SDK 0.3.336's Options.sandbox (SandboxSettings) and Claude Code 2.1.336 by a real run (scripts/sandbox-real-run.ts).
  if (options.sandbox) sdkOptions.sandbox = options.sandbox;
  const hooks = sessionHooks(options);
  if (Object.keys(hooks).length) sdkOptions.hooks = hooks;
  return sdkOptions;
}

/**
 * What a system message says about the session's model (#256), or undefined. Checked against SDK
 * 0.3.336's types: the init message's `model`; `model_refusal_fallback`, where Claude Code re-ran a
 * declined request on a model it chose and the session goes on there (`scope: "local"` was a
 * subagent's request and leaves the session's model alone; absent means the session's; "revert" is
 * no longer sent but kept in the type, and means back on the original); and
 * `model_refusal_no_fallback`, which ended the turn and has no scope.
 */
export function modelEventOf(message: SDKMessage): ModelEvent | undefined {
  if (message.type !== "system") return undefined;
  if (message.subtype === "init") return message.model ? { type: "running", model: message.model } : undefined;
  if (message.subtype === "model_refusal_fallback") {
    if (message.scope === "local") return undefined;
    if (message.direction === "revert") return { type: "running", model: message.original_model };
    return { type: "declined", from: message.original_model, to: message.fallback_model, category: message.api_refusal_category ?? null };
  }
  if (message.subtype === "model_refusal_no_fallback") return { type: "declined", from: message.original_model, category: message.api_refusal_category ?? null };
  return undefined;
}

/**
 * In-process hooks for what canUseTool never sees. Claude Code 2.1.339 allows the Skill tool itself
 * (no canUseTool call), but fires PreToolUse for it: probed with SDK 0.3.336, a project skill's
 * call logged \`Skill {"skill":...}\` in PreToolUse and nothing in canUseTool (#263). The hooks only
 * watch; they never decide, so a failure in one changes nothing about what runs.
 */
function sessionHooks(options: StartOptions): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};
  const onSkill = options.onSkill;
  if (onSkill) {
    hooks.PreToolUse = [
      {
        matcher: "Skill",
        hooks: [
          async (input) => {
            if (input.hook_event_name === "PreToolUse" && input.tool_name === "Skill") {
              const name = skillNameOf((input.tool_input ?? {}) as Record<string, unknown>);
              if (name) onSkill(name, { agentId: input.agent_id });
            }
            return { continue: true };
          },
        ],
      },
    ];
  }
  const afterBash = options.afterBash;
  if (afterBash) {
    // A failing command fires PostToolUseFailure (its error text), one that exits 0 fires PostToolUse.
    const after = (event: "PostToolUse" | "PostToolUseFailure"): HookCallbackMatcher[] => [
      {
        matcher: "Bash",
        hooks: [
          async (input) => {
            if ((input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") || input.tool_name !== "Bash") return { continue: true };
            const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? "");
            const failure = input.hook_event_name === "PostToolUseFailure";
            const output = failure ? input.error : bashOutput(input.tool_response);
            const note = afterBash(command, output, { agentId: input.agent_id, failed: failure || exitedNonZero(input.tool_response) });
            return note ? { continue: true, hookSpecificOutput: { hookEventName: event, additionalContext: note } } : { continue: true };
          },
        ],
      },
    ];
    hooks.PostToolUse = after("PostToolUse");
    hooks.PostToolUseFailure = after("PostToolUseFailure");
  }
  return hooks;
}

/** Display text from Claude Code, made safe to store and show: no control characters, bounded. */
const clean = (v: unknown, max = 300) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, max);

/**
 * What a session loaded, from its init message (#266), checked against SDK 0.3.336's SDKSystemMessage:
 * `skills` (names as the Skill tool takes them), `plugins` (name, path), `mcp_servers` (name, status)
 * and `plugin_errors` (plugin, type, message; absent when there are none). The issue called these
 * plugin warnings. Only names, paths and statuses are kept: never a server's config.
 */
export function loadedFromInit(message: { skills?: unknown; plugins?: unknown; mcp_servers?: unknown; plugin_errors?: unknown }): NonNullable<Extract<SessionEvent, { type: "init" }>["loaded"]> {
  const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
  return {
    skills: list<unknown>(message.skills).map((n) => clean(n, 200)).filter(Boolean),
    plugins: list<{ name?: unknown; path?: unknown }>(message.plugins).map((p) => ({ name: clean(p?.name, 200), path: clean(p?.path, 1000) })).filter((p) => p.name),
    mcpServers: list<{ name?: unknown; status?: unknown }>(message.mcp_servers).map((m) => ({ name: clean(m?.name, 200), status: clean(m?.status, 40) })).filter((m) => m.name),
    pluginErrors: list<{ plugin?: unknown; type?: unknown; message?: unknown }>(message.plugin_errors).map((e) => ({ plugin: clean(e?.plugin, 200), type: clean(e?.type, 60), message: clean(e?.message) })),
  };
}

/** Whether a Bash result that reached PostToolUse still reports a non-zero exit code. */
function exitedNonZero(response: unknown): boolean {
  const r = response as { exitCode?: unknown; exit_code?: unknown; returnCode?: unknown } | undefined;
  const code = r && typeof r === "object" ? (r.exitCode ?? r.exit_code ?? r.returnCode) : undefined;
  return typeof code === "number" && code !== 0;
}

/** A Bash result's text: its stdout and stderr when it has them (Claude Code's shape), else the value as JSON. */
function bashOutput(response: unknown): string {
  if (typeof response === "string") return response;
  const r = response as { stdout?: unknown; stderr?: unknown } | undefined;
  if (r && (typeof r.stdout === "string" || typeof r.stderr === "string")) return [r.stdout, r.stderr].filter((x) => typeof x === "string").join("\n");
  return JSON.stringify(response ?? "");
}


/**
 * Claude Code's own reason, when this message is a tool result saying the sandbox could not start
 * (#498): every sandboxed command of the session then fails the same way, so the first one is enough.
 * A subagent's result counts too: it runs in the same sandbox.
 */
export function sandboxFailureOf(message: SDKMessage, bashCalls?: ReadonlySet<string>): string | undefined {
  if (message.type !== "user") return undefined;
  const content = (message.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content as { type?: unknown; is_error?: unknown; content?: unknown; tool_use_id?: unknown }[]) {
    if (block?.type !== "tool_result" || block.is_error !== true) continue;
    // Given the session's Bash calls, only their results count: another tool's error is not the sandbox's.
    if (bashCalls && !(typeof block.tool_use_id === "string" && bashCalls.has(block.tool_use_id))) continue;
    // Anchored at the result's first block, which must be text: a leading image or other block is not
    // joined away to let a later block's text count as the start.
    const first = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? (block.content as { type?: unknown; text?: unknown }[])[0] : undefined;
    const text = typeof first === "string" ? first : first?.type === "text" && typeof first.text === "string" ? first.text : "";
    const m = SANDBOX_FAILED.exec(text.trimStart());
    // Its advice to restart and its refusal to run unsandboxed are Claude Code's, not the cause.
    if (m) return (m[1] ?? "").replace(/\s*Restart to retry\..*$/, "").trim() || "no reason given";
  }
  return undefined;
}

class SdkSession implements OrchestratorSession {
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly output = new AsyncQueue<SessionEvent>();
  private readonly q: Query;
  private readonly onModel?: StartOptions["onModel"];
  private closing = false;
  private rateLimited = false;
  /** The sandbox's start failure was told: once per session (#498). */
  private sandboxFailed = false;
  /** The session's Bash tool calls by id: a sandbox failure is read only from their results. */
  private readonly bashCalls = new Set<string>();

  constructor(options: StartOptions) {
    const opts = sdkOptions(options);
    this.onModel = options.onModel;
    const decide = options.canUseTool;
    if (decide) {
      opts.canUseTool = async (toolName, input, ctx) => {
        const d = await decide(toolName, input, { agentId: ctx.agentID });
        return d.allow ? { behavior: "allow", updatedInput: d.updatedInput ?? input } : { behavior: "deny", message: d.message };
      };
    }

    this.q = query({ prompt: this.input, options: opts });
    this.send(options.firstMessage);
    void this.consume();
  }

  get events(): AsyncIterable<SessionEvent> {
    return this.output;
  }

  private async consume(): Promise<void> {
    let error: string | undefined;
    try {
      for await (const message of this.q) this.translate(message);
    } catch (err) {
      error = (err as Error).message;
    }
    this.output.push(this.closing ? { type: "exit" } : { type: "exit", error: error ?? "session ended unexpectedly" });
    this.output.end();
  }

  private translate(message: SDKMessage): void {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          const m = modelEventOf(message);
          if (m) this.onModel?.(m);
          this.output.push({ type: "init", sessionId: message.session_id, claudeVersion: message.claude_code_version, loaded: loadedFromInit(message) });
        } else if (message.subtype === "model_refusal_fallback" || message.subtype === "model_refusal_no_fallback") {
          const m = modelEventOf(message);
          if (m) this.onModel?.(m);
        } else if (message.subtype === "compact_boundary") {
          this.output.push({
            type: "compacted",
            trigger: message.compact_metadata.trigger,
            preTokens: message.compact_metadata.pre_tokens,
          });
        }
        break;
      case "rate_limit_event":
        this.output.push({ type: "rate_limit", limit: toUsageLimit(message.rate_limit_info) });
        break;
      case "assistant": {
        if (message.error === "rate_limit") this.rateLimited = true;
        // Bash calls, a subagent's too, for the sandbox failure check: only a Bash result counts (#500).
        for (const b of message.message.content as { type?: unknown; name?: unknown; id?: unknown }[]) {
          if (b?.type === "tool_use" && b.name === "Bash" && typeof b.id === "string") this.bashCalls.add(b.id);
        }
        if (message.parent_tool_use_id) break; // a subagent's message
        const text = message.message.content
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text) this.output.push({ type: "text", text });
        break;
      }
      case "user": {
        const error = this.sandboxFailed ? undefined : sandboxFailureOf(message, this.bashCalls);
        if (error) {
          this.sandboxFailed = true;
          this.output.push({ type: "sandbox_failed", error });
        }
        break;
      }
      case "result":
        this.output.push(resultEvent(message, this.rateLimited));
        this.rateLimited = false;
        break;
    }
  }

  send(text: string): void {
    this.input.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage);
  }

  async contextUsage(): Promise<ContextUsage | undefined> {
    try {
      const usage = await this.q.getContextUsage({ detail: "summary" });
      return { fraction: usage.percentage / 100, totalTokens: usage.totalTokens, maxTokens: usage.maxTokens };
    } catch {
      return undefined;
    }
  }

  async interrupt(): Promise<void> {
    await this.q.interrupt();
  }

  async reloadPlugins(options: { refuseIfBusy?: boolean; holdOnCacheImpact?: boolean }): Promise<{ held: boolean }> {
    const r = (await this.q.reloadPlugins(options)) as { held?: boolean };
    return { held: Boolean(r.held) };
  }

  async updateSandbox(settings: SandboxSettings): Promise<void> {
    await this.q.applyFlagSettings({ sandbox: settings });
  }

  close(): void {
    this.closing = true;
    this.input.end();
    this.q.close();
  }
}

export class SdkSessionRunner implements SessionRunner {
  start(options: StartOptions): OrchestratorSession {
    return new SdkSession(options);
  }

  sandboxSupport(): SandboxSupport {
    return sandboxSupport();
  }
}

/**
 * The turn_end for an SDK result. `costUsd` is the SDK's `total_cost_usd`: by its documented type
 * (SDK 0.3.336) a running total for the whole query() call, so one Claude Code process, that
 * includes its subagents, and an estimate rather than the invoice. Not checked against a live run.
 */
export function resultEvent(
  message: { subtype: string; is_error?: boolean; result?: string; usage?: unknown; total_cost_usd?: number },
  rateLimited: boolean,
): Extract<SessionEvent, { type: "turn_end" }> {
  // Tokens the turn processed, cache reads left out (they cost little); a fallback measure for scheduled jobs.
  const u = message.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number } | undefined;
  const tokens = u ? (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : undefined;
  const cost = typeof message.total_cost_usd === "number" && Number.isFinite(message.total_cost_usd) ? { costUsd: message.total_cost_usd } : {};
  // A turn the API's own error ended (529, say) is a "success" with is_error, its text in `result`.
  return message.subtype === "success" && !message.is_error && !rateLimited
    ? { type: "turn_end", ok: true, tokens, ...cost }
    : {
        type: "turn_end",
        ok: false,
        tokens,
        ...cost,
        error: rateLimited ? "usage limit reached" : message.is_error && message.result ? message.result : message.subtype,
        ...(rateLimited ? { rateLimited: true } : {}),
      };
}

/**
 * Translate the SDK's rate-limit info. `resetsAt` arrives in seconds since the epoch
 * (the CLI copies the API's reset header); accept milliseconds too, in case that changes.
 */
export function toUsageLimit(info: {
  status: "allowed" | "allowed_warning" | "rejected";
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
}): UsageLimitInfo {
  const resetsAt = info.resetsAt === undefined ? undefined : info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
  const utilization = info.utilization === undefined ? undefined : info.utilization > 1 ? info.utilization / 100 : info.utilization;
  return {
    status: info.status,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(info.rateLimitType ? { window: info.rateLimitType } : {}),
    ...(utilization !== undefined ? { utilization } : {}),
  };
}
