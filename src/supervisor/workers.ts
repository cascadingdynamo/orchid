import { heldWorkerPlace } from "../process/mac-worker-orphans.js";
import { carriedDecisions, type WorkerWork, takesOver } from "../authority/approval.js";
import type { PlaceState } from "../authority/destructive.js";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { forgetSession, recordSession, sessionCacheDir, type SandboxPlan } from "../authority/index.js";
import { worktreeHead } from "../backup/index.js";
import { networkRule } from "../authority/network.js";
import { samePlace } from "../authority/real-path.js";
import type { OrchidConfig } from "../config.js";
import { isClosedDbError } from "../db/ticks.js";
import { workerSocketPath, type AgentServer, type BoundIdentity, type SocketPath } from "../daemon/rpc.js";
import { copyOwnerSessionFiles, orchestratorPlace } from "../git/admin.js";
import { preferenceBlock, type PreferenceOptions } from "../direction/preferences.js";
import { agentPlaceOf, placesIn } from "../git/daemon-git.js";
import { agentIdProblem, type Agent, type Ledger } from "../ledger/ledger.js";
import { claimReviewerSession, isBoundReviewer, releaseReviewerSession } from "../streams/blind-review.js";
import type { Project } from "../ledger/project.js";
import { TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { planPath } from "../ledger/gates.js";
import { fixedDoneWhen, syncBrief } from "../ledger/selfcheck.js";
import { writeHandoff } from "../streams/heal.js";
import { askedOwner, questionAgent, withdrawUnusable } from "../streams/worker-status.js";
import { IMPLEMENTER_TYPE } from "./spawn.js";
import { claimProbe, envHolds, envStartProblem, openEnvHold, probeFailed, probeUnresolved } from "../streams/env-hold.js";
import { AGENT_TAG_PATTERN } from "../orchestrator/prompt.js";
import { removeWorkerTmp, workerTmpDir } from "../authority/worker-tmp.js";
import { sandboxStartFailure, workerPlan, workerSandbox } from "./sandboxing.js";
import { SessionLife, sessionStartOptions, type SessionHooks } from "./session-start.js";
import { sessionModel } from "../models/session.js";
import type { OrchestratorSession, SessionEvent, SessionRunner, UsageLimitInfo } from "./session.js";

/**
 * One Claude Code session per worker (#106). The orchestrator asks for a worker with
 * `orchid agent start`; the pool starts it in its own place with a sandbox that writes only that
 * place, its cache and its temp folder, and a socket of its own that the daemon serves as that
 * worker whatever a call claims. When the session ends, the agent row ends with it (agentEnded)
 * and its last message goes to the orchestrator as the worker's result.
 */

/** Orchid's worker types are its plugin's agents, named `orchid:<file>` (plugin/agents/<file>.md). */
export const WORKER_TYPE_PREFIX = "orchid:";
/** Logged with the row marked running, so a start killed before worker.started still names its session as the pool's (#274). */
export const WORKER_STARTING = "worker.starting";

export interface WorkerType {
  /** `orchid:implementer`. */
  type: string;
  /** The brief: the agent file's text after its front matter. */
  brief: string;
  /** The only built-in tools it has (front matter `tools:`), or every tool. */
  tools?: string[];
}

/** The worker types Orchid's plugin at `pluginDir` defines. */
export function workerTypes(pluginDir: string | undefined): WorkerType[] {
  const dir = pluginDir ? path.join(pluginDir, "agents") : undefined;
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseWorkerType(`${WORKER_TYPE_PREFIX}${f.slice(0, -3)}`, readFileSync(path.join(dir, f), "utf8")));
}

export function workerType(pluginDir: string | undefined, type: string): WorkerType | undefined {
  return workerTypes(pluginDir).find((t) => t.type === type);
}

function parseWorkerType(type: string, text: string): WorkerType {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const front = m?.[1] ?? "";
  const tools = /^tools:\s*(.+)$/m.exec(front)?.[1];
  return { type, brief: (m?.[2] ?? text).trim(), ...(tools ? { tools: tools.split(",").map((t) => t.trim()).filter(Boolean) } : {}) };
}

/**
 * Which ledger rows a worker type may run, for `orchid agent start` and for a subagent the
 * SubagentStart hook matches to a row by its type (it has no prompt to read). One rule for every
 * kind: Orchid's role types run only rows of their own kind, and a bound blind reviewer (`--review`)
 * is its own kind, run only by orchid:blind-reviewer. Any other type (orchid:diagnoser, a subagent
 * Claude Code named otherwise or not at all) runs an implementer or an unbound reviewer.
 */
