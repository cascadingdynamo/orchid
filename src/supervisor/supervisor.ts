import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Project } from "../ledger/project.js";
import type { ReconcileResult } from "../ledger/reconcile.js";
import { TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { buildOrchestratorPrompt } from "../orchestrator/prompt.js";
import { API_KEY_VARS } from "./auth.js";
import { decidePermission } from "./permissions.js";
import type { ContextUsage, OrchestratorSession, SessionEvent, SessionRunner } from "./session.js";

export type ClearReason = "task_boundary" | "compaction" | "context" | "manual";
export type SupervisorState = "stopped" | "running" | "paused" | "clearing" | "halted";

export interface SupervisorListener {
  /** The orchestrator said something (for #orchestrator). */
  text?(text: string): void;
  /** Something needs attention (for #alerts). */
  alert?(text: string): void;
  /** The orchestrator was cleared and reloaded. */
  cleared?(info: { reason: ClearReason; from: string; to: string; checkpoint: "agent" | "auto" }): void;
  state?(state: SupervisorState): void;
  /** Reconcile found something worth reporting. */
  reconciled?(result: ReconcileResult): void;
}

export interface SupervisorOptions {
  project: Project;
  config: OrchidConfig;
  runner: SessionRunner;
  /** How long to wait for the orchestrator to finish a checkpoint turn. */
  checkpointTimeoutMs?: number;
  /** First restart delay after a crash; doubles with each crash in the window. */
  restartDelayMs?: number;
  /** Stop restarting after this many crashes within `crashWindowMs`. */
  maxCrashes?: number;
  crashWindowMs?: number;
  /** The `claude` CLI the session runs. */
  claudeExecutable?: string;
  /** Extra environment for the orchestrator session. */
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export function checkpointInstruction(cmd: string): string {
  return [
    "Orchid supervisor: checkpoint now. Your context is about to be cleared and a fresh orchestrator",
    "will continue from the ledger.",
    "",
    `Run \`${cmd} checkpoint --note "<where things stand>" --decision "<decision>" --next "<next step>"\`.`,
    "Repeat --decision and --next as needed, and add --question for anything you need from the human.",
    "Make sure every agent and task status in the ledger is current first. Do not start new work;",
    "stop as soon as the checkpoint is saved.",
  ].join("\n");
}

const FORCED: ReadonlySet<ClearReason> = new Set(["compaction", "manual"]);

/**
 * Owns the orchestrator's lifecycle: starts it with a prompt built from the ledger,
 * watches for the clear triggers, and runs checkpoint, clear, reload.
 */
export class Supervisor {
  private session?: OrchestratorSession;
  private sessionId?: string;
  private readonly intentionalClose = new WeakSet<OrchestratorSession>();
  private _state: SupervisorState = "stopped";
  private turnActive = false;
  private turnWaiters: ((ok: boolean) => void)[] = [];
  private pendingClear?: ClearReason;
  private outbox: string[] = [];
  private compactions = 0;
  private sessionStartEvent = 0;
  private lastText = "";
  private lastUsage?: ContextUsage;
  private checkpointFailures = 0;
  private turnsThisSession = 0;
  private warnedFreshOverThreshold = false;
  private crashTimes: number[] = [];
  private deciding = false;
  private readonly listeners: SupervisorListener[] = [];
  /** Permission denials already alerted, so a retrying agent does not flood #alerts. */
  private readonly deniedKeys = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
  }

  get state(): SupervisorState {
    return this._state;
  }

  on(listener: SupervisorListener): void {
    this.listeners.push(listener);
  }

  private emit<K extends keyof SupervisorListener>(key: K, ...args: Parameters<NonNullable<SupervisorListener[K]>>): void {
    for (const l of this.listeners) {
      try {
        (l[key] as ((...a: unknown[]) => void) | undefined)?.(...args);
      } catch (err) {
        console.error(`supervisor listener ${key} failed:`, err);
      }
    }
  }

  private setState(state: SupervisorState): void {
    if (this._state === state) return;
    this._state = state;
    this.emit("state", state);
  }

  private get ledger() {
    return this.options.project.ledger;
  }

  status() {
    return {
      state: this._state,
      sessionId: this.sessionId ?? null,
      compactions: this.compactions,
      context: this.lastUsage ?? null,
      queuedMessages: this.outbox.length,
      pendingClear: this.pendingClear ?? null,
      turnActive: this.turnActive,
    };
  }

  /** Start supervising. Recovers from a previous crash, then launches the orchestrator. */
  async start(): Promise<void> {
    const stale = this.ledger.openSessions();
    for (const s of stale) this.ledger.endSession(s.id, "crash");
    if (stale.length) {
      this.emit("alert", `Found ${stale.length} orchestrator session(s) that never ended cleanly; marked them crashed.`);
    }
    if (this.ledger.getSetting("paused") === "1") {
      this.setState("paused");
      this.emit("alert", "Orchid is paused from a previous run. Send /resume to start the orchestrator.");
      return;
    }
    this.launch("startup");
  }

  private launch(source: string): void {
    const { project, config, runner } = this.options;
    const result = project.reconcile();
    if (result.abandoned.length || result.stalled.length || result.orphans.length) this.emit("reconciled", result);

    const id = randomUUID();
    const prompt = buildOrchestratorPrompt(project, config);
    const binDir = writeOrchidShim(project.paths.dir, config.hookCommand);
    const session = runner.start({
      cwd: project.paths.root,
      sessionId: id,
      systemPromptAppend: prompt,
      firstMessage:
        source === "startup"
          ? "Orchid started you. Your current state is in the system prompt. Continue from the last checkpoint's next steps, or from the roadmap if there is none."
          : `Orchid reloaded you after a ${source}. Your state is in the system prompt; continue from the last checkpoint's next steps.`,
      env: {
        ...process.env,
        ...this.options.env,
        ORCHID_ROLE: "orchestrator",
        ORCHID_SUPERVISED: "1",
        ORCHID_SESSION_ID: id,
        ORCHID_ROOT: project.paths.root,
        // A bare `orchid` works in the session even when it is not installed on PATH.
        PATH: binDir ? `${binDir}${path.delimiter}${process.env.PATH ?? ""}` : process.env.PATH,
        // Run on the Claude Code subscription login, not API billing (see auth.ts).
        ...(config.allowApiBilling ? {} : Object.fromEntries(API_KEY_VARS.map((k) => [k, undefined]))),
      },
      claudeExecutable: this.options.claudeExecutable,
      permissionMode: config.permissionMode,
      model: config.model,
      allowedTools: config.allowedTools,
      canUseTool: async (tool, input, ctx) => {
        const d = decidePermission(tool, input, ctx, config);
        if (d.allow) return { allow: true };
        this.ledger.logEvent("permission.denied", { tool, input: summarizeInput(input), agent: ctx.agentId ?? "orchestrator" }, "supervisor");
        const key = `${ctx.agentId ? "worker" : "orchestrator"}:${tool}:${String(input.command ?? "").trim().split(/\s+/)[0] ?? ""}`;
        if (!this.deniedKeys.has(key)) {
          this.deniedKeys.add(key);
          this.emit("alert", `${d.reason}`);
        }
        return { allow: false, message: d.reason };
      },
    });
    this.session = session;
    this.sessionId = id;
    this.compactions = 0;
    this.checkpointFailures = 0;
    this.turnsThisSession = 0;
    this.warnedFreshOverThreshold = false;
    this.pendingClear = undefined;
    this.lastUsage = undefined;
    this.ledger.startSession(id, source);
    this.sessionStartEvent = this.ledger.lastEventId();
    this.turnActive = true;
    this.setState("running");
    void this.consume(session);
  }

  private async consume(session: OrchestratorSession): Promise<void> {
    for await (const event of session.events) {
      if (session !== this.session) continue;
      this.handle(session, event);
    }
  }

  private handle(session: OrchestratorSession, event: SessionEvent): void {
    switch (event.type) {
      case "init":
        break;
      case "text":
        this.lastText = event.text;
        this.emit("text", event.text);
        break;
      case "compacted":
        this.compactions++;
        if (this.sessionId) this.ledger.recordCompaction(this.sessionId, event.preTokens);
        // One compaction has happened; clear before a second one does.
        this.pendingClear ??= "compaction";
        break;
      case "turn_end": {
        this.turnActive = false;
        this.turnsThisSession++;
        if (!event.ok) this.emit("alert", `Orchestrator turn failed: ${event.error ?? "unknown error"}`);
        const waiters = this.turnWaiters.splice(0);
        for (const w of waiters) w(event.ok);
        void this.decide();
        break;
      }
      case "exit":
        this.turnActive = false;
        for (const w of this.turnWaiters.splice(0)) w(false);
        if (!this.intentionalClose.has(session)) void this.onCrash(event.error);
        break;
    }
  }

  private async onCrash(error?: string): Promise<void> {
    if (this.sessionId) this.ledger.endSession(this.sessionId, "crash");
    this.session = undefined;
    const now = this.now();
    const window = this.options.crashWindowMs ?? 10 * 60_000;
    this.crashTimes = [...this.crashTimes.filter((t) => now - t < window), now];
    const max = this.options.maxCrashes ?? 3;
    if (this.crashTimes.length >= max) {
      this.setState("halted");
      this.emit("alert", `Orchestrator crashed ${this.crashTimes.length} times in ${Math.round(window / 60_000)} minutes (${error ?? "no error"}). Stopped restarting; send /resume when it is safe.`);
      return;
    }
    const delay = (this.options.restartDelayMs ?? 5000) * 2 ** (this.crashTimes.length - 1);
    this.emit("alert", `Orchestrator crashed (${error ?? "no error"}). Restarting in ${Math.round(delay / 1000)}s.`);
    this.setState("clearing");
    await sleep(delay);
    if (this._state === "clearing") this.launch("crash");
  }

  /** After each turn: clear if a trigger fired, otherwise deliver the next queued message. */
  private async decide(): Promise<void> {
    if (this.deciding || this.turnActive || this._state !== "running" || !this.session) return;
    this.deciding = true;
    const session = this.session;
    try {
      const reason = await this.clearTrigger();
      // The session may have been stopped, paused or replaced while we waited.
      if (this.session !== session || this._state !== "running" || this.turnActive) return;
      if (reason) {
        await this.clear(reason);
        return;
      }
      const next = this.outbox.shift();
      if (next !== undefined) this.deliver(next);
    } finally {
      this.deciding = false;
    }
  }

  /** The highest-priority clear trigger that has fired, if any. */
  private async clearTrigger(): Promise<ClearReason | undefined> {
    if (this.pendingClear === "manual") return "manual";
    if (this.ledger.eventsSince(this.sessionStartEvent, "clear.requested").length) this.pendingClear ??= "compaction";

    this.lastUsage = (await this.session?.contextUsage()) ?? this.lastUsage;
    const fraction = this.lastUsage?.fraction ?? 0;
    const threshold = this.options.config.contextThreshold;

    if (this.isTaskBoundary() && fraction >= this.options.config.boundaryMinFraction) return "task_boundary";
    if (this.pendingClear) return this.pendingClear;
    if (fraction >= threshold) {
      // A session that starts above the threshold would be cleared forever. Say so once instead.
      if (this.turnsThisSession <= 1) {
        if (!this.warnedFreshOverThreshold) {
          this.warnedFreshOverThreshold = true;
          this.emit("alert", `A fresh orchestrator already uses ${Math.round(fraction * 100)}% of its context, above the ${Math.round(threshold * 100)}% clear threshold. Not clearing on context for this session; raise contextThreshold or trim the rules files.`);
        }
        return undefined;
      }
      if (this.warnedFreshOverThreshold) return undefined;
      return "context";
    }
    return undefined;
  }

  /**
   * A delegation round has finished: some agent reached a final status during this
   * session, and nothing is queued, running or blocked.
   */
  private isTaskBoundary(): boolean {
    const finished = this.ledger
      .eventsSince(this.sessionStartEvent, "agent.updated")
      .some((e) => {
        const to = (e.payload.to ?? {}) as { status?: string };
        return to.status !== undefined && (TERMINAL_AGENT_STATUSES as readonly string[]).includes(to.status);
      });
    if (!finished) return false;
    return !this.ledger.listAgents().some((a) => a.status === "queued" || a.status === "running" || a.status === "blocked");
  }

  private deliver(text: string): void {
    if (!this.session) return;
    this.turnActive = true;
    this.session.send(text);
  }

  private waitForTurn(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.turnWaiters = this.turnWaiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      this.turnWaiters.push(done);
    });
  }

  /**
   * Checkpoint, clear, reload. Returns true if the orchestrator was cleared.
   * The clear goes ahead only once the ledger holds a new checkpoint.
   */
  async clear(reason: ClearReason): Promise<boolean> {
    const session = this.session;
    if (!session || !this.sessionId) return false;
    this.setState("clearing");
    const before = this.ledger.latestCheckpoint({ source: "agent" })?.id ?? 0;
    const timeout = this.options.checkpointTimeoutMs ?? 10 * 60_000;

    let saved = false;
    for (let attempt = 1; attempt <= 2 && !saved; attempt++) {
      if (this.turnActive) await session.interrupt();
      this.turnActive = true;
      const instruction = checkpointInstruction(this.options.config.hookCommand);
      session.send(
        attempt === 1 ? instruction : `${instruction}\n\nThe ledger shows no new checkpoint yet. Run the command now.`,
      );
      await this.waitForTurn(timeout);
      saved = (this.ledger.latestCheckpoint({ source: "agent" })?.id ?? 0) > before;
      if (this.session !== session) return false; // crashed meanwhile
    }

    let checkpoint: "agent" | "auto" = "agent";
    if (!saved) {
      this.checkpointFailures++;
      const force = FORCED.has(reason) || this.checkpointFailures >= 2;
      if (!force) {
        this.emit("alert", `The orchestrator did not write a checkpoint, so it was not cleared (trigger: ${reason}). Will try again after its next turn.`);
        this.setState("running");
        return false;
      }
      checkpoint = "auto";
      this.ledger.addCheckpoint({
        source: "auto",
        session_id: this.sessionId,
        note: `Automatic checkpoint: the orchestrator did not write one before a ${reason} clear.${this.lastText ? ` Its last message was:\n\n${this.lastText.slice(-2000)}` : ""}`,
      });
      this.emit("alert", `The orchestrator did not write a checkpoint; cleared anyway (trigger: ${reason}) with an automatic one.`);
    }

    const from = this.sessionId;
    const usage = (await session.contextUsage()) ?? this.lastUsage;
    this.intentionalClose.add(session);
    session.close();
    this.ledger.endSession(from, "clear", usage?.totalTokens);
    this.launch("clear");
    this.emit("cleared", { reason, from, to: this.sessionId!, checkpoint });
    // Messages that arrived during the clear go to the fresh orchestrator after its first turn.
    return true;
  }

  /** A message from the human for the orchestrator. Delivered at the next turn boundary. */
  sendFromHuman(text: string): void {
    if (this._state === "running" && !this.turnActive && this.session) this.deliver(text);
    else this.outbox.push(text);
  }

  /** Ask for a clear at the next turn boundary (Discord /clear). */
  requestClear(): void {
    this.pendingClear = "manual";
    void this.decide();
  }

  async pause(): Promise<void> {
    this.ledger.setSetting("paused", "1");
    this.setState("paused");
    if (this.turnActive) await this.session?.interrupt();
  }

  async resume(): Promise<void> {
    this.ledger.setSetting("paused", undefined);
    if (this._state === "halted" || !this.session) {
      this.crashTimes = [];
      this.launch("startup");
      return;
    }
    this.setState("running");
    if (!this.turnActive) this.deliver(`Orchid: resumed. Check \`${this.options.config.hookCommand} status\`, then carry on.`);
  }

  async stop(): Promise<void> {
    const session = this.session;
    this.setState("stopped");
    if (session && this.sessionId) {
      this.intentionalClose.add(session);
      session.close();
      const usage = (await session.contextUsage().catch(() => undefined)) ?? this.lastUsage;
      this.ledger.endSession(this.sessionId, "stop", usage?.totalTokens);
    }
    this.session = undefined;
  }
}

/**
 * Write `.orchid/bin/orchid`, a shell script that runs the configured command,
 * and return its folder. Skipped on Windows and when the command is plain `orchid`.
 */
export function writeOrchidShim(orchidDir: string, command: string): string | undefined {
  if (process.platform === "win32" || command === "orchid") return undefined;
  const dir = path.join(orchidDir, "bin");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "orchid");
  writeFileSync(file, `#!/bin/sh\nexec ${command} "$@"\n`);
  chmodSync(file, 0o755);
  return dir;
}

function summarizeInput(input: Record<string, unknown>): string {
  const text = typeof input.command === "string" ? input.command : JSON.stringify(input);
  return text.slice(0, 300);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
