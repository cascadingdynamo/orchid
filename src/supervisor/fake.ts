import type { SandboxSettings, SandboxSupport } from "../authority/sandbox.js";
import {
  AsyncQueue,
  type ContextUsage,
  type OrchestratorSession,
  type SessionEvent,
  type SessionRunner,
  type StartOptions,
} from "./session.js";

/**
 * What the fake orchestrator does with each message it receives. It can emit
 * events (text, compaction) and act on the world (write to the ledger, as a real
 * orchestrator would by running `orchid` commands). The fake ends the turn after
 * the script returns, unless the script ends it itself.
 */
export type FakeScript = (message: string, session: FakeSession) => void | Promise<void>;

export class FakeSession implements OrchestratorSession {
  readonly queue = new AsyncQueue<SessionEvent>();
  readonly received: string[] = [];
  usage: ContextUsage = { fraction: 0.1, totalTokens: 20_000, maxTokens: 200_000 };
  closed = false;
  interrupted = 0;
  /** The running total each turn_end reports as costUsd, as the SDK's total_cost_usd does; unset reports none. */
  cost?: number;
  /** What reloadPlugins does: apply, hold for the prompt cache, or refuse as busy. */
  reloadResult: "ok" | "held" | "busy" = "ok";
  readonly reloads: { refuseIfBusy?: boolean; holdOnCacheImpact?: boolean }[] = [];
  /** The model a session started without one runs on. */
  static readonly defaultModel = "claude-default-1";
  /** The Claude Code version the init event reports. */
  static claudeVersion: string | undefined;
  /** What the init event says the session loaded (#266). */
  static loaded: Extract<SessionEvent, { type: "init" }>["loaded"];
  private inbox: string[] = [];
  private busy = false;
  private turnEnded = false;

  constructor(
    readonly options: StartOptions,
    private readonly script: FakeScript,
  ) {
    this.sandbox = options.sandbox;
    this.queue.push({ type: "init", sessionId: options.sessionId, ...(FakeSession.claudeVersion ? { claudeVersion: FakeSession.claudeVersion } : {}), ...(FakeSession.loaded ? { loaded: FakeSession.loaded } : {}) });
    // As Claude Code does at init: the model it runs on, the one asked for or its default.
    options.onModel?.({ type: "running", model: options.model ?? FakeSession.defaultModel });
    this.inbox.push(options.firstMessage);
    queueMicrotask(() => void this.pump());
  }

  get events(): AsyncIterable<SessionEvent> {
    return this.queue;
  }

  async reloadPlugins(options: { refuseIfBusy?: boolean; holdOnCacheImpact?: boolean }): Promise<{ held: boolean }> {
    this.reloads.push(options);
    if (this.reloadResult === "busy") throw Object.assign(new Error("session busy"), { errorCode: "reload_plugins_busy" });
    return { held: this.reloadResult === "held" };
  }

  /** The sandbox the session runs in now: its start's, or the last update's. */
  sandbox?: SandboxSettings;
  async updateSandbox(settings: SandboxSettings): Promise<void> {
    this.sandbox = settings;
  }

  emit(event: SessionEvent): void {
    this.queue.push(event);
  }

  setUsage(fraction: number): void {
    this.usage = { fraction, totalTokens: Math.round(fraction * 200_000), maxTokens: 200_000 };
  }

  /** The model declined a request: with `to`, Claude Code went on with it there, as its refusal fallback does. */
  decline(from: string, to?: string, category: string | null = "cyber"): void {
    this.options.onModel?.({ type: "declined", from, ...(to ? { to } : {}), category });
  }

  /** End the current turn now (for scripts that want to fail it or end it early). */
  endTurn(ok = true, error?: string): void {
    this.turnEnded = true;
    this.emit({ type: "turn_end", ok, error, ...this.costField() });
  }

  /** Claude Code running the Skill tool: its PreToolUse hook fires, canUseTool is not asked (#263). */
  useSkill(name: string, agentId?: string): void {
    this.options.onSkill?.(name, agentId ? { agentId } : {});
  }

  /** A Bash call finished with this output (`failed`: it failed): what Orchid's PostToolUse hook adds to the agent's context. */
  bashResult(command: string, output: string, agentId?: string, failed = true): string | undefined {
    return this.options.afterBash?.(command, output, agentId ? { agentId, failed } : { failed });
  }

  /** Simulate the process dying. */
  crash(error = "process exited with code 1"): void {
    this.closed = true;
    this.emit({ type: "exit", error });
    this.queue.end();
  }

  private costField(): { costUsd?: number } {
    return this.cost === undefined ? {} : { costUsd: this.cost };
  }

  send(text: string): void {
    if (this.closed) throw new Error("Session is closed");
    this.inbox.push(text);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.inbox.length && !this.closed) {
        const message = this.inbox.shift()!;
        this.received.push(message);
        this.turnEnded = false;
        await this.script(message, this);
        if (!this.turnEnded && !this.closed) this.emit({ type: "turn_end", ok: true, ...this.costField() });
      }
    } finally {
      this.busy = false;
    }
  }

  async contextUsage(): Promise<ContextUsage | undefined> {
    return this.usage;
  }

  async interrupt(): Promise<void> {
    this.interrupted++;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit({ type: "exit" });
    this.queue.end();
  }
}

export class FakeSessionRunner implements SessionRunner {
  readonly sessions: FakeSession[] = [];

  constructor(public script: FakeScript = () => {}) {}

  /** Tests run anywhere; a test that needs the sandbox missing sets this. */
  support: SandboxSupport = { supported: true, missing: [] };

  sandboxSupport(): SandboxSupport {
    return this.support;
  }

  start(options: StartOptions): FakeSession {
    const session = new FakeSession(options, (m, s) => this.script(m, s));
    this.sessions.push(session);
    return session;
  }

  get current(): FakeSession | undefined {
    return this.sessions.at(-1);
  }
}