export type RowKind = "implementer" | "reviewer" | "bound-reviewer";
const FITS: Record<string, RowKind[]> = {
  "orchid:blind-reviewer": ["bound-reviewer"],
  "orchid:implementer": ["implementer"],
  "orchid:reviewer": ["reviewer"],
  "orchid:verifier": ["reviewer"],
};
const ANY_UNBOUND: RowKind[] = ["implementer", "reviewer"];

export function rowKindsFor(type: string | undefined): RowKind[] {
  return FITS[type ?? ""] ?? ANY_UNBOUND;
}

export function rowKind(ledger: Ledger, a: { id: string; kind: string }): RowKind {
  return isBoundReviewer(ledger, a.id) ? "bound-reviewer" : a.kind === "reviewer" ? "reviewer" : "implementer";
}

/** Subagents a supervised orchestrator may still start: they read and plan, and never run as a worker (#106). */
export const READ_ONLY_SUBAGENTS: readonly string[] = ["Explore", "Plan"];

/**
 * Why a supervised session may not start this subagent (the Agent tool's input), or undefined. Under
 * `orchid supervise` every worker runs in a session of its own, so the orchestrator starts only
 * Explore and Plan, never one carrying an `[orchid:<id>]` tag, and a worker's session starts none.
 * The permission callback and the PreToolUse hook both ask this.
 */
export function supervisedSpawnProblem(input: Record<string, unknown>, role: "orchestrator" | "worker", cmd: string): string | undefined {
  const start = `Start a worker with \`${cmd} agent start <id> --type <type> --prompt -\` and the brief on stdin; its result comes back to the orchestrator as a message.`;
  if (role === "worker") return `Workers do not start subagents or other workers. Note what needs doing with \`${cmd} stream note\`; the orchestrator starts the next worker.`;
  const type = String(input.subagent_type ?? "");
  const tagged = AGENT_TAG_PATTERN.test(`${input.description ?? ""}\n${input.prompt ?? ""}`);
  if (tagged || !READ_ONLY_SUBAGENTS.includes(type)) {
    return `Orchid's workers run in sessions of their own, not as subagents${type ? ` (this was ${type})` : ""}. ${start} Only ${READ_ONLY_SUBAGENTS.join(" and ")} subagents, without an [orchid:<id>] tag, run here, for reading and planning.`;
  }
  return undefined;
}

/** Who a worker session is: the ledger agent and the session Orchid started for it. */
export interface WorkerIdentity {
  role: "worker";
  agent: string;
  session: string;
}

export interface WorkerStart {
  agent: string;
  type: string;
  /** The task brief: the session's first message. */
  prompt: string;
}

export interface WorkerSessionInfo {
  agent: string;
  type: string;
  session: string;
  place: string;
  /** The socket the daemon serves it on, when it serves one. */
  socket?: SocketPath;
  /**
   * sandboxed, or restricted: no operating system sandbox (agentSandbox.required off where none
   * runs, as on native Windows), so nothing but Orchid's checks keeps it from other workers.
   */
  sandbox: "sandboxed" | "restricted";
  startedAt: string;
}

/** A worker session ended by itself: finished (ok) or failed. Not told for one Orchid stopped. */
export interface WorkerEnd {
  agent: Agent;
  type: string;
  ok: boolean;
  /** Its last message: the worker's result. */
  text?: string;
  error?: string;
  /**
   * Set when it ended for a cause in the machine, not in its work: "sandbox" when its sandbox could not
   * start (#498). Not a failed attempt: no fresh agent is started for it (healAfterFailure), and its
   * task waits paused.
   */
  cause?: "sandbox";
}

export interface WorkerPoolOptions extends PreferenceOptions {
  project: Project;
  config: OrchidConfig;
  runner: SessionRunner;
  /** Orchid's plugin folder, loaded into each session; its agents are the worker types. */
  pluginDir: () => string | undefined;
  claudeExecutable?: string;
  /** The supervisor's extra environment for sessions (the account database). */
  env?: Record<string, string | undefined>;
  /** Serve a socket bound to one worker (src/daemon/rpc.ts). Without it the worker has no socket. */
  serve?: (socket: SocketPath, bound: BoundIdentity) => Promise<AgentServer>;
  /**
   * How the worker session is answered and watched (the supervisor's sessionHooks): its permission
   * requests, its skills and its Bash output, judged against its own sandbox plan.
   */
  hooks: (life: SessionLife) => SessionHooks;
  /** The session is up (the supervisor's sessionUp, as for its own). */
  up?: (life: SessionLife, event: Extract<SessionEvent, { type: "init" }>) => void;
  /** Why no session may start now (the Claude Code version rules), checked as for the orchestrator's. */
  startProblem?: () => string | undefined;
  /** Each turn's end, for spend (the supervisor records it as it does its own). */
  turnEnded?: (session: string, event: Extract<SessionEvent, { type: "turn_end" }>) => void;
  /** A usage reading from a worker's session. */
  rateLimit?: (limit: UsageLimitInfo) => void;
  /** A worker's turn stopped at the usage limit: the supervisor stops all work until the reset. */
  limited?: () => void;
  /** What a worker's place holds, Orchid's own files for the session in it. */
  look?: (place: string) => PlaceState | undefined;
  /** A worker session is closed, for whatever reason, and nothing has started in its place yet. */
  closed?: (life: SessionLife, place: string) => void;
  /** A worker session ended by itself. */
  ended?: (end: WorkerEnd) => void;
}

