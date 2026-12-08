import { query, type Options, type PermissionMode, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { sandboxSupport, type SandboxSettings, type SandboxSupport } from "../authority/sandbox.js";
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
  const sdkOptions: Options = {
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
  if (options.claudeExecutable) sdkOptions.pathToClaudeCodeExecutable = options.claudeExecutable;
  if (options.allowedTools?.length) sdkOptions.allowedTools = options.allowedTools;
  // Checked against SDK 0.3.336's Options.sandbox (SandboxSettings) and Claude Code 2.1.336 by a real run (scripts/sandbox-real-run.ts).
  if (options.sandbox) sdkOptions.sandbox = options.sandbox;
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

class SdkSession implements OrchestratorSession {
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly output = new AsyncQueue<SessionEvent>();
  private readonly q: Query;
  private readonly onModel?: StartOptions["onModel"];
  private closing = false;
  private rateLimited = false;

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
          this.output.push({ type: "init", sessionId: message.session_id, claudeVersion: message.claude_code_version });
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
        if (message.parent_tool_use_id) break; // a subagent's message
        const text = message.message.content
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text) this.output.push({ type: "text", text });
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
  message: { subtype: string; usage?: unknown; total_cost_usd?: number },
  rateLimited: boolean,
): Extract<SessionEvent, { type: "turn_end" }> {
  // Tokens the turn processed, cache reads left out (they cost little); a fallback measure for scheduled jobs.
  const u = message.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number } | undefined;
  const tokens = u ? (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : undefined;
  const cost = typeof message.total_cost_usd === "number" && Number.isFinite(message.total_cost_usd) ? { costUsd: message.total_cost_usd } : {};
  return message.subtype === "success" && !rateLimited
    ? { type: "turn_end", ok: true, tokens, ...cost }
    : {
        type: "turn_end",
        ok: false,
        tokens,
        ...cost,
        error: rateLimited ? "usage limit reached" : message.subtype,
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
