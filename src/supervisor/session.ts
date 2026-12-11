import type { SandboxSettings, SandboxSupport } from "../authority/sandbox.js";
import type { SessionLoaded } from "../skills/skills.js";
/**
 * The slice of a Claude session the supervisor drives. The Agent SDK adapter and
 * the scripted fake both implement it, so the supervisor is tested offline.
 */

export type SessionEvent =
  /** The session is up (Claude Code says so at each turn's start). `sessionId` is Claude's id for it; `loaded`, what it loaded (#266). */
  | { type: "init"; sessionId: string; claudeVersion?: string; loaded?: Omit<SessionLoaded, "session" | "at"> }
  /** Assistant text from the orchestrator itself (not from its subagents). */
  | { type: "text"; text: string }
  /**
   * A turn finished, successfully or not. `rateLimited` is set when a usage limit stopped it.
   * `costUsd`: the session process's estimated spend so far, a running total (not this turn's).
   */
  | { type: "turn_end"; ok: boolean; error?: string; rateLimited?: boolean; tokens?: number; costUsd?: number }
  /** Claude Code reported the subscription usage limit state. */
  | { type: "rate_limit"; limit: UsageLimitInfo }
  /** Claude Code compacted the conversation. */
  | { type: "compacted"; trigger: "manual" | "auto"; preTokens?: number }
  /** Claude Code's sandbox could not start, so no sandboxed command of the session can run (#498). `error`: its reason. Once per session. */
  | { type: "sandbox_failed"; error: string }
  /** The session ended. `error` is set when it ended without being asked to. */
  | { type: "exit"; error?: string };

/**
 * The session's model, as Claude Code reports it: the one it runs on (at its start), or one that
 * declined a request (its refusal fallback), with the model it went on with, if any.
 */
export type ModelEvent = { type: "running"; model: string } | { type: "declined"; from: string; to?: string; category?: string | null };

export interface UsageLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  /** When the window resets, in ms since the epoch, if Claude Code said. */
  resetsAt?: number;
  /** Which limit: five_hour, seven_day, seven_day_opus, and so on. */
  window?: string;
  /** Fraction of the window used, 0 to 1, if known. */
  utilization?: number;
}

export interface ContextUsage {
  /** Fraction of the window in use, 0 to 1. */
  fraction: number;
  totalTokens: number;
  maxTokens: number;
}

export interface OrchestratorSession {
  readonly events: AsyncIterable<SessionEvent>;
  /** Queue a user message. Delivered when the session is ready for it. */
  send(text: string): void;
  contextUsage(): Promise<ContextUsage | undefined>;
  /** Stop the current turn. */
  interrupt(): Promise<void>;
  /** End the session for good. Its events stream ends with an `exit` event. */
  close(): void;
  /**
   * Reload plugins from disk into the running session. With refuseIfBusy it throws an error whose
   * `errorCode` is "reload_plugins_busy" while a turn or an agent runs; with holdOnCacheImpact it
   * applies nothing (held: true) when the reload would change the tool list and cost the prompt cache.
   */
  reloadPlugins?(options: { refuseIfBusy?: boolean; holdOnCacheImpact?: boolean }): Promise<{ held: boolean }>;
  /** Replace the running session's sandbox settings (a new stream worktree's pointers to deny). */
  updateSandbox?(settings: SandboxSettings): Promise<void>;
}

export interface StartOptions {
  cwd: string;
  /** The OS sandbox for the session's shell commands (src/authority/sandbox.ts); unset runs them unsandboxed. */
  sandbox?: SandboxSettings;
  /** Claude session id to use, so hooks and the ledger agree on it. */
  sessionId: string;
  /** Appended to Claude Code's own system prompt. */
  systemPromptAppend: string;
  /** First user message of the session. */
  firstMessage: string;
  env: Record<string, string | undefined>;
  permissionMode?: string;
  model?: string;
  /** The model Claude Code switches to when `model` fails (src/models/: the tier below the top tier). */
  fallbackModel?: string;
  /** Told the model the session really runs on, and of each model that declined its work (src/models/session.ts). */
  onModel?: (event: ModelEvent) => void;
  /** The Claude Code CLI to run. Default: the SDK's bundled copy. */
  claudeExecutable?: string;
  /** Tools allowed without asking, in Claude Code rule syntax. */
  allowedTools?: string[];
  /** Tools the session doesn't have, whatever else allows them. */
  disallowedTools?: string[];
  /** The only built-in tools the session has (a reviewer's Read, Grep, Glob, Bash); unset: all of them. */
  tools?: string[];
  /** Plugin folders to load (Orchid's own plugin), on top of the ones the settings enable. */
  plugins?: string[];
  /**
   * Which settings files the session reads: user (~/.claude), project (.claude/settings.json and
   * CLAUDE.md) and local. All three, so the user's and the project's own skills, plugins and MCP
   * servers load in supervised sessions just as in a plain \`claude\`.
   */
  settingSources?: ("user" | "project" | "local")[];
  /**
   * Told before every Skill tool call, from an in-process PreToolUse hook (the SDK's \`hooks\`).
   * Claude Code allows the Skill tool itself and never asks canUseTool about it (checked against
   * SDK 0.3.336 and Claude Code 2.1.339), so this is how the supervisor learns which skill a
   * session, or one of its subagents (\`agentId\`), is running.
   */
  onSkill?: (skill: string, context: { agentId?: string }) => void;
  /**
   * Told after every Bash call, with its output (in-process PostToolUse and PostToolUseFailure
   * hooks). `failed`: the call failed (PostToolUseFailure, or a non-zero exit). What it returns is
   * added to the agent's context: the sandbox's note on a read it hid (#264).
   */
  afterBash?: (command: string, output: string, context: { agentId?: string; failed: boolean }) => string | undefined;
  /** Answers every permission request the session would otherwise prompt for. */
  canUseTool?: (tool: string, input: Record<string, unknown>, context: { agentId?: string }) => Promise<ToolPermission>;
}

/** `updatedInput`: run the tool with this input instead (a worker's command carries its identity). */
export type ToolPermission = { allow: true; updatedInput?: Record<string, unknown> } | { allow: false; message: string };

export interface SessionRunner {
  start(options: StartOptions): OrchestratorSession;
  /** Whether this backend can sandbox commands here. The SDK asks the machine; the fake says yes. */
  sandboxSupport?(): SandboxSupport;
}

/** An async queue: push values in, iterate them out. Used by both runners. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined as never, done: true });
      },
    };
  }
}