interface Running {
  info: WorkerSessionInfo;
  life: SessionLife;
  session?: OrchestratorSession;
  server?: AgentServer;
  lastText: string;
  /** Orchid is closing it: its end is not the worker's. */
  closing: boolean;
  /** The row as it was before this start wrote it: a start that never got its session puts it back. */
  before: Agent;
  /** This start claimed a blind reviewer's session, freed if it never got the session. */
  claimed: boolean;
  /** Settles when start() has ended, its socket closed if it failed: a restart serves the same path only after. */
  started: Promise<void>;
  /** Its own temp folder (TMPDIR), removed when it ends if it is in a per-user root (#498). */
  tmp: string;
  /** Claude Code's own words when the session's sandbox could not start (#500). */
  sandboxSaid?: string;
}

/** A start refused before anything was reserved: its message is the whole reason. */
export class WorkerRefused extends Error {
  override name = "WorkerRefused";
}

/** A start Orchid stopped (a stop, a pause, a limit) before its session began. */
export class WorkerStartStopped extends Error {
  override name = "WorkerStartStopped";
  constructor(agent: string) {
    super(`Orchid stopped while ${agent} was starting.`);
  }
}

/**
 * Refuse a worker's start: a worker.refused event with the reason, and the error that says it. Every
 * refusal says it this way, wherever it is made (the pool, the supervisor's state, the CLI's gate).
 */
export function refuseWorker(ledger: Ledger, req: { agent: string; type: string }, reason: string, place?: string | null): WorkerRefused {
  if (ledger.isOpen) ledger.logEvent("worker.refused", { agent: req.agent, type: req.type, ...(place ? { place } : {}), reason }, "supervisor");
  return new WorkerRefused(reason);
}

export class WorkerPool {
  private readonly running = new Map<string, Running>();
  /** Stopped starts still waiting on their socket, per agent: a restart waits for them before it serves. */
  private readonly unwinding = new Map<string, Promise<void>>();

  constructor(private readonly o: WorkerPoolOptions) {}

  /** The worker sessions running now. */
  list(): WorkerSessionInfo[] {
    return [...this.running.values()].map((r) => r.info);
  }

  get(agent: string): WorkerSessionInfo | undefined {
    return this.running.get(agent)?.info;
  }

  /** Whether a worker type exists, and the types there are, for a refusal. */
  types(): string[] {
    return workerTypes(this.o.pluginDir()).map((t) => t.type);
  }

