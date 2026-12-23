import { claudeConfigDir } from "../setup/user-paths.js";
import { redactSecrets } from "../ledger/redact.js";
import { issueHandoff } from "../github/running.js";
import { own, questionTaskId, reminderPings, type QuestionPart } from "../ledger/questions.js";
import { checking } from "../streams/blind-review.js";
import { treeFiles } from "../git/gate-read.js";
import { everyTick, isClosedDbError, type Tick } from "../db/ticks.js";
import { sessionModel } from "../models/session.js";
import { orchestratorPlace } from "../git/admin.js";
import { readdirSync } from "node:fs";
import { noteOwnerWrite } from "../authority/applied.js";
import { credentialPaths, hiddenRead } from "../authority/sandbox.js";
import { consumeAnswer } from "../ledger/answers.js";
import { learnRatio } from "../streams/ratio.js";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { effectiveUsage, LIMIT_RETRY_MS, readingBudget, type SavedReading, type UsageReading } from "../streams/usage.js";
import { accountFor, type Account } from "../streams/account.js";
import { apiLine, BILLING_KEY, foldPendingSpend, monthOf, nextMonthStart, pendingSpendFile, pendingSpent, recordSpend } from "../streams/spend.js";
import { spentKey, type Agent, type Ledger } from "../ledger/ledger.js";
import { loadConfig, type ApiBudget } from "../config.js";
import type { Project } from "../ledger/project.js";
import { PidSessionProbe, type ReconcileResult } from "../ledger/reconcile.js";
import { AGENT_STATUS_HOLDS_SESSION, TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { buildOrchestratorPrompt } from "../orchestrator/prompt.js";
import { PreferenceProblem, preferenceSaved, recordPreference } from "../direction/preferences.js";
import { questionRefs, reviewersWaitFor, taskWaitsFor, withdrawUnusable, workerStatuses } from "../streams/worker-status.js";
import { DELIVERED_KEY, DRAFT_NOTICE_KEY, ownerDecisions, tellingActs } from "./owner-decisions.js";
import type { LoginKind } from "./auth.js";
import { SandboxStillWider, SessionLife, sessionStartOptions, type SessionHooks, type SessionIdentity } from "./session-start.js";
import { giveTaskBack, refuseWorker, supervisedSpawnProblem, WORKER_STARTING, WorkerPool, type WorkerEnd, type WorkerSessionInfo, type WorkerStart } from "./workers.js";
import { SOCKET_VAR, type AgentServer, type BoundIdentity, type SocketPath } from "../daemon/rpc.js";
import { endedByEnvironment, healAfterFailure, noteStream } from "../streams/heal.js";
import { landsLocally } from "../streams/merge.js";
import { clearUnread } from "../streams/task-review.js";
import { decidePermission, sandboxIsControl, summarizeInput } from "./permissions.js";
import { askProblem, changedMessage, contentOf, forgetSession, historyOf, leftOver, namedFiles, onlyDeletes, ORCHID_SUPERVISOR_ASKER, OWNER, placeOf, type PlaceState, recordSession, unnamedLoss, type ApprovalAsk, tagWorkerCommand, untagWorkerCommand, type Actor, type BoundCaller, type WorkState } from "../authority/index.js";
import { claudeVersionProblem, readClaudeVersion } from "../update/versions.js";
import { treeChanges } from "../backup/index.js";
import { agentPlaceOf } from "../git/daemon-git.js";
import { orchidRoot } from "../update/update.js";
import { pluginFingerprint } from "../plugin/plugin.js";
import { existsSync } from "node:fs";
import { actorRuns, HOURS, idleLiftText, idleState, idleStatus, isPaused, ROADMAP_DONE, roadmapDoneBrief, PAUSED_KEY, PAUSED_WORK_KEY, setPaused, takePausedWork, trace, workerStartHeld, type PausedWork } from "../actors/index.js";
import type { ContextUsage, OrchestratorSession, SessionEvent, SessionRunner, StartOptions, ToolPermission, UsageLimitInfo } from "./session.js";
import { loadProblems, readLoaded, saveLoaded, skillNameOf, skillRunsCode, type SessionLoaded } from "../skills/skills.js";
import { CHECK_AGAIN, clearEnvHold, ENV_CAUSES, envCauseText, envResolvedText, envHolds, envFixParts, envTag, isCheckAgain, probePassed, probeUnresolved, setHoldQuestion, deferHeal, takeDeferredHeal, sinceText, startEnvCheck, type EnvHold } from "../streams/env-hold.js";
import { approve, backupTick, before, isSandboxFailure, planSandbox, prepareSandbox, sandboxStartFailure, WRITING_TOOLS } from "./sandboxing.js";
import { askForHost, refusedHosts } from "../authority/network.js";
import { workerTmpDir } from "../authority/worker-tmp.js";
import { MODE_SETTING } from "../authority/sandbox.js";
import type { SandboxPlan } from "../authority/index.js";
import { oneLine } from "../ledger/answer-how.js";

export type ClearReason = "task_boundary" | "compaction" | "context" | "manual" | "update";
export type SupervisorState = "stopped" | "running" | "paused" | "clearing" | "halted" | "limited";

/**
 * Which agent a session's call is: a worker's own session is always that worker; in the
 * orchestrator's, a subagent by the SDK's agentId, else the orchestrator. Skills, refusals and hidden
 * reads are all keyed on it, so a skill one call starts is the skill the next call runs under.
 */
export function agentOf(identity: SessionIdentity, ctx: { agentId?: string }): string {
  return identity.role === "worker" ? identity.agent : (ctx.agentId ?? identity.role);
}

/** How an alert is shown beyond its text. */
export interface AlertOptions {
  /** Chat had it in an earlier run; the terminal still prints it. */
  told?: boolean;
  /** Call once chat has the post, so a later run counts it as told. */
  delivered?: () => void;
  /**
   * A routine line's one-line terminal version; the full text goes to the daemon's log (#495).
   * Chat shows the full text as before.
   */
  brief?: string;
  /** The owner has to act: the terminal marks it as Orchid needing them (#495). Set from the alert's kind (ALERT_KINDS), never by a call site. */
  needsYou?: boolean;
  /** What the alert is about (ALERT_KINDS). */
  kind?: AlertKind;
}

/**
 * Every kind of alert the supervisor raises, and whether the owner has to act on it (#495, #503).
 * The kind alone decides the terminal's NEEDS_YOU mark: no call site sets it, and every alert goes
 * through Supervisor.alert with a kind, so a new alert cannot reach the owner unclassified
 * (test/supervisor/alert-kinds.test.ts).
 */
export const ALERT_KINDS = {
  // The owner has to act: nothing, or no API work, runs until they do, or something needs their check.
  halt: "needs-you",
  paused: "needs-you",
  budgetStop: "needs-you",
  limitOverButPaused: "needs-you",
  orchestratorSandboxFailed: "needs-you",
  mainCheckoutChanged: "needs-you",
  // Information: Orchid carries on by itself.
  crashedSessions: "information",
  workersGivenBack: "information",
  waitingForReset: "information",
  usageLimitReached: "information",
  usageWarning: "information",
  pauseLifted: "information",
  resumed: "information",
  backupFailed: "information",
  permissionDenied: "information",
  credentialHidden: "information",
  turnFailed: "information",
  turnsKeepFailing: "needs-you",
  orchestratorCrashed: "information",
  contextWindow: "information",
  checkpointMissing: "information",
  preferences: "information",
  claudeCodeUpdated: "information",
  holdResolved: "information",
  workerRetry: "information",
  sandboxUpdateFailed: "information",
  accountUnavailable: "information",
  accountSpendPending: "information",
  eventFailed: "information",
  timerFailed: "information",
} as const satisfies Record<string, "needs-you" | "information">;
export type AlertKind = keyof typeof ALERT_KINDS;

export interface SupervisorListener {
  /** The orchestrator said something. Every step's text: for logs, not for Discord. */
  text?(text: string): void;
  /** The orchestrator's answer to the owner: the last text of a turn that a message from the owner started (for #orchestrator). */
  reply?(text: string): void;
  /**
   * Something needs attention (for #alerts). `told`: chat had it in an earlier run; the terminal still prints it.
   * `delivered`: call once chat has the post, so a later run counts it as told.
   */
  alert?(text: string, o?: AlertOptions): void;
  /** The orchestrator was cleared and reloaded. */
  cleared?(info: { reason: ClearReason; from: string; to: string; checkpoint: "agent" | "auto" }): void;
  state?(state: SupervisorState): void;
  /** Reconcile found something worth reporting. */
  reconciled?(result: ReconcileResult): void;
}

/** What became of a message sent to the orchestrator, so Discord can acknowledge it. */
export interface HumanTicket {
  /** It waits behind a turn under way, a pause, a clear or the usage limit. */
  queued: boolean;
  /** The orchestrator started the turn that reads it. */
  started: Promise<void>;
  /** That turn ended; `reply` is its last text for an owner message. `stopped`: Orchid stopped before the turn finished. */
  done: Promise<TurnResult>;
  /** Replace the text while it still waits (the owner edited it). False once the orchestrator has it. */
  edit(text: string, ownerWords?: string | null): boolean;
}

export interface TurnResult {
  ok: boolean;
  reply?: string;
  stopped?: boolean;
}

interface Pending {
  text: string;
  owner: boolean;
  started(): void;
  done(r: TurnResult): void;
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
  /** The daemon's trusted environment for private paths. It never becomes session environment. */
  ownEnv?: NodeJS.ProcessEnv;
  /** While limited, how often to check whether it is time to resume. */
  limitCheckMs?: number;
  /** Added to the reset time before resuming, so the window has really reset. */
  limitMarginMs?: number;
  /** How often to look for questions the idle orchestrator is waiting on. */
  idleCheckMs?: number;
  now?: () => number;
  /** Orchid's Claude Code plugin folder, loaded into every session. Default: plugin/ in the Orchid checkout. */
  pluginDir?: string | false;
  /** How long an agent's command waits for the owner's yes, and how often it looks (src/authority/approval.ts). */
  approvalWaitMs?: number;
  approvalPollMs?: number;
  /** `claude --version`, for the claudeCode minimum or pin. Default: runs the CLI. */
  claudeVersion?: () => string | undefined;
  /** No Discord: the owner reads the terminal, and resumes a halt by restarting orchid supervise. */
  terminal?: boolean;
  /** How the sessions bill (billingKind in auth.ts). Only "api" checks the API budget (#142). Default subscription. */
  billing?: LoginKind;
  /** The daemon's watch over owner decisions, run before any is passed on: a forged one is put back first (src/authority/watch.ts). */
  checkOwner?: () => void;
  /** Serve a socket bound to one worker session (the daemon's agentCliHandler, #106). Without it workers have no socket. */
  serveWorker?: (socket: SocketPath, bound: BoundIdentity) => Promise<AgentServer>;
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

/**
 * Bash calls within this long after a Skill call count as the skill's. The orchestrator's skill also
 * ends with its turn; a worker's lasts the window, since a worker can outlive the turn that started it.
 */
const SKILL_WINDOW_MS = 10 * 60_000;
/** No task-boundary clear below this many tokens, in a window where that is still under the clear threshold (#637). */
export const BOUNDARY_FLOOR_TOKENS = 150_000;

/**
 * The task-boundary clear as a fraction of the window: `fraction`, raised to BOUNDARY_FLOOR_TOKENS
 * when the floor sits below the clear threshold. A large window (400k, 1M) is not cleared at a few
 * percent; a small one (200k), where the floor would pass the threshold, keeps `fraction` as set.
 */
export function boundaryFraction(fraction: number, threshold: number, maxTokens?: number): number {
  if (!maxTokens) return fraction;
  const floor = BOUNDARY_FLOOR_TOKENS / maxTokens;
  return floor < threshold ? Math.max(fraction, floor) : fraction;
}

const FORCED: ReadonlySet<ClearReason> = new Set(["compaction", "manual", "update"]);

/** When Claude Code gives no reset time, wait 15, then 30, then 60 minutes between tries. */
/** Waits before what Orchid sent is sent again after its turn failed; then the owner is told. */
const RESEND_MS = [30_000, 2 * 60_000, 8 * 60_000];
/** The owner was told turns keep failing (the delivered mark then). */
const UNHEARD_TOLD_KEY = "owner.unheardTold";
const LIMIT_BACKOFF_MS = [LIMIT_RETRY_MS, 2 * LIMIT_RETRY_MS, 4 * LIMIT_RETRY_MS];
export const RESUME_NOW = "Resume now (uses extra usage if your plan has it)";
export const WAIT_FOR_RESET = "Wait for the reset";

/** Ledger kv keys for the usage-limit pause. The pause survives a restart of Orchid. */
const LIMIT_KEY = "usage.limit";
/** Why a worker row an earlier daemon left running was ended (#274). */
export const LOST_REASON = "the daemon that ran it stopped";
/** The last halt chat was told, so a restart does not post it again. Replaces sandbox.alerted (#111). */
const HALT_KEY = "halt.alerted";
/** The MCP and plugin problems last recorded, so the next session with the same ones records nothing (#266). */
const LOAD_PROBLEMS_KEY = "session.loaded.told";
/** The API budget stop chat was told, so a restart does not post it again (#142). */
const BUDGET_KEY = "budget.alerted";
/** A credential folder whose hidden read #alerts was told, one key each, so a restart does not post it again. */
const HIDDEN_CREDENTIAL_KEY = "sandbox.hidden_read.alerted:";


/** Over the API budget (#142): whose budget, the month's spend and the budget, in USD. */
interface BudgetOver {
  scope: "project" | "account";
  spent: number;
  budget: number;
  period: string;
  /** Why spend cannot be counted (an unreadable ledger value, an account database that fails): Orchid stops rather than spend without a count. */
  cause?: string;
}

interface LimitState {
  /** When to resume, ms since the epoch. */
  resumeAt: number;
  window?: string;
  resetsAt?: number;
  /** How many tries in a row had no reset time (for the backoff). */
  attempts: number;
  pausedTasks: string[];
  pausedAgents: string[];
  questionId?: number;
  /** usage (the subscription's limit, the default) or budget (the API budget, #142). */
  kind?: "usage" | "budget";
  /** For a budget stop: what was over, as BudgetOver. */
  scope?: BudgetOver["scope"];
  spent?: number;
  budget?: number;
  period?: string;
  cause?: string;
}

/** A time for Discord: each reader sees it in their own time zone. Also the UTC time for logs and push. */
/** Discord renders `<t:…>` as local time; a terminal shows the plain UTC time that follows it. */
export function plainTimestamps(text: string): string {
  return text.replace(/<t:\d+:[a-zA-Z]> \(<t:\d+:R>, ([^)]*)\)/g, "$1").replace(/<t:(\d+):[a-zA-Z]>/g, (_, sec: string) => new Date(Number(sec) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC");
}

export function formatResetTime(ms: number): string {
  const sec = Math.round(ms / 1000);
  return `<t:${sec}:f> (<t:${sec}:R>, ${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC)`;
}

/**
 * Owns the orchestrator's lifecycle: starts it with a prompt built from the ledger,
 * watches for the clear triggers, and runs checkpoint, clear, reload.
 */
/** Put before the owner's messages, so the orchestrator knows its last words go back to Discord. */
export const OWNER_PREFIX =
  "[From the owner, on Discord. Your final message this turn is posted back to them; nothing else you write is. " +
  "Answer in at most three short sentences, name tasks by their title (not only the id), and leave out commit hashes and step-by-step narration. " +
  "When you ask the owner something, say its question number (#14); Orchid links it. To correct your previous Discord message instead, start your final message with [edit-last].]";

export class Supervisor {
  private session?: OrchestratorSession;
  private sessionId?: string;
  private readonly intentionalClose = new WeakSet<OrchestratorSession>();
  private _state: SupervisorState = "stopped";
  private turnActive = false;
  private turnWaiters: ((ok: boolean) => void)[] = [];
  private pendingClear?: ClearReason;
  private outbox: Pending[] = [];
  /** The message the current turn answers, if a human's started it. */
  private current?: Pending;
  /** The current turn answers the owner, so its last text goes back to them. */
  private replying = false;
  private replyText = "";
  /** Owner decisions this turn reads, up to this event: delivered once it ends (src/supervisor/owner-decisions.ts). */
  private decisionsRead?: { last: number; draft: boolean };
  /** What Orchid itself sent for this turn, beyond those decisions and a resend (`resent`): never the owner's message. */
  private sent?: string;
  /** How many of `unsent` this turn carries. */
  private resent = 0;
  /** What Orchid sent in turns that failed, to send again. */
  private unsent: string[] = [];
  /** The session's first words, and the last notice of Idle: what replaces them drops them from `unsent`. */
  private begun?: string;
  private idleNotice?: string;
  /** A turn Orchid started failed, with the owner's decisions up to `last`: sent again at `at`, or (Infinity) only once the owner writes or a session starts. */
  private unheard?: { last: number; tries: number; at: number };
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
  /** The latest usage-limit report from Claude Code in this session. */
  private lastLimit?: UsageLimitInfo;
  private describedWindow = false;
  private idleTimer?: Tick;
  private readonly reminded = new Set<number>();
  private warnedLimitWindow?: string;
  private limit?: LimitState;
  private limitTimer?: Tick;
  private pluginPrint?: string;
  private pluginHeldNoted = false;
  private reloadingPlugin = false;
  /** Idle as the orchestrator last heard it, so a change is told once. */
  /** The Idle variant the orchestrator was last told of (null: not idle); undefined before the start. */
  private idleTold?: string | null;
  /** The ledger's pause as last followed; undefined until start. */
  private pauseSeen?: boolean;
  /** The orchestrator's current session, as it lasts: its sandbox plan, what it loaded, its skills. */
  private life?: SessionLife;
  private backupTimer?: Tick;
  private readonly alerted = new Set<string>();
  /** The halt already told in this run (a fresh start prints it again, #111). */
  private haltTold?: string;
  /** Why the supervisor is halted and how to fix it, for an owner's resume that cannot run. */
  private haltText?: string;
  /** Inside resume(): a halt is the answer to the owner, not an alert. */
  private answering = false;
  /** The API budget as last read: from the config at start, again from disk at a manual resume (#142). */
  private apiBudget: ApiBudget;
  /** The last running total each session's process reported (src/streams/spend.ts). */
  private readonly spendSeen = new Map<string, number>();

  /** How the owner resumes a halt, on the surface they use. */
  private get resumeHow(): string {
    return this.options.terminal ? "restart orchid supervise" : "send /orchid resume";
  }

  /** Why it is halted, while it is. */
  get haltReason(): string | undefined {
    return this._state === "halted" ? this.haltText : undefined;
  }

  /**
   * Stop with a reason. Told once per run; a fresh start prints it again, and chat gets it only when
   * it differs from the last halt chat had (HALT_KEY), so restarts do not re-post it. Inside the
   * owner's resume the reply carries it instead.
   */
  private halt(text: string): void {
    this.session = undefined;
    this.haltText = text;
    this.setState("halted");
    const repeat = this.haltTold === text;
    this.haltTold = text;
    const told = !this.options.terminal && this.ledger.getSetting(HALT_KEY) === text;
    // Stored only once chat has it, so a failed send posts again on the next start; a confirmation
    // that comes after a normal start cleared the halt stores nothing.
    const delivered = () => {
      if (this.haltTold === text) this.ledger.setSetting(HALT_KEY, text);
    };
    if (!repeat && !this.answering) this.alert("halt", text, { told, delivered });
  }

  /** Run as the answer to the owner's resume: a halt goes in the reply, not #alerts. */
  private answer(run: () => void): void {
    this.answering = true;
    try {
      run();
    } finally {
      this.answering = false;
    }
  }

  private orchestratorCwd(plan = this.life?.plan): string {
    const root = this.options.project.paths.root;
    return plan?.mode === "sandboxed" && existsSync(orchestratorPlace(root)) ? orchestratorPlace(root) : root;
  }

  /**
   * The one way an alert leaves the supervisor: its kind decides whether the owner is marked as needed (ALERT_KINDS).
   * Alerts quote agents' commands, so Discord, the terminal and supervise.log get them without secrets (#508).
   */
  private alert(kind: AlertKind, text: string, o: Omit<AlertOptions, "needsYou" | "kind"> = {}): void {
    this.emit("alert", redactSecrets(text), { ...o, ...(o.brief ? { brief: redactSecrets(o.brief) } : {}), kind, ...(ALERT_KINDS[kind] === "needs-you" ? { needsYou: true } : {}) });
  }

  private alertOnce(key: string, kind: AlertKind, text: string): void {
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    this.alert(kind, text);
  }

  /** The main checkout's top-level entries when the session started (the backstop below). */
  private rootEntries?: Set<string>;

  /**
   * Before each command of any session: its plan again (SessionLife.refresh); and a backstop alert for
   * anything new at the top of the main checkout, which the sandbox keeps read-only for agents.
   */
  /** Returns why a command may not run now: the session's sandbox may still allow what was taken away. */
  private async refreshSandbox(life: SessionLife): Promise<string | undefined> {
    if (life.plan.mode !== "sandboxed") return undefined;
    const root = this.options.project.paths.root;
    const now = new Set(readdirSync(root));
    let added = [...now].filter((e) => this.rootEntries && !this.rootEntries.has(e));
    this.rootEntries = now;
    // What main's own commit holds came with a merge; only Orchid and the owner move main (#609).
    if (added.length) {
      added = added.filter((e) => {
        const tracked = treeFiles(root, "HEAD", e);
        return !tracked.ok || !tracked.out.length;
      });
    }
    if (added.length) {
      this.ledger.logEvent("sandbox.new_top_level", { paths: added }, "supervisor");
      this.alert("mainCheckoutChanged", `Something made ${added.join(", ")} at the top of the main checkout while agents ran. Agents cannot write there; check it with git status in ${root}.`);
    }
    try {
      await life.refresh();
    } catch (err) {
      this.alertOnce("sandbox-update", "sandboxUpdateFailed", `Orchid could not update the running session's sandbox: ${(err as Error).message}`);
      if (err instanceof SandboxStillWider) return "Orchid could not update this session's sandbox just now, so the command did not run. Run it again.";
    }
    return undefined;
  }

  /** The account database shared by the machine's projects, if Orchid runs with one: every account.db call goes through it (#216). */
  private account: Account | undefined;
  /** Why the account database is out of use, when it is configured but failed to open. */
  private accountProblem?: string;
  /** When the account database was last tried, for the retry's backoff. */
  private accountTriedAt = 0;
  /** How often API work retries an account database that failed to open. */
  private static readonly ACCOUNT_RETRY_MS = 30_000;

  /** The workers running in sessions of their own (#106). */
  readonly workers: WorkerPool;

  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.apiBudget = options.config.apiBudget ?? { monthlyUsd: 0 };
    this.openAccount();
    // The orchestrator's socket is its own; a worker's session gets one of its own from the pool.
    const { [SOCKET_VAR]: _socket, ...env } = options.env ?? {};
    this.workers = new WorkerPool({
      project: options.project,
      config: options.config,
      runner: options.runner,
      pluginDir: () => this.pluginDir(),
      claudeExecutable: options.claudeExecutable,
      env,
      ownEnv: this.ownEnv(),
      preferenceNotice: this.preferenceNotice,
      checkOwner: options.checkOwner,
      serve: options.serveWorker,
      hooks: (life) => this.sessionHooks(life),
      up: (life, event) => this.sessionUp(life, event),
      startProblem: () => this.claudeProblem(),
      turnEnded: (session, event) => this.workerTurnEnded(session, event),
      rateLimit: (limit) => {
        this.noteUsage(limit);
        if (limit.status === "rejected") void this.enterLimit(limit);
      },
      limited: () => void this.enterLimit(this.lastLimit ?? { status: "rejected" }),
      look: (place) => this.lookAt(place),
      closed: (life, place) => this.workerLeft(life, place),
      ended: (end) => this.workerEnded(end),
    });
  }

  /**
   * Start a registered worker in a session of its own (`orchid agent start`, #106). Refused while
   * Orchid is paused, stopped for a limit or halted: nothing new runs then.
   */
  /**
   * Who a call on the shared agent.sock is: the orchestrator session this supervisor runs now, as it
   * recorded it (#318, #309). Workers have sockets of their own, so nothing else calls there; with no
   * session running, undefined, and the call is a nameless worker's.
   */
  /** End an orchestrator session in the ledger and forget its record, so its key names no one any more. */
  private endRecordedSession(id: string, reason: Parameters<Ledger["endSession"]>[1], usage?: ContextUsage, trigger?: ClearReason): void {
    this.ledger.endSession(id, reason, usage?.totalTokens, { windowTokens: usage?.maxTokens, trigger });
    forgetSession(this.ledger, id);
  }

  orchestratorCaller(): BoundCaller | undefined {
    return this.session && this.sessionId ? { role: "orchestrator", session: this.sessionId } : undefined;
  }

  async startWorker(req: WorkerStart): Promise<WorkerSessionInfo> {
    if (this._state !== "running" && this._state !== "clearing") throw refuseWorker(this.options.project.ledger, req, `Orchid is ${this._state}, so no worker starts now.`);
    return this.workers.start(req);
  }

  /** The files that differ between two snapshots. */
  private readonly treesDiffer = (then: string, now: string) => treeChanges(this.options.project.paths.root, then, now);

  /** What a worker's place holds, by a snapshot of it. */
  private lookAt(place: string): PlaceState | undefined {
    return placeOf(before(this.options.project.paths.root, place, this.options.config, this.ledger, (text) => this.alert("backupFailed", text), true).state, place) ?? undefined;
  }

  /**
   * Keep how a closed session left its place, when the next worker may still use a yes it asked for
   * (#708). One snapshot, and only then; where that fails, what its last command found: work done
   * since then is asked about, never missed.
   */
  private workerLeft(life: SessionLife, place: string): void {
    const agent = agentOf(life.identity, {});
    const questions = leftOver(this.ledger, agent, life.found, this.treesDiffer);
    if (!questions.length) return;
    const files = this.lookAt(place) ?? life.seen;
    if (files) this.ledger.logEvent("approval.left", { agent, questions, files }, "supervisor");
  }

  /**
   * A worker's session ended by itself. Its result goes to the orchestrator; a failure reaches it
   * through healStreams, except one for a cause in the machine, which gets no fresh agent and is told here (#498).
   */
  private workerEnded(end: WorkerEnd): void {
    if (!end.ok && end.cause) {
      const hold = envHolds(this.ledger).find((h) => h.cause === end.cause);
      const held = hold?.tasks.length ? ` Orchid holds ${hold.tasks.join(", ")} until it is fixed and refuses every worker start meanwhile; the owner is asked once. Work on what needs no worker.` : "";
      this.sendFromHuman(`Orchid: worker ${end.agent.id} stopped: ${end.error ?? "its sandbox did not start"}${held}`);
      if (hold) this.envNotice(hold);
      this.options.project.snapshot();
      return;
    }
    // A probe that ended without running a command shows nothing either way: its task is held again (#500).
    if (envHolds(this.ledger).some((h) => h.checking?.agent === end.agent.id)) this.envUnresolved(end.agent.id, `${end.agent.id} ${end.ok ? "ended" : "failed"} before any command ran in its sandbox`);
    if (!end.ok) return;
    const what = [end.type, end.agent.task_id ? `task ${end.agent.task_id}` : undefined].filter(Boolean).join(", ");
    const text = end.text?.trim() ? `Its last message:\n\n${end.text.trim().slice(-4000)}` : "It left no message.";
    // Its task is not done (#615): it waits for the owner, or for another worker.
    const task = end.agent.task_id ? this.ledger.getTask(end.agent.task_id) : undefined;
    const waits = task ? taskWaitsFor(this.ledger, task).map((q) => q.id) : [];
    const next = `\`${this.options.config.hookCommand} next\``;
    const ended = task?.status === "blocked" ? `ended: ${task.id} is blocked, and waits. Once what stopped it is gone, \`${this.options.config.hookCommand} task update ${task.id} --status ready\` has it offered again. If only the owner can clear it, ask them with \`--about task:${task.id}\` on the question: their answer offers ${task.id} again.` : task?.status !== "paused" ? "finished." : `ended before ${task.id} was done. ${waits.length ? `It waits for the owner's answer to ${questionRefs(waits)}; Orchid tells you once it is there, and ${next} offers ${task.id} again then.` : `${next} offers ${task.id} again.`}`;
    this.sendFromHuman(`Orchid: worker ${end.agent.id} (${what}) ${ended} ${text}`);
  }

  /**
   * Orchid's files resolve in the daemon's environment, with the session extras on top.
   * The sandbox and the permission checks hide what it names (#221).
   */
  private ownEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...this.options.ownEnv, ...this.options.env };
  }

  /**
   * Resolve the account handle once and keep it (#216). Opening never throws: a failure is kept in
   * accountProblem, which stops API work (overBudget) and is alerted once otherwise (start).
   */
  private openAccount(): void {
    this.accountTriedAt = this.now();
    try {
      this.account = accountFor(this.options);
      this.accountProblem = undefined;
    } catch (err) {
      this.account = undefined;
      this.accountProblem = `the account database could not be opened (${(err as Error).message})`;
    }
  }

  /** Over the API budget now? Only for API billing; a budget of 0 is always over (#142). */
  private overBudget(): BudgetOver | undefined {
    if (this.options.billing !== "api") return undefined;
    const period = monthOf(this.now());
    const b = this.apiBudget;
    const stop = (cause: string): BudgetOver => ({ scope: "project", spent: Number.NaN, budget: b.monthlyUsd, period, cause });
    if (this.accountProblem) {
      if (this.now() - this.accountTriedAt >= Supervisor.ACCOUNT_RETRY_MS) this.openAccount();
      if (this.accountProblem) return stop(this.accountProblem);
    }
    // A turn the ledger refused waits in the pending file: fold it in now if the ledger takes it, and count it either way.
    let folded: { accountError?: Error; apiHeldForAccount?: boolean } = {};
    try {
      folded = foldPendingSpend({ ledger: this.ledger, account: this.account, root: this.options.project.paths.root, pending: this.pendingSpend });
    } catch {
      // Still pending: counted below.
    }
    // As at a turn end: with an account budget, an account API total that lacks API spend is no count.
    // Held subscription spend the account refuses does not stop API work: it never counts toward an API budget.
    if (folded.apiHeldForAccount && b.accountMonthlyUsd !== undefined) return stop(`the account total could not be updated (${folded.accountError!.message})`);
    const pending = pendingSpent(this.pendingSpend, period, "api");
    const pendingForAccount = pendingSpent(this.pendingSpend, period, "api", "account");
    // Fail closed: spend that cannot be counted is treated as over the budget.
    if (Number.isNaN(pending) || Number.isNaN(pendingForAccount)) return stop(`the pending spend file ${this.pendingSpend} cannot be read`);
    const ledgerSpent = this.ledger.apiSpent(period);
    if (Number.isNaN(ledgerSpent)) return stop(`the ledger setting ${spentKey(period, "api")} is not a number`);
    const spent = ledgerSpent + pending;
    if (spent >= b.monthlyUsd) return { scope: "project", spent, budget: b.monthlyUsd, period };
    if (b.accountMonthlyUsd !== undefined) {
      let total: number;
      try {
        // Pending spend has not reached the account total yet: count it there too.
        total = this.account ? this.account.spent(period) + pendingForAccount : spent;
      } catch (err) {
        return stop(`the account's API total could not be read (${(err as Error).message})`);
      }
      if (total >= b.accountMonthlyUsd) return { scope: "account", spent: total, budget: b.accountMonthlyUsd, period };
    }
    return undefined;
  }

  /** Where spend the ledger refused waits to be counted (#142). */
  private get pendingSpend(): string {
    return pendingSpendFile(this.options.project.paths.dir);
  }

  /** Take `over` as the budget stop's reason, replacing the last one whole (a cleared cause goes too). */
  private setBudgetOver(over: BudgetOver): void {
    const { scope: _scope, spent: _spent, budget: _budget, period: _period, cause: _cause, ...rest } = this.limit!;
    this.limit = { ...rest, ...over };
  }

  /** The config key that sets a budget stop's budget. */
  private static budgetKey(scope: BudgetOver["scope"] | undefined): string {
    return scope === "account" ? "apiBudget.accountMonthlyUsd" : "apiBudget.monthlyUsd";
  }

  /** The one notice for a budget stop. */
  private budgetText(l: LimitState): string {
    if (l.cause) return `Orchid stopped API work because ${l.cause}, so it cannot keep count of what it spends. Fix that, then ${this.resumeHow}.`;
    const key = Supervisor.budgetKey(l.scope);
    if (!l.budget) return `API billing is on and no budget is set, so Orchid spends nothing. Set ${key} in orchid.config.json, then ${this.resumeHow}.`;
    const what = l.scope === "account" ? `The account's API budget is reached: ${apiLine(l.spent ?? 0, l.budget).replace(/^API /, "")} across all projects` : `API budget reached: ${apiLine(l.spent ?? 0, l.budget).replace(/^API /, "")}`;
    return `${what}. Orchid stopped and resumes at ${formatResetTime(l.resumeAt)}, or raise ${key} in orchid.config.json and ${this.resumeHow}.`;
  }

  /** While stopped for the API budget: why a resume does not start it, and what does (#142). */
  get budgetReason(): string | undefined {
    const l = this.limit;
    if (this._state !== "limited" || l?.kind !== "budget") return undefined;
    if (l.cause || !l.budget) return this.budgetText(l);
    return `Still ${apiLine(l.spent ?? 0, l.budget).replace(/^API /, "")}. Raise ${Supervisor.budgetKey(l.scope)} in orchid.config.json, then ${this.resumeHow}.`;
  }

  /** Silent workers the orchestrator was told of, with the call they have been silent since. */
  private readonly silentTold = new Map<string, number>();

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
      // The owner's pause wins over a usage limit held under it: every surface shows paused (#120).
      limit: this.limit && this._state !== "paused"
        ? { resumeAt: new Date(this.limit.resumeAt).toISOString(), window: this.limit.window ?? null, pausedTasks: this.limit.pausedTasks, kind: this.limit.kind ?? "usage" }
        : null,
      // API billing only (#142): this month's spend against the project's budget.
      api: this.options.billing === "api" ? { spent: this.ledger.apiSpent(monthOf(this.now())), budget: this.apiBudget.monthlyUsd } : null,
    };
  }

  /** Start supervising. Recovers from a previous crash, then launches the orchestrator. */
  async start(): Promise<void> {
    this.pauseSeen = isPaused(this.ledger);
    // For `orchid status`, which runs apart from the supervisor (#142).
    this.ledger.setSetting(BILLING_KEY, this.options.billing ?? "subscription");
    // API billing stops on it at launch (overBudget); otherwise Orchid goes on without the account, and says so once.
    if (this.accountProblem && this.options.billing !== "api") this.alertOnce("account-open", "accountUnavailable", `${this.accountProblem[0]!.toUpperCase()}${this.accountProblem.slice(1)}, so until Orchid restarts, usage pacing and stream slots see only this project.`);
    // A second start replaces the timers, never leaves the first ones running.
    this.stopTimers();
    // Every timer stops itself once the ledger is closed, whoever closed it (src/db/ticks.ts, #178).
    const live = () => this.ledger.isOpen;
    this.idleTimer = everyTick("supervisor idle", () => {
      this.noticeIdle();
      const pending: Promise<unknown>[] = [this.noticePause()];
      if (!actorRuns(this.ledger, this.options.config, "supervisorTimer")) return pending;
      withdrawUnusable(this.ledger);
      this.remindOpenQuestions();
      // Holds are kept whole after the answers healStreams acts on (#500).
      pending.push(
        this.healStreams().then(() => {
          if (!this.ledger.isOpen) return;
          this.relayDecisions();
          this.envTick();
        }),
        this.reloadPluginIfChanged(),
      );
      return pending;
    }, this.options.idleCheckMs ?? 60_000, { live, onError: (err) => this.timerFailed("idle", err) });
    // Timed snapshots of agents' worktrees, between the ones taken before each command (src/backup).
    this.backupTimer = everyTick("supervisor backup", () => {
      // Paused: nothing runs on a timer (#120).
      if (isPaused(this.ledger)) return;
      try {
        backupTick(this.ledger, this.options.project.paths.root, this.options.config);
      } catch (err) {
        if (isClosedDbError(err)) throw err;
        this.alertOnce("backup-timer", "timerFailed", `Orchid's timed snapshot failed: ${(err as Error).message}`);
      }
    }, this.options.config.backups.intervalMinutes * 60_000, { live, onError: (err) => this.timerFailed("backup", err) });
    // Healing and answer relays look only at events from now on, not at an old ledger's history.
    if (this.ledger.getSetting("heal.lastEvent") === undefined) {
      const row = this.ledger.db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number | null };
      this.ledger.setSetting("heal.lastEvent", String(row.id ?? 0));
    }
    if (this.ledger.getSetting(DELIVERED_KEY) === undefined) this.ledger.setSetting(DELIVERED_KEY, this.ledger.getSetting("heal.lastEvent"));
    const given = this.giveBackLost();
    withdrawUnusable(this.ledger);
    // The terminal's one line about it; told: Discord already learns nothing from these rows (the "Interrupted by" reason).
    if (given) this.alert("workersGivenBack", `Gave back ${given} task${given === 1 ? "" : "s"} whose worker the earlier daemon left running.`, { told: true });
    const stale = this.ledger.openSessions();
    for (const s of stale) this.endRecordedSession(s.id, "crash");
    if (stale.length) {
      this.alert("crashedSessions", `Found ${stale.length} orchestrator session(s) that never ended cleanly; marked them crashed.`);
    }
    // A saved usage limit is loaded first, so a pause on top of it keeps it (its timer stays off while paused).
    const saved = this.ledger.getSetting(LIMIT_KEY);
    if (saved) this.limit = JSON.parse(saved) as LimitState;
    if (isPaused(this.ledger)) {
      this.setState("paused");
      // A restart keeps the pause; the owner lifts it from Discord or, with Orchid stopped, the terminal.
      this.alert("paused", this.options.terminal ? "Orchid is paused from a previous run. Stop Orchid, run `orchid resume`, and start it again." : "Orchid is paused from a previous run. Send /orchid resume to start the orchestrator.");
      return;
    }
    if (this.limit?.kind === "budget") {
      // The config may have changed while Orchid was stopped: a raised budget starts it.
      const over = this.overBudget();
      this.setState("limited");
      if (!over) {
        this.resumeFromLimit("manual");
        return;
      }
      this.setBudgetOver(over);
      this.saveLimit(false);
      // Chat has it from the run that stopped; the terminal prints it again.
      this.alert("budgetStop", this.budgetText(this.limit), { told: true });
      this.startLimitTimer();
      return;
    }
    if (this.limit) {
      this.setState("limited");
      this.alert("waitingForReset", `Orchid is waiting for the usage limit to reset. Resuming at ${formatResetTime(this.limit.resumeAt)}.${this.tryNow("try now")}`);
      this.startLimitTimer();
      return;
    }
    // Lifted by `orchid resume` while Orchid was stopped: pick up what the pause interrupted.
    const work = takePausedWork(this.ledger);
    if (work) {
      this.resumeAfterPause(work);
      return;
    }
    // A cause in the machine held work when Orchid last ran (#500): check it again, with one worker.
    this.launch("startup", this.startEnvCheck("start"));
  }

  /**
   * Worker rows the pool started (worker.starting, logged with the row marked running, or
   * worker.started) that still claim a live session this start's pool does not hold: the daemon that
   * ran them stopped, cleanly or not (#615, #274). Each row ends, abandoned with a reason that spends
   * no retry, its worker session row ends as crashed, and its task is offered again. A row the pool
   * never started is left alone: without a supervisor, the subagent-start hook binds the owner's
   * session's subagents to worker rows, and those still run; so is a row whose recorded pid is alive. The daemon starts this only once no
   * other live daemon holds the project's claim (src/daemon.ts).
   */
  private giveBackLost(): number {
    const { ledger } = this;
    const pool = new Set([WORKER_STARTING, "worker.started"].flatMap((kind) => ledger.eventsSince(0, kind).map((e) => String(e.payload.session))));
    const probe = new PidSessionProbe();
    const lost = (a: Agent | undefined): a is Agent =>
      !!a && a.role === "worker" && !!a.session_id && pool.has(a.session_id) && AGENT_STATUS_HOLDS_SESSION[a.status] && !this.workers.get(a.id) && probe.liveness(a) !== "live";
    let given = 0;
    ledger.transaction(() => {
      for (const t of ledger.tasksWithStatus(["running"])) {
        const owner = t.owner_agent ? ledger.getAgent(t.owner_agent) : undefined;
        if (lost(owner)) giveTaskBack(ledger, owner);
      }
      for (const a of ledger.listAgents({ active: true })) {
        if (!lost(a)) continue;
        giveTaskBack(ledger, a);
        ledger.updateAgent(a.id, { status: "abandoned", last_summary: `Interrupted by Orchid restarting: ${LOST_REASON}.` }, "supervisor");
        const row = a.session_id ? ledger.getSession(a.session_id) : undefined;
        if (row && !row.ended_at) ledger.endSession(row.id, "crash");
        ledger.logEvent("worker.ended", { agent: a.id, session: a.session_id, ok: false, error: LOST_REASON, was: a.status }, "supervisor");
        given++;
      }
    });
    return given;
  }

  private launch(source: string, firstMessage?: string): void {
    const { project, config, runner } = this.options;
    // Paused (#120): no Claude starts, whatever path got here (a clear or crash restart mid-await,
    // or a terminal pause the timer has not seen yet).
    if (isPaused(this.ledger)) {
      this.session = undefined;
      this.pauseSeen = true;
      this.setState("paused");
      this.holdWork(this.runningWork());
      return;
    }
    // Over the API budget, or none set: no Claude starts (#142).
    const over = this.overBudget();
    if (over) {
      this.session = undefined;
      this.stopForBudget(over);
      return;
    }
    if (actorRuns(this.ledger, config, "reconcile")) {
      const result = project.reconcile();
      if (result.abandoned.length || result.stalled.length || result.orphans.length) {
        trace(this.ledger, "reconcile", `${[result.abandoned.length && `${result.abandoned.length} abandoned`, result.stalled.length && `${result.stalled.length} stalled`, result.orphans.length && `${result.orphans.length} orphan worktree(s)`].filter(Boolean).join(", ")} at start`);
        this.emit("reconciled", result);
      }
    }

    // Claude Code CLI rules: a running session keeps its CLI, so check before each new one.
    const problem = this.claudeProblem();
    if (problem) {
      this.halt(`Not starting the orchestrator: ${problem} Then ${this.resumeHow}.`);
      return;
    }
    // The OS sandbox (#80): set up for it, or refuse to start agents without it (fail closed).
    // It makes the secrets file first (planSandbox); a failure there stops the start, as any other here does.
    const plan = prepareSandbox(project.paths.root, config, runner.sandboxSupport?.() ?? { supported: true, missing: [] }, this.ledger, this.ownEnv());
    this.ledger.setSetting(MODE_SETTING, plan.mode);
    this.rootEntries = new Set(readdirSync(project.paths.root));
    if (plan.mode === "refused") {
      this.halt(`Not starting agents: ${plan.reason}\n${plan.fix.join("\n")}\nThen ${this.resumeHow}.`);
      return;
    }
    // Running normally again: the next halt is news, whatever it says.
    this.haltTold = undefined;
    this.ledger.setSetting(HALT_KEY, undefined);
    const pluginDir = this.pluginDir();
    this.pluginPrint = pluginDir ? pluginFingerprint(pluginDir) : undefined;
    this.pluginHeldNoted = false;

    const id = randomUUID();
    // Who this session is, as the supervisor records it: what its own processes (hooks) are named from.
    const key = recordSession(this.ledger, { session: id, role: "orchestrator" });
    // What the owner decided meanwhile is part of the first message, and delivered with it (#540).
    this.decisionsRead = undefined;
    this.unheard = undefined;
    this.unsent = this.unsent.filter((t) => t !== this.begun && t !== this.idleNotice);
    this.resent = 0;
    const decisions = this.takeDecisions();
    const begin =
      firstMessage ??
      (source === "startup"
        ? "Orchid started you. Your current state is in the system prompt. Continue from the last checkpoint's next steps, or from the roadmap if there is none."
        : `Orchid reloaded you after a ${source}. Your state is in the system prompt; continue from the last checkpoint's next steps.`);
    this.begun = this.sent = begin;
    const prompt = buildOrchestratorPrompt(project, config, {
      workers: "sessions", discord: !this.options.terminal, ownEnv: this.ownEnv(),
      preferenceNotice: this.preferenceNotice, checkOwner: this.options.checkOwner,
    });
    const life = new SessionLife({ role: "orchestrator", session: id }, plan, (plugins) => planSandbox(project.paths.root, config, { supported: true, missing: [] }, this.ledger, this.ownEnv(), undefined, plugins));
    const session = (life.session = runner.start(
      sessionStartOptions({
        config,
        // Sandboxed, the orchestrator works from its own place, so the main checkout is not the
        // session's (always writable) cwd (src/git/admin.ts).
        cwd: this.orchestratorCwd(plan),
        sessionId: id,
        systemPromptAppend: prompt,
        firstMessage: [begin, ...(decisions ? [decisions] : [])].join("\n\n"),
        life,
        env: { root: project.paths.root, orchidDir: project.paths.dir, extra: this.options.env, identity: { role: "orchestrator", session: id, socket: this.options.env?.[SOCKET_VAR], key } },
        pluginDir,
        claudeExecutable: this.options.claudeExecutable,
        hooks: this.sessionHooks(life),
        // The model for the orchestrator's role, recorded with why (src/models/, #256); unset, config.model as before.
        model: sessionModel(project, config, { session: id, role: "orchestrator" }),
      }),
    ));
    this.session = session;
    this.life = life;
    this.sessionId = id;
    // The fresh prompt already says whether Orchid is idle.
    this.idleTold = idleState(this.ledger)?.by ?? null;
    this.compactions = 0;
    this.checkpointFailures = 0;
    this.turnsThisSession = 0;
    this.warnedFreshOverThreshold = false;
    this.pendingClear = undefined;
    this.lastUsage = undefined;
    this.lastLimit = undefined;
    this.ledger.startSession(id, source);
    this.sessionStartEvent = this.ledger.lastEventId();
    this.turnActive = true;
    this.setState("running");
    void this.consume(session);
  }

  /** Why no session may start now: the Claude Code version this machine has (config `claudeCode`). */
  private claudeProblem(): string | undefined {
    const c = this.options.config.claudeCode;
    if (!c?.minVersion && !c?.pinVersion) return undefined;
    return claudeVersionProblem((this.options.claudeVersion ?? (() => readClaudeVersion(this.options.claudeExecutable)))(), c);
  }

  /** A session is up, the orchestrator's or a worker's: its Claude Code version, and what it loaded (its own sandbox shows those plugins' folders). */
  private sessionUp(life: SessionLife, event: Extract<SessionEvent, { type: "init" }>): void {
    if (event.claudeVersion) this.noteClaudeVersion(event.claudeVersion);
    const session = life.identity.role === "worker" ? life.identity.session : this.sessionId;
    if (!event.loaded || !session) return;
    life.loaded = { session, at: new Date(this.now()).toISOString(), ...event.loaded };
    // `orchid skills` and doctor show the orchestrator's: workers load the same settings.
    if (life.identity.role === "orchestrator") this.noteLoaded(life.loaded);
  }

  /** The sandbox refused a command a host: tell its agent the one way to ask for it (#596). */
  private hostRefused(plan: SandboxPlan, output: string): string | undefined {
    const host = plan.mode === "sandboxed" ? refusedHosts(output)[0] : undefined;
    if (!host) return undefined;
    return `Orchid: the sandbox refused ${host}. If it is your package registry, put the manifest (package.json, pyproject.toml, Cargo.toml, go.mod) at the top of your worktree and run the command again. Otherwise, if the work needs it, ask the owner with a button that opens it: ${askForHost(this.options.config.hookCommand, host)}. Once they press it, run the command again: no restart is needed. Any other kind of question changes nothing.`;
  }

  /**
   * How a session is answered and watched, the orchestrator's and each worker's alike (#317): its
   * permission requests, the skills it starts and its Bash output, all keyed on the same agent
   * (agentOf) and judged against that session's own sandbox plan.
   */
  private sessionHooks(life: SessionLife): SessionHooks {
    const { identity } = life;
    return {
      canUseTool: this.sessionPermissions(life),
      onSkill: (name, ctx) => this.skillStarted(life, agentOf(identity, ctx), name),
      afterBash: (command, output, ctx) => {
        // A worker's command ran in its sandbox: a re-check it was the probe for has passed (#500).
        // A command that ran: it succeeded, or it failed with its own exit code. A refusal or any other tool error is no verdict.
        if (identity.role === "worker" && (!ctx.failed || /^\s*Exit code \d+/.test(output)) && !isSandboxFailure(output)) this.envProbeRan(identity.agent);
        return this.sandboxHid(life.plan, command, output, { agent: agentOf(identity, ctx), failed: ctx.failed }) ?? this.hostRefused(life.plan, output);
      },
    };
  }

  /**
   * How a session's permission requests are answered (its `canUseTool`): idle, skills, the policy
   * (decidePermission), the snapshot before a write and the owner's approval. `identity` is the
   * session's own: the orchestrator, or a worker in a session of its own (#106). The orchestrator's
   * subagents (Explore, Plan, or a worker without a supervisor) are told apart by the SDK's agentId.
   */
  private sessionPermissions(life: SessionLife): NonNullable<StartOptions["canUseTool"]> {
    const { project, config } = this.options;
    const { identity } = life;
    const worker = identity.role === "worker" ? identity : undefined;
    return async (tool, input, ctx) => {
      const who = agentOf(identity, ctx);
      if (tool === "Agent" || tool === "Task") {
        // Orchid's workers run in sessions of their own, each with its own sandbox and socket (#106).
        // A subagent of the orchestrator's (ctx.agentId) is judged by decidePermission, which refuses it.
        const problem = ctx.agentId && !worker ? undefined : supervisedSpawnProblem(input, worker ? "worker" : "orchestrator", config.hookCommand);
        if (problem) {
          this.ledger.logEvent("guard.denied", { tool, rule: "supervised_spawn", type: String(input.subagent_type ?? ""), agent: who }, "supervisor");
          return { allow: false, message: problem };
        }
        // Idle holds at `orchid agent start` (spawnProblem, through workerStartRefusal): the subagents left here only read and plan.
      }
      // Which skill a session is using comes from its Skill PreToolUse hook (onSkill): Claude Code does
      // not ask canUseTool about the Skill tool today. Kept here too, in case a release starts asking.
      if (tool === "Skill") this.skillStarted(life, who, skillNameOf(input) || "?");
      const active = life.skills.get(who);
      const current = active && this.now() - active.at < SKILL_WINDOW_MS ? active : undefined;
      const skill = current?.name;
      // skillBash only for a skill that bundles code, and only such a skill is named in a refusal (#495).
      const codeSkill = current?.code ? skill : undefined;
      // A worker may write with redirects inside its own worktree, so the policy needs to know where that is.
      const agent = worker ? this.ledger.getAgent(worker.agent) : ctx.agentId ? this.ledger.listAgents().find((a) => a.session_id === ctx.agentId) : undefined;
      // A subagent's command carries its own identity (src/authority/actor.ts); it is judged as the worker wrote it.
      // A worker's own session has its identity in its environment and its socket.
      const ids = ctx.agentId && !worker ? { session: ctx.agentId, agent: agent?.id } : undefined;
      const asked = tool === "Bash" && ids ? { ...input, command: untagWorkerCommand(String(input.command ?? ""), ids) } : input;
      const cwd = (worker || ctx.agentId ? agent?.worktree_path : undefined) ?? this.orchestratorCwd();
      const stale = tool === "Bash" ? await this.refreshSandbox(life) : undefined;
      if (stale) return { allow: false, message: stale };
      // Before every agent command, a snapshot of its place (src/backup), taken here in the daemon.
      const look = () => {
        const seen = WRITING_TOOLS.includes(tool) ? before(project.paths.root, cwd, config, this.ledger, (text) => this.alert("backupFailed", text)) : undefined;
        if (worker && seen) {
          life.seen = placeOf(seen.state, cwd) ?? life.seen;
          life.found ??= life.seen;
        }
        return seen;
      };
      const watched = look();
      // The policy tells a worker by its agentId: a worker session's is its own session.
      const judge = (state: WorkState | undefined) => decidePermission(tool, asked, { ...ctx, agentId: worker?.session ?? ctx.agentId, worktree: agent?.worktree_path ?? undefined, task: agent ? agent.task_id : undefined, cwd, root: project.paths.root, state, restricted: life.plan.mode === "restricted", // A subagent has no sandbox of its own, so nothing keeps it in its place.
        sandboxed: (worker !== undefined || !ctx.agentId) && life.plan.mode === "sandboxed" && !input.dangerouslyDisableSandbox && sandboxIsControl(config, [cwd, project.paths.root], this.ownEnv()), env: this.ownEnv(), skill: codeSkill, tmp: worker ? workerTmpDir(project.paths.root, worker.agent) : undefined }, config);
      const d = judge(watched?.state);
      const allowed = (): ToolPermission => (tool === "Bash" && ids ? { allow: true, updatedInput: { ...input, command: tagWorkerCommand(String(input.command ?? ""), ids) } } : { allow: true });
      if (d.allow) return allowed();
      if (d.ask) {
        const of = (a: NonNullable<typeof d.ask>, seen: typeof watched): ApprovalAsk & typeof a => ({
          ...a, agent: agent?.id ?? identity.role, session: identity.session, stream: agent?.stream_id ?? undefined, cwd, content: contentOf(seen?.state, a.lost, cwd), snapshot: seen?.snapshot, unsaved: seen?.state.unsaved,
          ...(a.kind !== "destructive" || life.plan.mode === "restricted" || unnamedLoss(a.lost) ? { code: { now: placeOf(seen?.state, cwd), found: life.found ?? null, named: namedFiles(a.command, cwd), fresh: agentPlaceOf(cwd)?.area === "checks" } } : {}),
          between: this.treesDiffer, history: historyOf(a.command, cwd, seen?.state, cwd),
          optional: agent?.kind === "reviewer" && (a.kind === "destructive" || onlyDeletes(a.command, cwd)),
        });
        const ask = of(d.ask, watched);
        // Again after the yes: the owner may have taken a host back during the wait, or what it was for changed.
        const ready = async (question: number) => {
          const stale = await this.refreshSandbox(life);
          if (stale || !(ask.lost?.length || ask.code)) return stale;
          const seen = look();
          const again = judge(seen?.state);
          if (again.allow) return undefined;
          if (!again.ask) return again.reason;
          const now = of(again.ask, seen);
          return askProblem(now) ?? changedMessage(this.ledger, now, question);
        };
        const r = await approve(this.ledger, project.paths.root, ask, { waitMs: this.options.approvalWaitMs, pollMs: this.options.approvalPollMs, ready });
        return r.allow ? allowed() : { allow: false, message: r.message };
      }
      this.ledger.logEvent("permission.denied", { tool, input: redactSecrets(summarizeInput(input)), agent: who, reason: redactSecrets(d.reason), ...(skill ? { skill } : {}) }, "supervisor");
      const key = `${worker || ctx.agentId ? "worker" : identity.role}:${skill ?? ""}:${tool}:${String(input.command ?? "").trim().split(/\s+/)[0] ?? ""}`;
      if (!this.deniedKeys.has(key)) {
        this.deniedKeys.add(key);
        // An agent wrote the command: its first word, flattened and without control characters (answer-how.ts).
        const program = tool === "Bash" ? oneLine(redactSecrets(String(input.command ?? ""))).split(/\s+/)[0]!.slice(0, 40) : "";
        // The settings the full text names, so the owner knows a change of theirs would allow it.
        const settings = [...new Set(d.reason.match(/\b(?:allowedTools|workerBash|orchestratorBash|skillBash)\b/g) ?? [])];
        // The terminal gets one line; a skill is named only when it bundles code, the one case skillBash applies to (#495).
        const brief =
          `Refused ${who === identity.role ? `the ${who}'s` : `${oneLine(who)}'s`} ${tool}${program ? ` (${program})` : ""}${codeSkill ? ` in the ${oneLine(codeSkill)} skill` : ""}; the agent was told why.` +
          (settings.length || codeSkill ? ` You can allow it with ${[...new Set([...(codeSkill ? ["skillBash"] : []), ...settings])].join(" or ")} in orchid.config.json.` : "");
        // Discord and the daemon's log get the short owner line where there is one (PermissionDecision.alert);
        // the reason, in full, is kept in the ledger's permission.denied event.
        const shown = d.alert ?? d.reason;
        // A Bash refusal's short line already gives the config hint when a list fixes it (a program that isn't allowed).
        this.alert("permissionDenied", codeSkill ? `While running the ${codeSkill} skill: ${shown}${d.alert ? "" : " If the skill needs it, add the program to skillBash in orchid.config.json."}` : shown, { brief });
      }
      return { allow: false, message: codeSkill ? `While running the ${codeSkill} skill: ${d.reason}` : d.reason };
    };
  }

  /**
   * What the session loaded (#266): saved for \`orchid skills\`, the sandbox's plugin folders and doctor.
   * MCP servers that failed and plugins that did not load cleanly are a lasting condition, not an
   * event: \`orchid doctor\` lists them, and the ledger records each change, keyed on names, statuses
   * and error types only. No #alerts post (#285).
   */
  private noteLoaded(loaded: SessionLoaded): void {
    saveLoaded(this.ledger, loaded);
    const problems = loadProblems(loaded);
    const key = JSON.stringify(problems);
    const was = this.ledger.getSetting(LOAD_PROBLEMS_KEY);
    if (was === key || (was === undefined && !problems.mcp.length && !problems.plugins.length)) return;
    this.ledger.setSetting(LOAD_PROBLEMS_KEY, key);
    this.ledger.logEvent("session.load_problems", { session: loaded.session, ...problems }, "supervisor");
  }

  /**
   * A command failed on a path the sandbox hides (#264). Every hit is recorded (`sandbox.hidden_read`),
   * with whether it is confirmed: the command itself names the path, it failed, and its error line
   * names that path. A path that appears only in what a command printed (a file, a web page, a log)
   * is text the agent does not control, so it is recorded and nothing more (#296).
   * Only a hit in ~/.claude that the command names gets the agent a note, so a skill's hidden script
   * does not read as "not installed". A confirmed hit on a credential path is posted to #alerts once
   * per credential folder, keyed in the ledger so a restart does not post it again; an unconfirmed one
   * leaves the key alone, and anything else needs no one (#285).
   */
  private sandboxHid(plan: SandboxPlan | undefined, command: string, output: string, ctx: { agent: string; failed: boolean }): string | undefined {
    const fs = plan?.mode === "sandboxed" ? plan.settings?.filesystem : undefined;
    const hit = fs ? hiddenRead(command, output, fs) : undefined;
    if (!hit) return undefined;
    const confirmed = hit.named && hit.inError && ctx.failed;
    this.ledger.logEvent("sandbox.hidden_read", { path: hit.path, folder: hit.folder, agent: ctx.agent, access: hit.access, confirmed }, "supervisor");
    const under = (p: string, dir: string) => p === dir || p.startsWith(dir + path.posix.sep); // hit.path is a sandbox (POSIX) path
    const credential = credentialPaths(this.ownEnv()).find((c) => under(hit.path, c));
    if (credential) {
      const key = HIDDEN_CREDENTIAL_KEY + credential;
      if (confirmed && !this.ledger.getSetting(key)) {
        this.ledger.setSetting(key, new Date(this.now()).toISOString());
        const done = hit.access === "write" ? "written" : "read";
        this.alert("credentialHidden", `An agent's command tried to ${hit.access} ${hit.path}. The sandbox hides ${credential} from agents, so nothing was ${done}.`);
      }
      return undefined;
    }
    if (!hit.named || hit.folder !== claudeConfigDir(this.ownEnv())) return undefined;
    return `Orchid: ${hit.path} may exist. The agent sandbox hides ${hit.folder} from commands, so it reads as missing. Do not report it as missing or not installed.`;
  }

  /** A session (or one of its subagents) started a skill: its commands get skillBash, and a refusal names the skill. */
  private skillStarted(life: SessionLife, who: string, name: string): void {
    // A skill whose folder Orchid cannot find keeps skillBash, as before (src/skills/skills.ts skillRunsCode).
    let code: boolean | undefined;
    try {
      code = skillRunsCode(name, { root: this.options.project.paths.root, orchidPlugin: this.pluginDir(), loaded: life.loaded ?? readLoaded(this.ledger), env: this.ownEnv() });
    } catch {
      code = undefined;
    }
    life.skills.set(who, { name, at: this.now(), code: code ?? true });
  }

  private async consume(session: OrchestratorSession): Promise<void> {
    for await (const event of session.events) {
      // Events still arriving after stop(), or after the ledger closed, have nowhere to go (#178).
      if (session !== this.session || this._state === "stopped" || !this.ledger.isOpen) continue;
      // consume() runs unawaited: an error here would be an unhandled rejection that ends the loop.
      try {
        this.handle(session, event);
      } catch (err) {
        if (isClosedDbError(err)) continue;
        this.eventFailed(event.type, err as Error);
      }
    }
  }

  private handle(session: OrchestratorSession, event: SessionEvent): void {
    switch (event.type) {
      case "init":
        if (this.life) this.sessionUp(this.life, event);
        break;
      case "text":
        this.lastText = event.text;
        if (this.replying) this.replyText = event.text;
        this.emit("text", event.text);
        break;
      case "compacted":
        this.compactions++;
        if (this.sessionId) this.ledger.recordCompaction(this.sessionId, event.preTokens);
        // The allowance is used up: clear at the next turn boundary, before another compaction.
        if (this.compactions >= this.options.config.compactionsAllowed.orchestrator) this.pendingClear ??= "compaction";
        break;
      case "rate_limit":
        this.lastLimit = event.limit;
        this.noteUsage(event.limit);
        if (event.limit.status === "allowed_warning" && this.warnedLimitWindow !== event.limit.window) {
          // Claude Code warns early; tell the owner only when the budget (pace, limits in the config) actually slows Orchid.
          const budget = readingBudget(event.limit, effectiveUsage(this.ledger, this.options.config.usage, this.now()), this.options.config.maxStreams, this.now());
          if (budget && (budget.level === "soft" || budget.level === "hard")) {
            this.warnedLimitWindow = event.limit.window;
            const reset = event.limit.resetsAt ? ` Resets ${formatResetTime(event.limit.resetsAt)}.` : "";
            this.alert("usageWarning", `Usage is close to the ${windowName(event.limit.window)} limit: ${budget.reason}.${reset}`);
          }
        }
        if (event.limit.status === "rejected" && !this.turnActive) void this.enterLimit(event.limit);
        break;
      case "turn_end":
        this.turnActive = false;
        // The orchestrator's skill was for this turn; a worker's ends with its session.
        this.life?.skills.delete("orchestrator");
        this.turnEnded(event);
        break;
      case "sandbox_failed": {
        // Told once per session (the adapter sends it once): none of the orchestrator's commands can run (#498).
        const why = sandboxStartFailure("orchestrator", event.error, os.tmpdir());
        this.ledger.logEvent("orchestrator.sandbox_failed", { session: this.sessionId ?? null, error: event.error }, "supervisor");
        this.alert("orchestratorSandboxFailed", why);
        break;
      }
      case "exit":
        this.turnActive = false;
        this.current?.done({ ok: false });
        this.current = undefined;
        for (const w of this.turnWaiters.splice(0)) w(false);
        if (this.intentionalClose.has(session)) break;
        if (this.lastLimit?.status === "rejected") void this.enterLimit(this.lastLimit);
        else void this.onCrash(event.error);
        break;
    }
  }

  /** A usage reading, from the orchestrator's session or a worker's: kept for pacing, here and for the account. */
  private noteUsage(limit: UsageLimitInfo): void {
    // When and where it was taken, so an old or foreign reading can be told apart (src/streams/usage.ts).
    const reading = JSON.stringify({ ...limit, at: new Date(this.now()).toISOString(), from: path.basename(this.options.project.paths.root) } satisfies SavedReading);
    this.ledger.setSetting("usage.last", reading);
    // One reading per window, so the budget can pace the 5-hour and 7-day windows together.
    if (limit.window) this.ledger.setSetting(`usage.window.${limit.window}`, reading);
    // How the weekly limit moves against the 5-hour one, to translate between them.
    const read = (w: string) => {
      const v = this.ledger.getSetting(`usage.window.${w}`);
      const r = v ? (JSON.parse(v) as UsageReading) : undefined;
      return r && typeof r.utilization === "number" ? { used: r.utilization, resetsAt: r.resetsAt } : undefined;
    };
    learnRatio(this.ledger, read("five_hour"), read("seven_day"));
    // The account is shared by every project on this login: other projects pace by this too.
    this.account?.saveReading(JSON.parse(reading) as UsageReading);
  }

  /** A turn ended in some session, the orchestrator's or a worker's: its tokens and its spend (#142). */
  private recordTurn(sessionId: string | undefined, event: Extract<SessionEvent, { type: "turn_end" }>): void {
    if (event.tokens) this.ledger.setSetting("tokens.total", String(Number(this.ledger.getSetting("tokens.total") ?? 0) + event.tokens));
    // Spend is recorded whatever the billing; only API billing checks it against a budget.
    if (event.costUsd !== undefined && sessionId) {
      const billing = this.options.billing ?? "subscription";
      const r = recordSpend({ ledger: this.ledger, account: this.account, root: this.options.project.paths.root, sessionId, cost: event.costUsd, last: this.spendSeen, now: this.now(), billing, pending: this.pendingSpend });
      if (r.apiHeldForAccount && billing === "api") {
        // With an account budget, the account's API total is short until the pending spend reaches it: stop.
        // Without one, only that total is late; the ledger, which this project's budget reads, has the spend.
        if (this.apiBudget.accountMonthlyUsd !== undefined) throw new Error(`the account total could not be updated: ${r.accountError!.message}`);
        this.alertOnce("account-spend", "accountSpendPending", `The account total couldn't be updated (${r.accountError!.message}); Orchid will add this spend once it can. This project's budget still applies.`);
      }
    }
  }

  /**
   * A worker's turn ended: record its spend and stop for the API budget as an orchestrator turn does
   * (#142). Recording that fails stops API work too: spend that cannot be counted is over the budget.
   */
  private workerTurnEnded(sessionId: string, event: Extract<SessionEvent, { type: "turn_end" }>): void {
    try {
      this.recordTurn(sessionId, event);
    } catch (err) {
      const message = (err as Error).message;
      if (this.options.billing === "api") this.stopForBudget({ scope: "project", spent: Number.NaN, budget: this.apiBudget.monthlyUsd, period: monthOf(this.now()), cause: `ending a worker's turn failed (${message})` });
      else this.alertOnce(`event-worker-turn_end:${message.replace(/\d+/g, "#").slice(0, 200)}`, "eventFailed", `Orchid failed while recording a worker's turn: ${message}`);
      return;
    }
    const over = this.overBudget();
    if (over) this.stopForBudget(over);
  }

  /** A turn ended: record its spend, answer the owner, then stop for a limit or the budget, or go on. */
  private turnEnded(event: Extract<SessionEvent, { type: "turn_end" }>): void {
    const retryFailed = this.sentTurnEnded(event);
    if (event.ok && !this.outbox.length && !this.unsent.length) clearUnread(this.ledger);
    this.recordTurn(this.sessionId, event);
    const reply = this.replying && this.replyText.trim() ? this.replyText.trim() : undefined;
    if (reply) this.emit("reply", reply);
    const answered = this.current;
    this.current = undefined;
    // Orchid interrupted the owner's turn itself (to get a message through): it reads it again first.
    if (answered && !reply && !event.ok && this.interrupting && answered.owner) this.outbox.unshift(answered);
    else answered?.done({ ok: event.ok, reply });
    this.replying = false;
    this.replyText = "";
    this.turnsThisSession++;
    if (event.rateLimited || this.lastLimit?.status === "rejected") {
      for (const w of this.turnWaiters.splice(0)) w(false);
      void this.enterLimit(this.lastLimit ?? { status: "rejected" });
      return;
    }
    // The turn that went over the budget has finished; nothing more starts (it, and any workers it ran, may overshoot).
    const over = this.overBudget();
    if (over) {
      for (const w of this.turnWaiters.splice(0)) w(false);
      this.stopForBudget(over);
      return;
    }
    if (event.ok) this.lastLimitAttempts = 0;
    // A turn Orchid interrupted itself (to get a message through, pause or clear) ends with an error; that is expected.
    if (!event.ok && !this.interrupting && !retryFailed) this.alert("turnFailed", `Orchestrator turn failed: ${event.error ?? "unknown error"}`);
    this.interrupting = false;
    const waiters = this.turnWaiters.splice(0);
    for (const w of waiters) w(event.ok);
    void this.decide();
  }

  /**
   * Handling an orchestrator event threw (#142). On API billing, fail closed: a budget stop that
   * names the cause, so no next turn starts unchecked. On a subscription, alert once per kind of
   * failure and carry on; only a failed turn end settles the turn (its owner's message, its waiters).
   */
  private eventFailed(type: SessionEvent["type"], err: Error): void {
    const settle = () => {
      for (const w of this.turnWaiters.splice(0)) w(false);
      this.current?.done({ ok: false });
      this.current = undefined;
    };
    if (this.options.billing === "api") {
      settle();
      const cause = type === "turn_end" ? `ending a turn failed (${err.message})` : `handling the orchestrator's ${type} event failed (${err.message})`;
      this.stopForBudget({ scope: "project", spent: Number.NaN, budget: this.apiBudget.monthlyUsd, period: monthOf(this.now()), cause });
      return;
    }
    // Keyed by the kind of failure, not its numbers, so the keys stay few.
    this.alertOnce(`event-${type}:${err.message.replace(/\d+/g, "#").slice(0, 200)}`, "eventFailed", `Orchid failed while handling the orchestrator's ${type} event: ${err.message}`);
    if (type !== "turn_end") return;
    settle();
    void this.decide();
  }

  /** enterBudget, and if even that fails, halt with the session closed: nothing runs on. */
  private stopForBudget(over: BudgetOver): void {
    this.enterBudget(over).catch((err: unknown) => {
      if (isClosedDbError(err)) return;
      const session = this.session;
      if (session) {
        this.intentionalClose.add(session);
        session.close();
      }
      this.halt(`Orchid could not stop for the API budget (${(err as Error).message}), so it halted. ${this.resumeHow[0]!.toUpperCase()}${this.resumeHow.slice(1)} once it is fixed.`);
    });
  }

  private async onCrash(error?: string): Promise<void> {
    // The last usage seen is the crashed session's size and window; the dead session can't be asked.
    if (this.sessionId) this.endRecordedSession(this.sessionId, "crash", this.lastUsage);
    this.session = undefined;
    // Paused meanwhile: stay paused; no restart, and no word of crash restart being off.
    if (isPaused(this.ledger)) {
      await this.serial(() => this.pauseNow());
      return;
    }
    const now = this.now();
    const window = this.options.crashWindowMs ?? 10 * 60_000;
    this.crashTimes = [...this.crashTimes.filter((t) => now - t < window), now];
    const max = this.options.maxCrashes ?? 3;
    if (!actorRuns(this.ledger, this.options.config, "crashRestart")) {
      this.halt(`Orchestrator crashed (${error ?? "no error"}). Crash restart is off (actors.crashRestart); ${this.resumeHow} to start it.`);
      return;
    }
    if (this.crashTimes.length >= max) {
      this.halt(`Orchestrator crashed ${this.crashTimes.length} times in ${Math.round(window / 60_000)} minutes (${error ?? "no error"}). Stopped restarting; ${this.resumeHow} when it is safe.`);
      return;
    }
    const delay = (this.options.restartDelayMs ?? 5000) * 2 ** (this.crashTimes.length - 1);
    trace(this.ledger, "crashRestart", `restarting the orchestrator in ${Math.round(delay / 1000)}s after a crash`);
    this.alert("orchestratorCrashed", `Orchestrator crashed (${error ?? "no error"}). Restarting in ${Math.round(delay / 1000)}s.`);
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
      if (this.relayDecisions()) return;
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
    const { threshold, boundary } = this.thresholds(this.lastUsage);
    this.describeThresholds();

    if (this.isTaskBoundary() && fraction >= boundary) return "task_boundary";
    if (this.pendingClear) return this.pendingClear;
    // While compactions remain, Claude Code's own compaction handles a full context.
    if (this.compactions < this.options.config.compactionsAllowed.orchestrator) return undefined;
    if (fraction >= threshold) {
      // A session that starts above the threshold would be cleared forever. Say so once instead.
      if (this.turnsThisSession <= 1) {
        if (!this.warnedFreshOverThreshold) {
          this.warnedFreshOverThreshold = true;
          this.alert("contextWindow", `A fresh orchestrator already uses ${Math.round(fraction * 100)}% of its context, above the ${Math.round(threshold * 100)}% clear threshold. Not clearing on context for this session; raise contextThreshold or trim the rules files.`);
        }
        return undefined;
      }
      if (this.warnedFreshOverThreshold) return undefined;
      return "context";
    }
    return undefined;
  }

  /** The clear thresholds as fractions, from token counts when the config gives them. */
  private thresholds(usage?: ContextUsage): { threshold: number; boundary: number } {
    const { config } = this.options;
    const max = usage?.maxTokens;
    const threshold = config.contextThresholdTokens && max ? config.contextThresholdTokens / max : config.contextThreshold;
    return {
      threshold,
      boundary: config.boundaryMinTokens && max ? config.boundaryMinTokens / max : boundaryFraction(config.boundaryMinFraction, threshold, max),
    };
  }

  /** Say once what the clear settings mean for this model's context window. */
  private describeThresholds(): void {
    const usage = this.lastUsage;
    if (this.describedWindow || !usage?.maxTokens) return;
    this.describedWindow = true;
    const { threshold, boundary } = this.thresholds(usage);
    const k = (f: number) => `${Math.round((f * usage.maxTokens) / 1000)}k`;
    const allowed = this.options.config.compactionsAllowed.orchestrator;
    const main =
      allowed > 0
        ? `may compact ${allowed} time(s), then is checkpointed and cleared`
        : `clears at ${k(threshold)} tokens (${Math.round(threshold * 100)}%) and after any compaction`;
    this.alert(
      "contextWindow",
      `Context window: ${k(1)} tokens. The orchestrator ${main}, and at a task boundary once it uses ${k(boundary)} (${Math.round(boundary * 100)}%). It now uses ${k(usage.fraction)}.`,
      { brief: `Context window ${k(1)}: the orchestrator uses ${k(usage.fraction)}, clears at ${k(threshold)}.` },
    );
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

  private interrupting = false;

  private async interruptTurn(session: NonNullable<typeof this.session>): Promise<void> {
    this.interrupting = true;
    await session.interrupt();
  }

  private deliver(msg: Pending): void {
    if (!this.session) return;
    // Every turn Orchid starts in a running session starts here: check the API budget first (#142).
    const over = this.overBudget();
    if (over) {
      this.outbox.unshift(msg);
      this.stopForBudget(over);
      return;
    }
    this.turnActive = true;
    this.replying = msg.owner;
    this.replyText = "";
    this.current = msg;
    this.sent = msg.owner ? undefined : msg.text;
    msg.started();
    this.session.send(msg.owner ? `${OWNER_PREFIX}\n\n${msg.text}` : msg.text);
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
    const checkpoint = await this.checkpointNow(session, reason);
    if (!checkpoint) return false;
    const from = this.sessionId;
    const usage = (await session.contextUsage()) ?? this.lastUsage;
    this.intentionalClose.add(session);
    session.close();
    this.endRecordedSession(from, "clear", usage, reason);
    this.launch("clear");
    this.emit("cleared", { reason, from, to: this.sessionId!, checkpoint });
    // Messages that arrived during the clear go to the fresh orchestrator after its first turn.
    return true;
  }

  /** Have the orchestrator write a checkpoint (or write an automatic one when forced). Undefined: not saved, not cleared. */
  private async checkpointNow(session: OrchestratorSession, reason: ClearReason): Promise<"agent" | "auto" | undefined> {
    const before = this.ledger.latestCheckpoint({ source: "agent" })?.id ?? 0;
    const timeout = this.options.checkpointTimeoutMs ?? 10 * 60_000;

    let saved = false;
    for (let attempt = 1; attempt <= 2 && !saved; attempt++) {
      // A checkpoint turn is paid too: over the API budget, stop instead (stopWork saves a checkpoint).
      const over = this.overBudget();
      if (over) {
        this.stopForBudget(over);
        return undefined;
      }
      if (this.turnActive) await this.interruptTurn(session);
      this.turnActive = true;
      const instruction = checkpointInstruction(this.options.config.hookCommand);
      session.send(
        attempt === 1 ? instruction : `${instruction}\n\nThe ledger shows no new checkpoint yet. Run the command now.`,
      );
      await this.waitForTurn(timeout);
      saved = (this.ledger.latestCheckpoint({ source: "agent" })?.id ?? 0) > before;
      if (this.session !== session || this.limit) return undefined; // crashed or hit the usage limit meanwhile
    }

    let checkpoint: "agent" | "auto" = "agent";
    if (!saved) {
      this.checkpointFailures++;
      const force = FORCED.has(reason) || this.checkpointFailures >= 2;
      if (!force) {
        this.alert("checkpointMissing", `The orchestrator did not write a checkpoint, so it was not cleared (trigger: ${reason}). Will try again after its next turn.`);
        this.setState("running");
        return undefined;
      }
      checkpoint = "auto";
      this.ledger.addCheckpoint({
        source: "auto",
        session_id: this.sessionId,
        note: `Automatic checkpoint: the orchestrator did not write one before a ${reason} clear.${this.lastText ? ` Its last message was:\n\n${this.lastText.slice(-2000)}` : ""}`,
      });
      this.alert("checkpointMissing", `The orchestrator did not write a checkpoint; cleared anyway (trigger: ${reason}) with an automatic one.`);
    }
    return checkpoint;
  }

  /** Orchid's plugin folder, if there is one. */
  private pluginDir(): string | undefined {
    if (this.options.pluginDir === false) return undefined;
    const dir = this.options.pluginDir ?? path.join(orchidRoot(), "plugin");
    return existsSync(path.join(dir, ".claude-plugin", "plugin.json")) ? dir : undefined;
  }

  /** Log the Claude Code version each session runs on, and say when it changes. */
  private noteClaudeVersion(version: string): void {
    const last = this.ledger.getSetting("claude.version");
    if (last === version) return;
    this.ledger.setSetting("claude.version", version);
    this.ledger.logEvent("claude.version", { from: last ?? null, to: version, session: this.sessionId ?? null }, "supervisor");
    if (last) this.alert("claudeCodeUpdated", `Claude Code moved from ${last} to ${version}. New sessions use it; running workers keep the version they started with.`);
  }

  /**
   * The plugin changed on disk (an \`orchid update\` that touched only plugin/, say): reload it into
   * the running session once it is idle. A busy session refuses and is asked again on the next
   * tick; a reload that would cost the prompt cache waits for the next clear (pluginReload "idle").
   */
  async reloadPluginIfChanged(): Promise<void> {
    const dir = this.pluginDir();
    const session = this.session;
    if (!dir || !session || this.reloadingPlugin || this._state !== "running" || this.turnActive) return;
    const print = pluginFingerprint(dir);
    if (print === this.pluginPrint) return;
    const mode = this.options.config.updates?.pluginReload ?? "idle";
    if (mode === "next-session" || !session.reloadPlugins) {
      if (!this.pluginHeldNoted) this.ledger.logEvent("plugin.changed", { applies: "next session" }, "supervisor");
      this.pluginHeldNoted = true;
      return;
    }
    this.reloadingPlugin = true;
    try {
      const r = await session.reloadPlugins({ refuseIfBusy: true, holdOnCacheImpact: mode === "idle" });
      if (r.held) {
        if (!this.pluginHeldNoted) this.ledger.logEvent("plugin.changed", { applies: "next clear", why: "reloading now would change the tool list and cost the prompt cache" }, "supervisor");
        this.pluginHeldNoted = true;
        return;
      }
      this.pluginPrint = print;
      this.ledger.logEvent("plugin.reloaded", { dir }, "supervisor");
      trace(this.ledger, "supervisorTimer", "reloaded Orchid's plugin into the running orchestrator");
    } catch (err) {
      // Busy: a turn or a worker started meanwhile. Try again on the next tick.
      if ((err as { errorCode?: string }).errorCode !== "reload_plugins_busy") this.ledger.logEvent("plugin.reload_failed", { error: (err as Error).message }, "supervisor");
    } finally {
      this.reloadingPlugin = false;
    }
  }

  /**
   * A safe moment to restart Orchid for an update: no orchestrator turn running and no worker
   * queued, running or blocked. Running workers' sessions end when Orchid stops, so a
   * restart before then would kill them mid-task.
   */
  atRestartBoundary(): { ok: boolean; reason?: string } {
    if (this._state === "clearing") return { ok: false, reason: "the orchestrator is being cleared" };
    if (this.turnActive) return { ok: false, reason: "the orchestrator is mid-turn" };
    const busy = this.ledger.listAgents().filter((a) => a.status === "queued" || a.status === "running" || a.status === "blocked");
    if (busy.length) return { ok: false, reason: `${busy.length} worker(s) still at work (${busy.map((a) => a.id).join(", ")})` };
    return { ok: true };
  }

  /** Checkpoint the orchestrator and stop, for a restart onto a new Orchid version. */
  async checkpointForRestart(): Promise<void> {
    const session = this.session;
    if (session && this.sessionId && this._state === "running") {
      this.setState("clearing");
      await this.checkpointNow(session, "update");
    }
    await this.stop();
  }

  private readonly preferenceNotice = (line: string) => this.alertOnce("preferences:" + line, "preferences", line);

  /** Only the authenticated owner's own words, at receipt. No relay, queued note or tool result. */
  captureOwnerPreference(caller: Actor, words: string): string | undefined {
    if (!this.ledger.isOpen) return;
    try {
      const saved = recordPreference(this.options.project, caller, words, { ownEnv: this.ownEnv(), preferenceNotice: this.preferenceNotice });
      if (saved) return `${preferenceSaved(saved)} No confirmation needed.`;
    } catch (e) {
      this.alert("preferences", e instanceof PreferenceProblem ? e.message : "Orchid could not save that preference. Please try again.");
      return "No preference saved. The owner was notified.";
    }
  }

  /**
   * `owner` controls who gets the reply. For relays the caller passes the original words separately,
   * or null for a synthetic or restored message. The queued text is never parsed on delivery.
   */
  sendFromHuman(text: string, owner = false, ownerWords: string | null = text): HumanTicket {
    let started!: () => void;
    let done!: (r: TurnResult) => void;
    const ticket = {
      started: new Promise<void>((r) => (started = r)),
      done: new Promise<TurnResult>((r) => (done = r)),
    };
    const withPreference = (body: string, words: string | null) => {
      const result = owner && words && this.captureOwnerPreference(OWNER, words);
      return result ? `[Orchid: ${result}]\n${body}` : body;
    };
    const msg: Pending = { text: withPreference(text, ownerWords), owner, started, done };
    if (owner && this.ledger.isOpen) {
      // The owner is here: what earlier turns failed on is tried again after this.
      this.unheard = undefined;
      this.ledger.setSetting(UNHEARD_TOLD_KEY, undefined);
    }
    const now = this._state === "running" && !this.turnActive && !!this.session;
    if (now) this.deliver(msg);
    else this.outbox.push(msg);
    const edit = (t: string, words: string | null = t) => {
      if (!this.outbox.includes(msg)) return false;
      msg.text = withPreference(t, words);
      return true;
    };
    return { queued: !now, ...ticket, edit };
  }

  /**
   * Tell an idle orchestrator what the owner decided since it was last told, and what Orchid sent in
   * turns that failed, which wakes it. Called by
   * the daemon every few seconds, at each turn's end, and by the idle timer. Returns whether it sent.
   */
  relayDecisions(): boolean {
    if (this._state !== "running" || this.turnActive || !this.session || !actorRuns(this.ledger, this.options.config, "supervisorTimer")) return false;
    // A notice of Idle that failed may be out of date by now: a newer one goes instead.
    if (this.unsent.length) this.noticeIdle();
    if (this.turnActive) return true;
    const decisions = this.takeDecisions();
    const again = this.resendWaits() ? [] : this.unsent;
    if (decisions === undefined && !again.length) return false;
    const text = [...again, ...(again.length ? ["(Sent again, because the turn failed. If you already acted on any of it, do not repeat it.)"] : []), ...(decisions ? [decisions] : [])].join("\n\n");
    this.sendFromHuman(text);
    this.sent = undefined;
    this.resent = again.length;
    if (!this.turnActive) {
      // The API budget stopped it: it goes in a later session, and not from the outbox too.
      this.resent = 0;
      this.outbox = this.outbox.filter((m) => m.text !== text);
      this.decisionsRead = undefined;
    }
    return true;
  }

  /** A turn failed, and it is too early to send again what it carried, or Idle is on (the owner's or working hours'). */
  private resendWaits(): boolean {
    const idle = idleState(this.ledger)?.by;
    return !!this.unheard && (this.now() < this.unheard.at || (idle !== undefined && idle !== ROADMAP_DONE));
  }

  /** The message for what the owner decided and the orchestrator has not read, now being sent. */
  private takeDecisions(): string | undefined {
    const { ledger } = this;
    const since = Number(ledger.getSetting(DELIVERED_KEY) ?? "0");
    const look = (from = since) => ownerDecisions(ledger, this.options.config.hookCommand, from, this.now());
    if (this.decisionsRead) return undefined;
    if (this.unheard) {
      // Their turn failed: again when due, or at once with something new.
      if (look(this.unheard.last).text) this.unheard = undefined;
      else if (this.resendWaits()) return undefined;
    }
    let found = look();
    if (found.text && this.options.checkOwner) {
      // The watch puts back what the owner did not decide first, so nothing forged is relayed.
      try {
        this.options.checkOwner();
      } catch (err) {
        this.timerFailed("owner watch", err);
        return undefined;
      }
      found = look();
    }
    if (!found.text) {
      if (found.last > since) ledger.setSetting(DELIVERED_KEY, String(found.last));
      return undefined;
    }
    this.decisionsRead = { last: found.last, draft: found.draft };
    for (const q of found.answered) {
      if (tellingActs(q)) consumeAnswer(ledger, q);
      trace(ledger, "supervisorTimer", `passed your answer to #${q.id} to the orchestrator`, { to: "ledger" });
    }
    return found.text;
  }

  /** Whether the orchestrator has read, or is reading, the owner's answer to this question. */
  heardAnswer(id: number): boolean {
    const told = this.ledger.eventsSince(0, "question.answered").filter((e) => e.payload.id === id).at(-1);
    return !!told && told.id <= Math.max(Number(this.ledger.getSetting(DELIVERED_KEY) ?? "0"), this.decisionsRead?.last ?? 0);
  }

  /**
   * A turn ended. What Orchid started it with (the owner's decisions, a worker's result) was heard,
   * or is sent again: a few times with longer waits, then the owner is told once. Decisions an
   * interrupt or a usage limit cut off go again at once. A checkpoint's turn carries nothing, so it
   * never counts. Returns whether the failure needs no alert of its own: it follows one already told.
   */
  private sentTurnEnded(end: Extract<SessionEvent, { type: "turn_end" }>): boolean {
    const { ledger, decisionsRead: read, sent, resent } = this;
    if (end.ok && !end.rateLimited) {
      if (read) ledger.setSetting(DELIVERED_KEY, String(read.last));
      if (read?.draft) ledger.setSetting(DRAFT_NOTICE_KEY, new Date(this.now()).toISOString());
      this.unsent.splice(0, resent);
      if (read || resent) this.unheard = undefined;
      // Turns work again, so what still waits is due. `tries` and the owner's alert stay: failing again neither loops nor repeats it.
      if (this.unheard) this.unheard.at = this.now();
      else if (ledger.getSetting(UNHEARD_TOLD_KEY) !== undefined) ledger.setSetting(UNHEARD_TOLD_KEY, undefined);
    }
    this.decisionsRead = this.sent = undefined;
    this.resent = 0;
    if (end.ok || end.rateLimited || this.interrupting || !(read || sent || resent)) return false;
    if (sent) this.unsent.push(sent);
    // Something else failed while a resend waits: it joins that one.
    if (this.unheard && !read && !resent) return true;
    const tries = this.unheard?.tries ?? 0;
    const wait = RESEND_MS[tries];
    const cursor = ledger.getSetting(DELIVERED_KEY) ?? "0";
    this.unheard = { last: read?.last ?? Number(cursor), tries: tries + 1, at: this.now() + (wait ?? Infinity) };
    // Once, over restarts too (a restart tries again).
    if (wait === undefined && ledger.getSetting(UNHEARD_TOLD_KEY) !== cursor) {
      ledger.setSetting(UNHEARD_TOLD_KEY, cursor);
      const how = this.options.terminal ? "stop Orchid and start it again" : "write to the orchestrator";
      this.alert("turnsKeepFailing", `The orchestrator's turn failed ${tries + 1} times (${(end.error ?? "unknown error").slice(0, 300)}), so it has not read what it needs to carry on${read ? ", your decision included. The decision is kept" : ""}. To try again, ${how}.`);
    }
    return tries > 0;
  }

  /**
   * Tell the orchestrator when Idle turns on or off, once per change. Its context stays; a fresh
   * session reads the same from its prompt instead.
   */
  noticeIdle(): void {
    const idle = idleState(this.ledger);
    // Told per variant: the owner's Idle replacing a working-hours one is a change too (#415).
    const variant = idle?.by ?? null;
    if (this.idleTold === undefined || this.idleTold === variant || !this.session) return;
    const reassess = this.idleTold === HOURS ? "\nReassess current work against the roadmap, its Done when criteria and required release scope before continuing." : "";
    this.idleTold = variant;
    const cmd = this.options.config.hookCommand;
    const tell = (t: string) => {
      this.unsent = this.unsent.filter((x) => x !== this.idleNotice);
      this.idleNotice = t;
      this.sendFromHuman(t);
    };
    const hold = "Start no development: Orchid refuses new streams, workers and task starts, and holds landing, releases, sweeps and scheduled development jobs. Running work finishes.";
    const lift = idleLiftText(!this.options.terminal, cmd);
    const file = `When the owner asks for work, file it with \`${cmd} task add\` (it goes to the inbox) and say it waits until ${lift}.`;
    if (idle?.by === ROADMAP_DONE) return void tell(`Orchid: Maintenance is on. ${roadmapDoneBrief(cmd, !this.options.terminal)}`);
    if (idle?.by === HOURS) {
      const st = idleStatus(this.ledger, this.options.config);
      const landing = this.options.config.idle?.hours?.landing ? " Already-approved work still lands through Orchid's auto-land." : "";
      return void tell(`Orchid: Idle is on outside working hours, until working hours start${st.untilText ? ` at ${st.untilText}` : ""}, or ${lift}. Keep answering the owner, with the context you have. ${hold}${landing} ${file}`);
    }
    tell(
      idle
        ? `Orchid: Idle is on (turned on by ${idle.by}). Keep answering the owner, with the context you have. ${hold} ${file}`
        : `Orchid: Idle is off; development continues. Check \`${cmd} status\` and the inbox items filed while idle, then carry on.${reassess}`,
    );
  }

  /** How many messages wait ahead of a new one. */
  get queueLength(): number {
    return this.outbox.length;
  }

  /** Ask for a clear at the next turn boundary (Discord /clear). */
  requestClear(): void {
    this.pendingClear = "manual";
    void this.decide();
  }

  /** Only Discord can try a usage limit early; a restart waits for the reset too. */
  private tryNow(what: string): string {
    return this.options.terminal ? "" : ` Send /orchid resume to ${what}.`;
  }

  /**
   * The owner's `orchid pause|resume` changed the stored pause (#120): follow it, once per change,
   * as /orchid pause and /orchid resume would.
   */
  async noticePause(): Promise<void> {
    if (this.pauseSeen === undefined) return;
    return this.serial(async () => {
      const paused = isPaused(this.ledger);
      if (paused === this.pauseSeen) return;
      if (paused) await this.pauseNow();
      else await this.resumeNow();
    });
  }

  /** Pause and resume run one at a time, so a resume never overtakes the pause it lifts. */
  private pauseChain: Promise<void> = Promise.resolve();
  private serial(run: () => Promise<void>): Promise<void> {
    const next = this.pauseChain.then(run, run);
    this.pauseChain = next.catch(() => {});
    return next;
  }

  /**
   * The owner's pause: all Claude use stops (#120). As at the usage limit, running work is marked
   * paused, a checkpoint saved and the session closed, its workers with it; Orchid's actors hold
   * (actorHeld) until the owner resumes. No timer resumes it.
   */
  pause(): Promise<void> {
    return this.serial(() => {
      this.ownerSets(true, !isPaused(this.ledger));
      return this.pauseNow();
    });
  }

  resume(): Promise<void> {
    return this.serial(() => {
      this.ownerSets(false, isPaused(this.ledger) || !!this.limit || this._state !== "running");
      return this.resumeNow();
    });
  }

  /**
   * The owner's word on the pause. Written only when it changes something: each write is one decision of
   * theirs (src/measure/decisions.ts). One that changes nothing is still theirs, so the watch
   * (src/authority/watch.ts) never takes back a row someone else wrote just before. A pause or resume
   * Orchid only follows says nothing here.
   */
  private ownerSets(on: boolean, changes: boolean): void {
    if (changes) setPaused(this.ledger, on);
    else noteOwnerWrite(this.ledger.file, `setting:${PAUSED_KEY}`);
  }

  private async pauseNow(): Promise<void> {
    this.pauseSeen = true;
    this.stopLimitTimer();
    const work = this.runningWork();
    this.setState("paused");
    // Already stopped: the usage limit holds its own work; otherwise hold what still shows running.
    if (!this.session) {
      if (!this.limit) this.holdWork(work);
      return;
    }
    if (work.pausedTasks.length || work.pausedAgents.length) this.ledger.setSetting(PAUSED_WORK_KEY, JSON.stringify(work));
    await this.stopWork(work, "The owner paused Orchid. Nothing runs until they resume.", () =>
      this.ledger.logEvent("orchid.paused", { ...work }, "supervisor"),
    );
  }

  private async resumeNow(): Promise<void> {
    const wasPaused = this._state === "paused";
    this.pauseSeen = false;
    if (this.limit?.kind === "budget") {
      // The owner may have raised the budget: read it again. Still over: stay stopped, and the reply says why.
      try {
        this.apiBudget = loadConfig(this.options.project.paths.root).apiBudget;
      } catch {
        // A config that does not load keeps the budget Orchid has.
      }
      const over = this.overBudget();
      if (over) {
        this.setBudgetOver(over);
        this.saveLimit(false);
        this.setState("limited");
        if (wasPaused) {
          this.startLimitTimer();
          this.alert("pauseLifted", `Pause lifted. ${this.budgetReason}`);
        }
        return;
      }
      this.answer(() => this.resumeFromLimit("manual"));
      return;
    }
    if (this.limit) {
      // Lifting a pause during a usage limit that still holds goes back to waiting for the reset.
      if (wasPaused && this.limit.resumeAt > this.now()) {
        this.setState("limited");
        this.startLimitTimer();
        this.alert("pauseLifted", `Pause lifted. The usage limit still holds, so Orchid waits for the reset: resuming at ${formatResetTime(this.limit.resumeAt)}.${this.tryNow("try sooner")}`);
        return;
      }
      this.answer(() => this.resumeFromLimit("manual"));
      return;
    }
    const work = takePausedWork(this.ledger);
    if (work) {
      this.answer(() => this.resumeAfterPause(work));
      return;
    }
    if (this._state === "halted" || !this.session) {
      this.crashTimes = [];
      this.answer(() => this.launch("startup"));
      return;
    }
    this.setState("running");
    if (!this.turnActive) this.sendFromHuman(`Orchid: resumed. Check \`${this.options.config.hookCommand} status\`, then carry on.`);
  }

  /**
   * The subscription's usage limit stopped the orchestrator. Save where things stand,
   * mark running work paused, end the session, and wait for the reset. Claude Code would
   * only fail every turn until then, so there is nothing to gain from keeping it open.
   */
  private async enterLimit(info: UsageLimitInfo): Promise<void> {
    const session = this.session;
    if (this.limit || !session || !this.sessionId) return;
    const now = this.now();
    const attempts = info.resetsAt ? 0 : (this.lastLimitAttempts ?? 0) + 1;
    const margin = this.options.limitMarginMs ?? 2 * 60_000;
    const resumeAt =
      info.resetsAt && info.resetsAt > now
        ? info.resetsAt + margin
        : now + LIMIT_BACKOFF_MS[Math.min(Math.max(attempts, 1), LIMIT_BACKOFF_MS.length) - 1]!;

    const work = this.runningWork();
    const { pausedTasks, pausedAgents } = work;
    this.limit = { resumeAt, window: info.window, resetsAt: info.resetsAt, attempts, pausedTasks, pausedAgents };
    this.setState("limited");

    await this.stopWork(
      work,
      `Usage limit reached${info.window ? ` (${windowName(info.window)})` : ""}. Orchid paused the work and will resume at ${new Date(resumeAt).toISOString()}.`,
      () => this.ledger.logEvent("usage.limited", { window: info.window ?? null, resetsAt: info.resetsAt ?? null, resumeAt, pausedTasks, pausedAgents }, "supervisor"),
      "limit",
    );

    const weekly = info.window?.startsWith("seven_day") ?? false;
    if (weekly) {
      const q = this.ledger.askQuestion({
        agent_id: ORCHID_SUPERVISOR_ASKER,
        text: `The weekly usage limit is reached. Orchid will resume at ${formatResetTime(resumeAt)}. Wait, or resume now?`,
        options: [WAIT_FOR_RESET, RESUME_NOW],
        recommend: WAIT_FOR_RESET,
        why: "Resuming now fails again until the limit resets.",
      });
      this.limit.questionId = q.id;
    }
    this.saveLimit();
    const tasks = pausedTasks.length ? ` Paused ${pausedTasks.length} task(s): ${pausedTasks.join(", ")}.` : "";
    const when = info.resetsAt ? `Resuming at ${formatResetTime(resumeAt)}.` : `Claude Code gave no reset time; trying again at ${formatResetTime(resumeAt)}.`;
    this.alert("usageLimitReached", `Usage limit reached${info.window ? ` (${windowName(info.window)})` : ""}.${tasks} ${when}${this.tryNow("try sooner")}`);
    this.startLimitTimer();
  }

  /**
   * The API budget is reached (#142): stop as at the usage limit (stopWork), until the next month
   * or the owner raises the budget. One alert, never repeated by a restart, and no question. The
   * account's shared limit is not set: the budget belongs to this project's config.
   */
  private async enterBudget(over: BudgetOver): Promise<void> {
    if (this.limit) return;
    const resumeAt = nextMonthStart(this.now());
    const work = this.runningWork();
    const { pausedTasks, pausedAgents } = work;
    this.limit = { kind: "budget", ...over, resumeAt, attempts: 0, pausedTasks, pausedAgents };
    this.setState("limited");
    const record = () => this.ledger.logEvent("usage.limited", { kind: "budget", ...over, resumeAt, pausedTasks, pausedAgents }, "supervisor");
    if (this.session) {
      await this.stopWork(work, `${this.budgetText(this.limit)}`, record, "limit");
    } else {
      // Workers run in sessions of their own (#106): with no orchestrator session they still stop here.
      if (this.workers.list().length) await this.workers.stopAll();
      this.ledger.transaction(() => {
        for (const id of pausedTasks) this.ledger.updateTask(id, { status: "paused" });
        for (const id of pausedAgents) this.ledger.updateAgent(id, { status: "paused" }, "supervisor");
        record();
      });
    }
    this.saveLimit(false);
    const told = over.cause ? `cause:${over.cause}` : !over.budget ? `${over.scope}:unset` : `${over.scope}:${over.period}:${over.budget}`;
    if (this.ledger.getSetting(BUDGET_KEY) !== told) {
      this.ledger.setSetting(BUDGET_KEY, told);
      this.alert("budgetStop", this.budgetText(this.limit));
    }
    this.startLimitTimer();
  }

  /**
   * The owner's one notice for a cause in the machine (#500): one Orchid question per cause, keyed by
   * its subject, so a second task it holds adds nothing. Asked again only when no question of it is
   * open or waiting to be acted on: after a re-check that failed or ended without a verdict, or an
   * answer other than "Fixed, check again", a dismissal or an expiry. The question is the notice on
   * every surface: Discord shows its card, and without Discord the daemon prints it in the terminal
   * with how to answer, as it does every question (src/daemon.ts tellOwner, #495).
   */
  private envNotice(hold: EnvHold): void {
    if (hold.checking) return;
    const asked = hold.question !== undefined ? this.ledger.getQuestion(hold.question) : undefined;
    if (asked?.status === "open" || (asked?.status === "answered" && !asked.acted_at)) return;
    // Everything the owner needs is in the one question (#503): the cause, since when, its own fix
    // (an update for Orchid's own bug, the doctor check for the machine), and what answering does.
    // Only Orchid's own words (own`...`) may quote the doctor check; the note and Claude Code's error
    // are plain parts, checked on their own and left out if they ask the owner to run a command.
    const text: QuestionPart[] = [
      ...(hold.note ? [hold.note, own` `] : asked ? [own`Still held. `] : []),
      own`Workers can't start: the `,
      envCauseText(hold.cause),
      own` (since `,
      sinceText(hold.since),
      own`).`,
      ...(hold.said ? [own` Claude Code said: `, hold.said] : []),
      own` Orchid holds `,
      hold.tasks.join(", ") || "worker starts",
      own` with their worktrees and notes, and starts no worker until it is fixed. To fix it: `,
      ...envFixParts(hold, this.options.config.hookCommand, true),
      own`. Once fixed, answer "`,
      CHECK_AGAIN,
      own`": Orchid starts one worker to check, then the rest.`,
    ];
    const q = this.ledger.askQuestion({ agent_id: envTag(hold.cause), subject: envTag(hold.cause), text, options: [CHECK_AGAIN], recommend: CHECK_AGAIN, why: "Press it once it is fixed: a check that still fails holds the work again." });
    setHoldQuestion(this.ledger, hold.cause, q.id);
  }

  /** A re-check's probe ended without a verdict (#500): its task is held again and the owner asked again, once. */
  private envUnresolved(agent: string | undefined, why: string): void {
    for (const hold of probeUnresolved(this.ledger, agent, why)) this.envNotice(hold);
    this.options.project.snapshot();
  }

  /**
   * Keep every hold whole on each tick (#500): a probe that is no longer running (lost in a restart,
   * its start abandoned) has no verdict, and a hold that is not being checked always has its question open.
   */
  private envTick(): void {
    const running = new Set(this.workers.list().map((w) => w.agent));
    for (const h of envHolds(this.ledger)) {
      if (h.checking?.agent && !running.has(h.checking.agent)) this.envUnresolved(h.checking.agent, `${h.checking.agent} stopped before any command ran`);
    }
    for (const h of envHolds(this.ledger)) this.envNotice(h);
  }

  /**
   * Re-check every open hold (#500): on supervise start, and when the owner answers "Fixed, check
   * again". The probe is the next worker start, let through alone (envStartProblem): no command can be
   * run in Claude Code's sandbox before a session starts. Returns what the orchestrator is told.
   */
  private startEnvCheck(by: "start" | "owner"): string | undefined {
    const checks = startEnvCheck(this.ledger, by);
    if (!checks.length) return undefined;
    const lines = checks.map(({ hold, task }) => {
      const who = by === "owner" ? "The owner says it is fixed" : "Orchid restarted";
      const start = task ? `start one worker for ${task} now` : "start one worker for your next task";
      return `Orchid: ${hold.tasks.join(", ")} wait because the ${envCauseText(hold.cause)}. ${who}, so Orchid checks: ${start}. It is the only worker let start until its first command runs; if that works, the rest come back ready.`;
    });
    return lines.join("\n");
  }

  /** A worker's command ran in its sandbox: if it was a re-check's probe, the hold is over (#500). */
  private envProbeRan(agent: string): void {
    for (const cause of probePassed(this.ledger, agent)) {
      const hold = clearEnvHold(this.ledger, cause, `${agent}'s first command ran`);
      if (!hold) continue;
      const back = hold.tasks.filter((t) => this.ledger.getTask(t)?.status === "paused");
      // Back where they were: ready, in the same worktree and branch, nothing charged to the retry budget.
      this.resumeWork({ pausedTasks: back, pausedAgents: [] }, "", () => undefined);
      if (hold.question !== undefined && this.ledger.getQuestion(hold.question)?.status === "open") this.ledger.cancelQuestion(hold.question);
      this.alert("holdResolved", `Resolved: ${envResolvedText(cause)} (${agent}'s first command ran). ${hold.tasks.join(", ")} ${hold.tasks.length === 1 ? "is" : "are"} back in line.`);
      this.options.project.snapshot();
      // Heal steps that waited for the hold run now, as they would have (healOne).
      const messages: string[] = [];
      for (const d of takeDeferredHeal(this.ledger)) {
        const a = this.ledger.getAgent(d.agent);
        if (a && !this.healStale(a)) this.healOne(a, d.status, messages);
      }
      for (const m of messages) this.sendFromHuman(m);
      if (back.length) this.sendFromHuman(`Orchid: ${envResolvedText(cause)}. ${back.join(", ")} ${back.length === 1 ? "is" : "are"} ready again and come${back.length === 1 ? "s" : ""} first, in the same worktree; check it for uncommitted work and its NOTES.md before you dispatch.`);
    }
  }

  /** The tasks and agents running now. */
  private runningWork(): PausedWork {
    return {
      pausedTasks: this.ledger.listTasks().filter((t) => t.status === "running").map((t) => t.id),
      pausedAgents: this.ledger.listAgents().filter((a) => a.status === "running").map((a) => a.id),
    };
  }

  /**
   * Stop all Claude use, for the usage limit and the owner's pause: close the session (its workers
   * end with it), mark the running work paused, and save a checkpoint for the next session.
   */
  private async stopWork(work: PausedWork, note: string, record: () => void, end: "limit" | "stop" = "stop"): Promise<void> {
    const session = this.session;
    const from = this.sessionId;
    this.session = undefined;
    this.turnActive = false;
    // Workers in sessions of their own stop too; their agents are in `work` and marked paused below.
    await this.workers.stopAll();
    let usage = this.lastUsage;
    if (session) {
      this.intentionalClose.add(session);
      usage = (await session.contextUsage().catch(() => undefined)) ?? this.lastUsage;
      session.close();
    }
    const { pausedTasks, pausedAgents } = work;
    this.ledger.transaction(() => {
      for (const id of pausedTasks) this.ledger.updateTask(id, { status: "paused" });
      for (const id of pausedAgents) this.ledger.updateAgent(id, { status: "paused" }, "supervisor");
      if (from) {
        this.ledger.addCheckpoint({
          source: "auto",
          session_id: from,
          note:
            note +
            (pausedTasks.length ? ` Interrupted tasks: ${pausedTasks.join(", ")}.` : "") +
            (this.lastText ? ` The orchestrator's last message was:\n\n${this.lastText.slice(-2000)}` : ""),
          next_steps: pausedTasks.length ? [`Pick up the interrupted tasks first: ${pausedTasks.join(", ")}`] : [],
        });
        this.endRecordedSession(from, end, usage);
      }
      record();
    });
  }

  /** Put stopped work back: its tasks ready again, its agents abandoned (their processes ended with the session). */
  private resumeWork(work: PausedWork, why: string, record: () => void): void {
    this.ledger.transaction(() => {
      for (const id of work.pausedTasks) {
        if (this.ledger.getTask(id)?.status === "paused") this.ledger.updateTask(id, { status: "ready" });
      }
      for (const id of work.pausedAgents) {
        if (this.ledger.getAgent(id)?.status === "paused") this.ledger.updateAgent(id, { status: "abandoned", last_summary: why }, "supervisor");
      }
      record();
    });
  }

  /** Paused with no session to close: mark what still shows running paused, for the resume to pick up. */
  private holdWork(work: PausedWork): void {
    if (!work.pausedTasks.length && !work.pausedAgents.length) return;
    this.ledger.transaction(() => {
      for (const id of work.pausedTasks) this.ledger.updateTask(id, { status: "paused" });
      for (const id of work.pausedAgents) this.ledger.updateAgent(id, { status: "paused" }, "supervisor");
      const held = takePausedWork(this.ledger);
      const all = { pausedTasks: [...new Set([...(held?.pausedTasks ?? []), ...work.pausedTasks])], pausedAgents: [...new Set([...(held?.pausedAgents ?? []), ...work.pausedAgents])] };
      this.ledger.setSetting(PAUSED_WORK_KEY, JSON.stringify(all));
    });
  }

  /** Start a fresh orchestrator after the owner's pause, the interrupted tasks first. */
  private resumeAfterPause(work: PausedWork): void {
    this.crashTimes = [];
    this.resumeWork(work, "Interrupted by the owner's pause.", () => this.ledger.logEvent("orchid.resumed", { tasks: work.pausedTasks }, "supervisor"));
    const first = work.pausedTasks.length
      ? `Orchid resumed you after the owner's pause. These tasks were interrupted and come first: ${work.pausedTasks.join(", ")}. Their worktrees may hold uncommitted work; check them before you dispatch again. Your state is in the system prompt.`
      : undefined;
    // A cause in the machine still holds work after the pause (#500): check it again, with one worker.
    this.launch("startup", [first, this.startEnvCheck("start")].filter(Boolean).join("\n\n") || undefined);
  }

  private lastLimitAttempts?: number;

  /** `account`: the subscription's limit is the account's; an API budget stop is this project's alone. */
  private saveLimit(account = true): void {
    this.ledger.setSetting(LIMIT_KEY, this.limit ? JSON.stringify(this.limit) : undefined);
    if (account) this.account?.setLimit(this.limit?.resumeAt);
  }

  private startLimitTimer(): void {
    this.stopLimitTimer();
    // A stopped supervisor starts no timer: a late event must not outlive stop() (#178).
    if (this._state === "stopped") return;
    this.limitTimer = everyTick("supervisor limit", () => this.checkLimit(), this.options.limitCheckMs ?? 60_000, { live: () => this.ledger.isOpen, onError: (err) => this.timerFailed("limit", err) });
  }

  private stopLimitTimer(): void {
    this.limitTimer?.stop();
    this.limitTimer = undefined;
  }

  /** While limited: resume when the reset time passes, or when the human chose to resume now. */
  private checkLimit(): void {
    const limit = this.limit;
    if (!limit || this._state !== "limited") return;
    if (limit.questionId !== undefined) {
      const q = consumeAnswer(this.ledger, limit.questionId);
      if (q?.status === "answered" && q.answer === RESUME_NOW) {
        this.resumeFromLimit("manual");
        return;
      }
    }
    if (this.now() >= limit.resumeAt && actorRuns(this.ledger, this.options.config, "usageLimit")) this.resumeFromLimit("reset");
  }

  /** Leave the limited state and start a fresh orchestrator, interrupted tasks first. */
  private resumeFromLimit(why: "reset" | "manual"): void {
    const limit = this.limit;
    if (!limit) return;
    const budget = limit.kind === "budget";
    const stop = budget ? "the API budget stop" : "the usage limit";
    if (budget) this.ledger.setSetting(BUDGET_KEY, undefined);
    // A pause the timer has not seen yet wins: the limit's work waits for the owner's resume (#120).
    if (isPaused(this.ledger)) {
      this.stopLimitTimer();
      this.limit = undefined;
      this.saveLimit(!budget);
      if (limit.questionId !== undefined && this.ledger.getQuestion(limit.questionId)?.status === "open") this.ledger.cancelQuestion(limit.questionId);
      this.holdWork({ pausedTasks: limit.pausedTasks, pausedAgents: limit.pausedAgents });
      this.pauseSeen = true;
      this.setState("paused");
      this.alert("limitOverButPaused", `${budget ? "The API budget stop" : "The usage limit"} is over, but Orchid is paused: nothing runs until ${this.options.terminal ? "you stop Orchid, run `orchid resume`, and start it again" : "you send /orchid resume"}, and the interrupted tasks come first then.`);
      return;
    }
    this.stopLimitTimer();
    this.lastLimitAttempts = limit.attempts;
    this.limit = undefined;
    this.saveLimit(!budget);
    if (limit.questionId !== undefined && this.ledger.getQuestion(limit.questionId)?.status === "open") {
      this.ledger.cancelQuestion(limit.questionId);
    }
    this.resumeWork(limit, `Interrupted by ${stop}.`, () => this.ledger.logEvent("usage.resumed", { why, tasks: limit.pausedTasks, ...(budget ? { kind: "budget" } : {}) }, "supervisor"));
    if (why === "reset") trace(this.ledger, "usageLimit", `resumed after ${budget ? "a new month's API budget" : "the usage limit reset"}`);
    this.crashTimes = [];
    const after = budget ? "a stop for the API budget" : "a usage limit";
    const first = limit.pausedTasks.length
      ? `Orchid resumed you after ${after}. These tasks were interrupted and come first: ${limit.pausedTasks.join(", ")}. Their worktrees may hold uncommitted work; check them before you dispatch again. Your state is in the system prompt.`
      : `Orchid resumed you after ${after}. Your state is in the system prompt; continue from the last checkpoint's next steps.`;
    this.launch("limit", [first, this.startEnvCheck("start")].filter(Boolean).join("\n\n"));
    // A halt (claude version, no sandbox) or a new budget stop said why instead.
    if (this._state === "halted" || this.limit) return;
    const how = budget ? (why === "manual" ? " (budget raised)" : " (a new month)") : why === "manual" ? " (asked to resume now)" : "";
    this.alert("resumed", `Resumed after ${stop}${how}: ${limit.pausedTasks.length} paused task(s) first.`);
  }

  /**
   * An orchestrator waiting on an answer goes quiet. Once a question has been open for
   * `questionReminderMinutes` while the orchestrator is idle, remind the owner, once per question,
   * when the work it holds warrants a ping (reminderPings); the rest wait in Waiting on you.
   */
  private remindOpenQuestions(): void {
    const minutes = this.options.config.questionReminderMinutes;
    if (!minutes || this._state !== "running" || this.turnActive) return;
    const cutoff = this.now() - minutes * 60_000;
    for (const q of this.ledger.listQuestions("open")) {
      if (this.reminded.has(q.id) || q.agent_id === ORCHID_SUPERVISOR_ASKER || Date.parse(q.created_at) > cutoff) continue;
      // Weighed on every look, not once: a question whose work becomes urgent later still pings.
      const taskId = questionTaskId(q, (a) => this.ledger.getAgent(a)?.task_id);
      if (!reminderPings(q, taskId ? this.ledger.getTask(taskId) : undefined)) continue;
      this.reminded.add(q.id);
      // Once per question across restarts. Discord turns it into an edit of "Waiting on you" and one ping, not an alert.
      if (this.ledger.listEvents({ kind: "question.reminded", limit: 10_000 }).some((e) => e.payload.id === q.id)) continue;
      this.ledger.logEvent("question.reminded", { id: q.id, minutes }, "supervisor");
    }
  }

  /**
   * Whether a heal step put off during a hold is stale by now (#500): its task has moved on to another
   * agent (its owner, a live agent on it, or a later implementer), so a fresh agent would trample it.
   */
  private healStale(agent: Agent): boolean {
    const task = agent.task_id ? this.ledger.getTask(agent.task_id) : undefined;
    if (!task) return false;
    const live = new Set(this.workers.list().map((w) => w.agent));
    const others = this.ledger.listAgents().filter((a) => a.id !== agent.id && a.task_id === task.id);
    // Someone works the task now: never pause it under them.
    if (others.some((a) => live.has(a.id) || a.status === "running")) return true;
    // Still its owner, and no one works it: the step runs, or the task would sit stuck under a failed agent.
    if (task.owner_agent === agent.id || !task.owner_agent) {
      // Only a later implementer that actually ran took it over; one registered and refused (queued, no session) did not.
      return others.some((a) => a.kind === "implementer" && a.started_at > agent.started_at && (!!a.session_id || a.status !== "queued"));
    }
    return true;
  }

  /** One worker that stalled or failed: a fresh agent for its task (up to the budget) or the owner asked. Returns whether to interrupt the turn. */
  private healOne(agent: Agent, status: string, messages: string[]): boolean {
    const { ledger } = this;
    const config = this.options.config;
    const outcome = healAfterFailure(ledger, config, agent, status);
    if (outcome.action === "respawn") {
      if (agent.stream_id) noteStream(this.options.project.paths.dir, agent.stream_id, `${agent.id} ${status} on ${outcome.taskId}; handed to a fresh agent (attempt ${outcome.attempt + 1} of ${outcome.budget + 1}).`, new Date(this.now()).toISOString());
      messages.push(
        `Orchid: worker ${agent.id} ${status} on ${outcome.taskId}${agent.stream_id ? ` in stream ${agent.stream_id}` : ""}. ` +
          `Start a fresh agent for it in the same worktree (attempt ${outcome.attempt + 1} of ${outcome.budget + 1}): ask \`${config.hookCommand} next\`. ` +
          "Point it at the stream's NOTES.md and HANDOFF.md and the task's plan, and have it check the worktree for uncommitted work first.",
      );
      this.alert("workerRetry", `Worker ${agent.id} ${status} on ${outcome.taskId}; a fresh agent takes over (attempt ${outcome.attempt + 1} of ${outcome.budget + 1}).`);
      return status === "stalled";
    }
    // Nothing to restart (a reviewer with no task, or a task already done): the orchestrator may be waiting for it.
    if (outcome.action === "none" && !endedByEnvironment(ledger, agent)) messages.push(`Orchid: worker ${agent.id} ${status}${agent.task_id ? ` on ${agent.task_id}` : ""}, and Orchid starts no fresh agent for it. ${agent.last_summary ?? ""} Check what it left, then carry on.`);
    if (outcome.action === "escalate") {
      // The owner's one notice is the question's card in #inbox (#285 F6); no alert repeats it.
      messages.push(`Orchid: ${outcome.taskId} is paused after ${outcome.attempts} failed attempts; the owner is asked (question #${outcome.questionId}). Work on something else.`);
    }
    return false;
  }

  /**
   * Stream self-healing. Marks running workers with no tool call for `stallMinutes` as
   * stalled, then, for every worker that stalled or failed since the last look, hands its
   * task to a fresh agent (up to the retry budget) or escalates it to the owner. Also passes
   * on handoff requests from stream agents past their compaction allowance.
   */
  private async healStreams(): Promise<void> {
    if (this._state !== "running" || !this.session) return;
    const { ledger } = this;
    const config = this.options.config;
    const now = this.now();
    const silent: string[] = [];
    if (config.stallMinutes > 0) {
      for (const a of ledger.listAgents()) {
        if (a.role !== "worker" || a.status !== "running") continue;
        const beat = Date.parse(ledger.getSetting(`heartbeat:${a.id}`) ?? a.updated_at);
        if (now - beat >= config.stallMinutes * 60_000) {
          // Its session is open, so it is silent, not gone: the orchestrator is told once and judges (#615).
          if (this.workers.get(a.id)) {
            const is = workerStatuses(ledger).find((w) => w.agent.id === a.id);
            if (this.silentTold.get(a.id) === beat || is?.state !== "working") continue;
            // A reviewer's review waits for its answer whatever it looked at since (task-review.ts).
            if (a.kind === "reviewer" && reviewersWaitFor(ledger, (x) => x.id === a.id).length) continue;
            this.silentTold.set(a.id, beat);
            silent.push(
              `Orchid: worker ${a.id} has started nothing new for ${config.stallMinutes}+ minutes${is.detail && is.detail !== "starting" ? ` (last: ${is.detail})` : ""}. It may be running a long command, so leave it unless you know it is stuck. ` +
                `\`${config.hookCommand} agent update ${a.id} --status abandoned\` ends it, and Orchid offers its task again.`,
            );
            continue;
          }
          ledger.updateAgent(a.id, { status: "stalled", last_summary: `No tool call for ${config.stallMinutes}+ minutes.` }, "supervisor");
          // The handoff that follows has its own alert; this records who marked it.
          trace(ledger, "supervisorTimer", `marked ${a.id} stalled: no tool call for ${config.stallMinutes}+ minutes`, { to: "ledger" });
        }
      }
    }

    for (const a of await this.workers.stopAbandoned()) silent.push(`Orchid: worker ${a.id} is closed.${a.task_id ? ` \`${config.hookCommand} next\` offers ${a.task_id} again.` : ""}`);
    if (!ledger.isOpen) return;

    const cursor = Number(ledger.getSetting("heal.lastEvent") ?? "0");
    const events = ledger.eventsSince(cursor);
    const messages: string[] = silent;
    let interrupt = false;
    for (const e of events) {
      if (e.kind === "agent.updated") {
        const to = (e.payload.to ?? {}) as { status?: string };
        if (to.status !== "stalled" && to.status !== "failed") continue;
        const agent = ledger.getAgent(String(e.payload.id));
        if (!agent || agent.role !== "worker") continue;
        // A fresh agent is new development: in Idle the task waits, and resuming picks it up.
        // When the roadmap is done, a fix task still gets one. A finished task gets none in any case: where
        // its merge waits for the orchestrator to read this (#710), it is told now.
        const readNow = () => ledger.getTask(agent.task_id ?? "")?.status === "done" && landsLocally(this.options.project.paths.root, config);
        if (workerStartHeld(ledger, agent.task_id, checking(ledger, agent.id, agent.task_id)) && !readNow()) {
          trace(ledger, "supervisorTimer", `${agent.id} ${to.status}${agent.task_id ? ` on ${agent.task_id}` : ""}; no fresh agent while Orchid is idle`);
          continue;
        }
        // A cause in the machine holds every start (#500). A probe that stalled or failed has no verdict;
        // any other agent's heal step waits for the hold to clear, and runs then (envProbeRan).
        if (envHolds(ledger).length) {
          if (envHolds(ledger).some((h) => h.checking?.agent === agent.id)) this.envUnresolved(agent.id, `${agent.id} ${to.status} before any command ran`);
          else deferHeal(ledger, agent.id, to.status);
          trace(ledger, "supervisorTimer", `${agent.id} ${to.status}${agent.task_id ? ` on ${agent.task_id}` : ""}; its heal step waits while a cause in the machine holds worker starts`);
          continue;
        }
        interrupt = this.healOne(agent, to.status, messages) || interrupt;
      } else if (e.kind === "question.answered") {
        // What the owner decides reaches the orchestrator through relayDecisions.
        const q = ledger.getQuestion(Number(e.payload.id));
        // The owner's answer to a cause's question is Orchid's to act on (#500), not the orchestrator's.
        if (q && ENV_CAUSES.some((c) => q.agent_id === envTag(c)) && q.status === "answered" && !q.acted_at) {
          const used = consumeAnswer(ledger, q);
          if (used?.status === "answered" && isCheckAgain(used.answer)) {
            const first = this.startEnvCheck("owner");
            if (first) messages.push(first);
          }
          // Any other answer leaves the work held: envTick asks again, so the hold always has an open question.
        }
      } else if (e.kind === "handoff.requested") {
        if (e.payload.issue) {
          messages.push(issueHandoff(ledger, e.payload, config.hookCommand));
          continue;
        }
        messages.push(
          `Orchid: worker ${String(e.payload.agent)} in stream ${String(e.payload.stream ?? "?")} has compacted ${String(e.payload.compactions)} times, past its allowance. ` +
            "When it returns, do not send it more work: start a fresh agent for the stream's next step, pointed at HANDOFF.md.",
        );
      }
    }
    if (events.length) ledger.setSetting("heal.lastEvent", String(events.at(-1)!.id));
    if (!messages.length) return;
    // A stalled worker holds the orchestrator's turn; stop it so the message gets through.
    if (interrupt && this.turnActive && this.session) await this.interruptTurn(this.session);
    for (const m of messages) this.sendFromHuman(m);
  }

  /** A timer's failure that is not a closed ledger: alerted once per timer; the timer keeps running. */
  private timerFailed(timer: string, err: unknown): void {
    this.alertOnce(`${timer}-timer`, "timerFailed", `Orchid's ${timer} timer failed and keeps running: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** Clear every recurring timer; stop() calls it first, before anyone closes the ledger. */
  private stopTimers(): void {
    this.stopLimitTimer();
    this.idleTimer?.stop();
    this.backupTimer?.stop();
    this.idleTimer = undefined;
    this.backupTimer = undefined;
  }

  async stop(): Promise<void> {
    const session = this.session;
    this.stopTimers();
    this.setState("stopped");
    await this.workers.stopAll();
    this.current?.done({ ok: false, stopped: true });
    this.current = undefined;
    if (session && this.sessionId) {
      this.intentionalClose.add(session);
      session.close();
      const usage = (await session.contextUsage().catch(() => undefined)) ?? this.lastUsage;
      // Closed already (a shutdown out of order, a test's teardown): nothing to record it in.
      if (this.ledger.isOpen) this.endRecordedSession(this.sessionId, "stop", usage);
    }
    this.session = undefined;
  }
}

export { writeOrchidShim } from "./session-env.js";


function windowName(window?: string): string {
  switch (window) {
    case "five_hour":
      return "5-hour";
    case "seven_day":
      return "weekly";
    case "seven_day_opus":
      return "weekly Opus";
    case "seven_day_sonnet":
      return "weekly Sonnet";
    case undefined:
      return "usage";
    default:
      return window.replace(/_/g, " ");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