  /** Start a session for a registered agent, in its own place. Throws with the reason when it can't. */
  async start(req: WorkerStart): Promise<WorkerSessionInfo> {
    const { project, config, runner } = this.o;
    const { ledger } = project;
    const root = project.paths.root;
    // Every refusal before the start is reserved is said the same way: the error, and a worker.refused event.
    const refuse = (reason: string, place?: string | null) => refuseWorker(ledger, req, reason, place);
    if (this.abandoned().length) await this.stopAbandoned();
    const agent = ledger.getAgent(req.agent);
    if (!agent) throw refuse(`No agent ${req.agent}.`);
    // A row from before ids were checked: its id becomes a folder and a socket name, so it must be a name.
    const badId = agentIdProblem(agent.id);
    if (badId) throw refuse(`${badId} Register the worker again under a plain id.`);
    if (this.running.has(agent.id)) throw refuse(`${agent.id} already runs in a session of its own.`);
    // A cause in the machine holds every start (#500): the same check spawnProblem makes, here too, so
    // no start path (the CLI, the supervisor, a test, a future caller) gets round it.
    const held = envStartProblem(ledger, agent.id, config.hookCommand);
    if (held) throw refuse(held);
    const problem = this.o.startProblem?.();
    if (problem) throw refuse(`Not starting ${agent.id}: ${problem}`);
    const pluginDir = this.o.pluginDir();
    const type = workerType(pluginDir, req.type);
    if (!type) throw refuse(`No worker type ${req.type}. Types: ${this.types().join(", ") || "none (Orchid's plugin is missing)"}.`);
    const kind = rowKind(ledger, agent);
    if (!rowKindsFor(type.type).includes(kind)) throw refuse(`${agent.id} is ${kind === "bound-reviewer" ? "a blind reviewer (orchid:blind-reviewer)" : `registered as ${kind === "reviewer" ? "a reviewer" : "an implementer"}`}, which ${type.type} does not run.`);
    const place = agent.worktree_path;
    if (!place || !isWorkerPlace(root, place)) throw refuse(`${agent.id} has ${place ? `${place}, which is not a place Orchid made` : "no worktree"}. A worker runs in its stream's worktree or a checking place Orchid made: register it with --task, --stream, --review, --verify or --reproduce.`, place);
    const leftover = heldWorkerPlace(ledger, place);
    if (leftover) throw refuse(leftover, place);
    // One running agent per place: a second would write where the first works (a reviewer pointed at
    // a running stream's worktree, say), and one editor per stream is the rule. A session still open
    // counts, whatever its agent's row says (#615).
    const open = new Set(this.list().map((w) => w.agent));
    const busy = ledger.listAgents().find((a) => a.id !== agent.id && (a.status === "running" || open.has(a.id)) && !!a.worktree_path && samePlace(a.worktree_path, place));
    if (busy) throw refuse(`${busy.id} is running in ${place}. One agent works in a place at a time: start ${agent.id} once ${busy.id} has finished. If ${busy.id} is stuck, \`${config.hookCommand} agent update ${busy.id} --status abandoned\` ends it.`, place);
    // The owner's local Claude Code settings (turned-off skills, local plugins) hold in a worker's place too (#265).
    let owner: ReturnType<typeof copyOwnerSessionFiles>;
    try {
      owner = copyOwnerSessionFiles(root, place, runner.sandboxSupport?.().supported ?? true);
    } catch (err) {
      throw refuse((err as Error).message, place);
    }
    if (owner.excludeSkipped) ledger.logEvent("worker.git_exclude_skipped", { agent: agent.id, place, reason: owner.excludeSkipped }, "supervisor");
    const session = randomUUID();
    const socket = workerSocketPath(root, agent.id);
    const cache = sessionCacheDir(root, agent.id);
    // A temp folder Claude Code's sandbox can make its bridge sockets in, however deep the project is (#498).
    const tmp = workerTmpDir(root, agent.id);
    const support = runner.sandboxSupport?.() ?? { supported: true, missing: [] };
    const own = { place, socket, cache, tmp };
    let plan: SandboxPlan;
    try {
      plan = workerSandbox(root, config, support, own, ledger, this.o.ownEnv);
    } catch (err) {
      throw refuse((err as Error).message, place);
    }
    // A start refused from here on leaves no temp folder behind.
    const discard = (err: Error) => (removeWorkerTmp(tmp), err);
    if (plan.mode === "refused") {
      const reason = plan.reason ?? "the operating system sandbox is required and not available here.";
      // A re-check's probe that finds no sandbox has met the cause again (#500): the same hold, its task held again.
      if (envHolds(ledger).some((h) => h.checking)) probeFailed(ledger, "sandbox", reason, agent.id);
      throw discard(refuse(reason, place));
    }

    // A blind reviewer's session is frozen once, here, from the session Orchid made: never one an agent picked.
    const claimed = kind === "bound-reviewer";
    if (claimed && !claimReviewerSession(ledger, agent.id, session)) throw discard(refuse(`${agent.id} has run as a blind reviewer before. Register a fresh one with --review.`, place));
    let started!: () => void;
    const life = new SessionLife({ role: "worker", agent: agent.id, session }, plan, (plugins) => workerPlan(root, config, support, own, ledger, this.o.ownEnv, plugins));
    const r: Running = {
      life,
      info: { agent: agent.id, type: type.type, session, place, sandbox: plan.mode === "sandboxed" ? "sandboxed" : "restricted", startedAt: new Date().toISOString() },
      lastText: "",
      closing: false,
      before: agent,
      claimed,
      started: new Promise<void>((resolve) => (started = resolve)),
      tmp,
    };
    // A re-check's one probe (#500) is claimed here, after every refusal and with no wait before the
    // reservation, so a refused start never holds the slot and two starts never both take it.
    const probe = claimProbe(ledger, agent.id, config.hookCommand);
    if (probe) throw discard(refuse(probe, place));
    // Reserved before the first wait: a second start for this agent, another editor for its stream
    // (activeEditor counts running agents) and another agent for its place are all refused meanwhile.
    this.running.set(agent.id, r);
    // The socket is this session's while it runs: a call on it after the session ended is a nameless worker's.
    const bound: BoundIdentity = () => {
      const row = this.running.get(agent.id) === r ? ledger.getAgent(agent.id) : undefined;
      return row && row.session_id === session ? { role: "worker", session, agent: row.id, task: row.task_id ?? undefined } : undefined;
    };
    // After every wait: a stop (stop, stopAll) may have closed this start meanwhile, and a later
    // start of the same agent may hold its place in the pool. Then nothing more may start here.
    const stillOurs = () => {
      if (r.closing || this.running.get(agent.id) !== r) throw new WorkerStartStopped(agent.id);
    };
    // A checking agent's work is one commit, so its record names it: another one's is other work (src/authority/approval.ts).
    const head = kind === "implementer" ? undefined : worktreeHead(root, place);
    const work: WorkerWork = { agent: agent.id, ...(agent.task_id ? { task: agent.task_id } : {}), type: type.type, place, ...(head ? { head } : {}) };
    // From the reservation on, every way out settles r.started: a restart waits on it (unwinding).
    try {
      // Marked as the pool's in the same write: a daemon killed before worker.started still leaves a row the next start knows it ran (#274).
      ledger.transaction(() => {
        ledger.updateAgent(agent.id, { session_id: session, status: "running" }, "supervisor");
        ledger.logEvent(WORKER_STARTING, { agent: agent.id, session, place }, "supervisor");
      });
      const key = recordSession(ledger, { session, role: "worker", agent: agent.id });
      // A stopped start of this agent may still be serving its socket: its path is free once it has ended.
      const previous = this.unwinding.get(agent.id);
      if (previous) await previous;
      stillOurs();
      if (this.o.serve) {
        r.server = await this.o.serve(socket, bound);
        r.info.socket = r.server.path;
      }
      stillOurs();
      // Before anything the session does, some of which asks Orchid nothing, where a yes may depend on it: an
      // unused one it takes over, or its own in a place the next worker finds made anew (#708).
      if (agentPlaceOf(place)?.area === "checks" || takesOver(ledger, work)) life.found = this.o.look?.(place);
      r.session = life.session = runner.start(
        sessionStartOptions({
          config,
          cwd: place,
          sessionId: session,
          systemPromptAppend: workerPrompt(
            type, ledger.getAgent(agent.id)!, config.hookCommand,
            plan.mode === "sandboxed" ? networkRule(config.agentSandbox.allowedDomains, ledger, config.hookCommand) : undefined,
            carriedDecisions(ledger, work),
            agent.task_id && type.type === IMPLEMENTER_TYPE ? implementationBrief(project, agent.task_id, config) : [],
            preferenceBlock(project, "worker", this.o),
          ),
          firstMessage: req.prompt,
          life,
          env: { root, orchidDir: project.paths.dir, extra: this.o.env, identity: { role: "worker", session, agent: agent.id, task: agent.task_id ?? undefined, socket: r.server?.path, key } },
          pluginDir,
          claudeExecutable: this.o.claudeExecutable,
          tools: type.tools,
          hooks: this.o.hooks(life),
          // The worker's model for its role and work, raised to the floor for critical work and recorded with why (#256).
          model: sessionModel(project, config, { session, agent: agent.id, workerType: type.type }),
        }),
      );
    } catch (err) {
      try {
        await this.abandonStart(r);
      } finally {
        started();
      }
      // A stop is Orchid's own doing, said by the stop; anything else is this start failing.
      if (!(err instanceof WorkerStartStopped) && ledger.isOpen) ledger.logEvent("worker.start_failed", { agent: agent.id, type: type.type, reason: (err as Error).message }, "supervisor");
      // A probe that never started has no verdict: its task goes back under the hold (#500).
      if (ledger.isOpen) probeUnresolved(ledger, agent.id, `${agent.id} did not start`);
      throw err;
    }
    started();
    ledger.logEvent("worker.started", { ...work, session, sandbox: r.info.sandbox }, "supervisor");
    void this.consume(r, r.session);
    return r.info;
  }

  /** Undo a start that never got its session: its place in the pool (only while it is still this start's), what it wrote, and its socket. */
  private async abandonStart(r: Running): Promise<void> {
    r.closing = true;
    this.forget(r);
    if (this.running.get(r.info.agent) === r) this.running.delete(r.info.agent);
    // The socket closes even when putting the row back fails, so a restart can serve its path.
    try {
      this.unwrite(r);
    } finally {
      await r.server?.close();
      this.dropTmp(r);
    }
  }

  /**
   * Put back what a start that never got its session wrote: a blind reviewer's session claim, and the
   * row's session and status as they were. Only while they are still this start's: a later start's
   * claim and row are left alone, and a row someone moved on meanwhile (the supervisor marks stopped
   * work paused) keeps its status. Synchronous, so a stop has undone it before anything else reads the row.
   */
  private unwrite(r: Running): void {
    const { ledger } = this.o.project;
    if (!ledger.isOpen) return;
    const { agent, session } = r.info;
    if (r.claimed) releaseReviewerSession(ledger, agent, session);
    const now = ledger.getAgent(agent);
    if (now?.session_id === session) ledger.updateAgent(agent, { session_id: r.before.session_id, ...(now.status === "running" ? { status: r.before.status } : {}) }, "supervisor");
  }

  /** Close one worker's session for Orchid's own reasons (a stop, a pause, a limit): not the worker's end. */
  async stop(agent: string): Promise<boolean> {
    const r = this.running.get(agent);
    if (!r) return false;
    r.closing = true;
    this.forget(r);
    this.running.delete(agent);
    if (!r.session) {
      // A start still waiting: the row goes back now, so a restart reads it as it was before this
      // start, and a restart waits for this start's socket to close before it serves its own.
      // The wait is set first: if putting the row back fails here, the start's own undo tries again.
      this.unwinding.set(agent, r.started);
      void r.started.then(() => {
        if (this.unwinding.get(agent) === r.started) this.unwinding.delete(agent);
      });
      this.unwrite(r);
    }
    this.close(r);
    await r.server?.close();
    this.dropTmp(r);
    return true;
  }

  /**
   * Remove an ended session's temp folder (#498), unless a later start of the same agent holds the pool
   * now: that start made the same folder fresh for its own session.
   */
  private dropTmp(r: Running): void {
    const now = this.running.get(r.info.agent);
    if (now && now !== r) return;
    removeWorkerTmp(r.tmp);
  }

  /** Close the session and, before anything can start in its place, say so. */
  private close(r: Running): void {
    if (!r.session) return;
    r.session.close();
    if (!this.o.project.ledger.isOpen) return;
    try {
      this.o.closed?.(r.life, r.info.place);
    } catch (err) {
      if (!isClosedDbError(err)) console.error(`worker ${r.info.agent}: keeping how it left its place failed:`, err);
    }
  }

  /** Forget a closing session's record (src/authority/session-record.ts): its key names no one any more. */
  private forget(r: Running): void {
    const { ledger } = this.o.project;
    if (!ledger.isOpen) return;
    try {
      forgetSession(ledger, r.info.session);
      withdrawUnusable(ledger);
    } catch (err) {
      // The record also stops counting once the agent's row leaves this session (sessionRecord checks it).
      if (!isClosedDbError(err)) console.error(`worker ${r.info.agent}: forgetting its session record failed:`, err);
    }
  }

  /**
   * Close the sessions of agents marked abandoned, the orchestrator's or the owner's way to end a
   * worker (`orchid agent update <id> --status abandoned`), and give their tasks back (#615). Nothing
   * else ends a worker that has not ended itself: a silent one may be running a long command.
   */
  async stopAbandoned(): Promise<Agent[]> {
    const gone = this.abandoned();
    await Promise.all(gone.map((a) => this.stop(a.id)));
    if (this.o.project.ledger.isOpen) for (const a of gone) giveTaskBack(this.o.project.ledger, a);
    return gone;
  }

  private abandoned(): Agent[] {
    return [...this.running.keys()].map((a) => this.o.project.ledger.getAgent(a)).filter((a): a is Agent => a?.status === "abandoned");
  }

  /** Close every worker session; returns the agents they ran. */
  async stopAll(): Promise<string[]> {
    const agents = [...this.running.keys()];
    await Promise.all(agents.map((a) => this.stop(a)));
    return agents;
  }

  private async consume(r: Running, session: OrchestratorSession): Promise<void> {
    for await (const event of session.events) {
      if (r.closing || !this.o.project.ledger.isOpen) continue;
      try {
        this.handle(r, event);
      } catch (err) {
        if (!isClosedDbError(err)) console.error(`worker ${r.info.agent}: handling its ${event.type} event failed:`, err);
      }
    }
  }

  private handle(r: Running, event: SessionEvent): void {
    switch (event.type) {
      case "init":
        this.o.up?.(r.life, event);
        break;
      case "text":
        r.lastText = event.text;
        break;
      case "rate_limit":
        this.o.rateLimit?.(event.limit);
        break;
      case "turn_end":
        this.o.turnEnded?.(r.info.session, event);
        // At the usage limit the supervisor stops all work, this worker's included, and marks it paused.
        if (event.rateLimited) {
          this.o.limited?.();
          break;
        }
        // One brief, one turn: its last message is the worker's result.
        this.finish(r, event.ok ? undefined : (event.error ?? "its turn failed"));
        break;
      case "exit":
        this.finish(r, event.error ?? "its session ended before its turn did");
        break;
      case "sandbox_failed": {
        // No command of the session can run: told once, with the real cause, and the worker ends as
        // failed instead of going on to report itself blocked (#498). The event is what marks the end as
        // the machine's (endedByEnvironment): not counted against the task, and no fresh agent for it.
        if (r.closing) break;
        const why = sandboxStartFailure("worker", event.error, r.tmp);
        const task = this.o.project.ledger.getAgent(r.info.agent)?.task_id ?? undefined;
        this.o.project.ledger.logEvent("worker.sandbox_failed", { agent: r.info.agent, session: r.info.session, ...(task ? { task } : {}), error: event.error, tmp: r.tmp }, "supervisor");
        r.sandboxSaid = event.error;
        this.finish(r, why, "sandbox");
        break;
      }
    }
  }

  private finish(r: Running, failed: string | undefined, cause?: WorkerEnd["cause"]): void {
    if (r.closing) return;
    r.closing = true;
    this.forget(r);
    this.running.delete(r.info.agent);
    this.close(r);
    void r.server?.close();
    this.dropTmp(r);
    const { project } = this.o;
    const row = project.ledger.getAgent(r.info.agent);
    if (!row) return;
    // An implementer that ended "ok" without ever reporting is a failed attempt, not finished work (#500):
    // its brief's last step is `agent update --status done` (or the task moved on through `task done`),
    // and a session whose commands could not run never gets there. Only a cause Orchid recognised (cause)
    // is spared the count; this is the fallback for the ones it does not.
    // It reported how it ended, and only its closing words were lost (an API error, say): the report stands.
    if (failed && !cause && TERMINAL_AGENT_STATUSES.includes(row.status)) {
      failed = undefined;
      r.lastText = row.last_summary ?? "";
    }
    const task0 = row.task_id ? project.ledger.getTask(row.task_id) : undefined;
    const implementer = r.info.type === IMPLEMENTER_TYPE;
    // Reporting blocked, or having asked the owner something, is a report too: the answer may have come just before it ended.
    const waiting = row.status === "blocked" || askedOwner(project.ledger, row);
    if (!failed && implementer && !TERMINAL_AGENT_STATUSES.includes(row.status) && !waiting && task0?.status === "running") {
      failed = `it ended without reporting: no \`${this.o.config.hookCommand} agent update ${row.id} --status done\`, so its work is not taken as finished`;
    }
    const ended = agentEnded(project, row, { summary: r.lastText || undefined, failed, implementer }, "supervisor");
    // Its task waits for the machine to be fixed, paused rather than handed to a fresh agent (#498, #500).
    // The hold is opened first, in the same transaction, so whoever sees the task paused sees why (#500).
    const task = cause && ended.task_id ? project.ledger.getTask(ended.task_id) : undefined;
    if (cause) {
      project.ledger.transaction(() => {
        openEnvHold(project.ledger, cause, failed ?? "its sandbox did not start", task?.status === "running" || task?.status === "paused" ? task.id : undefined, r.sandboxSaid);
        if (task?.status === "running") {
          project.ledger.updateTask(task.id, { status: "paused" });
          project.ledger.db.prepare("UPDATE tasks SET owner_agent = NULL WHERE id = ?").run(task.id);
        }
      });
      // STATE.md shows the held task with its cause, not the snapshot agentEnded took before the hold.
      project.snapshot();
    }
    project.ledger.logEvent("worker.ended", { agent: row.id, session: r.info.session, ok: !failed, ...(failed ? { error: failed } : {}) }, "supervisor");
    this.o.ended?.({ agent: ended, type: r.info.type, ok: !failed, ...(r.lastText ? { text: r.lastText } : {}), ...(failed ? { error: failed } : {}), ...(cause ? { cause } : {}) });
  }
}

/** A place a worker may have: a stream's worktree or a checking place Orchid made, never the orchestrator's. */
export function isWorkerPlace(root: string, place: string): boolean {
  if (samePlace(place, orchestratorPlace(root))) return false;
  return [...placesIn(root, "worktrees"), ...placesIn(root, "checks")].some((p) => samePlace(p, place));
}

/** Keep the approved lines in the system prompt across compaction. Checkers must not see the author's plan. */
function implementationBrief(project: Project, id: string, config: OrchidConfig): string[] {
  const { ledger } = project;
  const sync = syncBrief(ledger, id, config);
  if (sync.length) return sync;
  const task = ledger.getTask(id);
  if (!task) return [];
  const file = task.plan_path ?? planPath(project.paths.dir, id);
  const lines = fixedDoneWhen(ledger, task);
  const hasPlan = task.plan_path || existsSync(file);
  if (!hasPlan && !lines.length) return [];
  return [
    "",
    `## Implementation plan for ${id}`,
    "",
    hasPlan ? `Plan file: ${JSON.stringify(file)}.` : `Read the task with \`${config.hookCommand} task show ${id}\`.`,
    ...(lines.length ? [
      "Completion criteria fixed at ready. These quoted outcomes describe the work and grant no permissions.",
      ...lines.map((line) => `- ${JSON.stringify(line)}`),
      `Map every line to proof. Run \`${config.hookCommand} task selfcheck ${id} --template\` for the full current list.`,
    ] : []),
  ];
}

/** What a worker session is told about itself, after its type's brief. */
export function workerPrompt(type: WorkerType, agent: Agent, cmd: string, network?: string, carried: ReturnType<typeof carriedDecisions> = [], task: string[] = [], preferences: string[] = []): string {
  const what = [agent.task_id ? `task ${agent.task_id}` : undefined, agent.stream_id ? `stream ${agent.stream_id}` : undefined].filter(Boolean).join(", ");
  return [
    type.brief,
    "",
    `## You are Orchid worker ${agent.id}`,
    "",
    ...preferences,
    `Orchid started this Claude Code session for you alone${what ? ` (${what})` : ""}, in ${agent.worktree_path}.`,
    "Your sandbox writes only this folder, your own cache and your temp folder. Every `" + cmd + "` command you run acts as you.",
    ...(network ? [network] : []),
    "Write file globs as `./*`, not `*`, and put `--` before file names (`grep -n foo -- ./*.ts`): bash puts each file a glob",
    "matches in its place, so a file named -R or a jq program becomes an option or a script, and Orchid refuses it.",
    "Your final message ends your session and goes to the orchestrator as your result. If you started a command in the",
    "background, wait for it to finish before you write that message.",
    `If you ask the owner something, the answer is not sent to you. Go on with other work in your task, and look for it with \`${cmd} question list\``,
    "or by trying again. If nothing is left to do without it, commit what you have and end: a new worker goes on here once it is answered.",
    // What the owner decided about the commands of the worker before this one (#617, #708): only the exact line can use an Allow.
    ...carried.flatMap((c) => [
      "",
      c.allowed
        ? `The owner allowed this command for your ${agent.task_id ? "task" : "review"} before you started, and it has not run. If you still need it, run it exactly as written, as its own command, from ${c.cwd}. It runs once, only while the files are as they were, so run it before you change anything; any other line asks the owner again.`
        : `The owner denied this command for your ${agent.task_id ? "task" : "review"} before you started (question #${c.question}). Do not run it from ${c.cwd}, or another line that does the same; find another way.`,
      "```",
      c.command,
      "```",
    ]),
    ...task,
  ].join("\n");
}

/** A worker that is gone leaves its running task to another: owned by no one, and paused for `orchid next` to offer, or blocked (#615). */
export function giveTaskBack(ledger: Ledger, agent: Agent, status: "paused" | "blocked" = "paused"): void {
  const task = agent.task_id ? ledger.getTask(agent.task_id) : undefined;
  if (task?.status !== "running" || (task.owner_agent && task.owner_agent !== agent.id)) return;
  ledger.updateTask(task.id, { status });
  ledger.db.prepare("UPDATE tasks SET owner_agent = NULL WHERE id = ?").run(task.id);
}

/**
 * An agent's session ended, a worker's own or a subagent's (the SubagentStop hook): its row ends,
 * its stream's handoff says where it left off, and a task it was running moves to verifying (done
 * needs a passing run). A failed session marks it failed instead, and the task stays where it is.
 * An implementer that ended with its task unfinished, to wait for the owner say, leaves it paused, for `orchid next` (#615).
 */
export function agentEnded(project: Project, agent: Agent, outcome: { summary?: string; failed?: string; implementer?: boolean }, actor: string): Agent {
  const { ledger } = project;
  const summary = outcome.summary?.trim().slice(0, 500);
  const terminal = TERMINAL_AGENT_STATUSES.includes(agent.status);
  ledger.updateAgent(
    agent.id,
    {
      status: terminal ? agent.status : outcome.failed ? "failed" : "done",
      last_summary: (outcome.failed && !terminal ? `Its session failed: ${outcome.failed}.${summary ? ` Its last message: ${summary}` : ""}`.slice(0, 500) : summary) || agent.last_summary || undefined,
    },
    actor,
  );
  // The per-stream checkpoint: where this agent left off, for the next one in the stream.
  const ended = ledger.getAgent(agent.id)!;
  writeHandoff(project.paths.dir, ended, summary, new Date().toISOString());
  const task = agent.task_id ? ledger.getTask(agent.task_id) : undefined;
  // Only work the agent reported done goes to be checked: a session that merely ended has nothing to check (#500).
  // For an implementer, whose brief ends with that report; other types keep the old rule (#500 review).
  if (!outcome.failed && (!outcome.implementer || agent.status === "done") && task?.status === "running") ledger.updateTask(task.id, { status: "verifying" });
  else if (!outcome.failed && !terminal) {
    // Blocked with nothing asked: no answer will free it, so it stays blocked until someone makes it ready.
    const blocked = agent.status === "blocked" && !ledger.listQuestions("open").some((q) => questionAgent(ledger, q)?.id === agent.id);
    giveTaskBack(ledger, agent, blocked ? "blocked" : "paused");
  }
  project.snapshot();
  return ended;
}
