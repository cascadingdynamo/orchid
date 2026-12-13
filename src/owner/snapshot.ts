import { idleStatus, isPaused } from "../actors/index.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { taskWaitsFor, workerStatuses } from "../streams/worker-status.js";
import { usageBudget, type Budget } from "../streams/usage.js";
import { holdReason } from "../streams/usage-hold.js";
import { LINE_BREAK } from "../text/lines.js";
import { waitingOnOwner, type WaitingEntry, type WaitingSource } from "./waiting.js";

/**
 * Where a project stands for the owner, in one of five states and one line (#539; #544 slice 2,
 * design §2.2). The supervise window, `orchid status`, the dashboard and Discord all print
 * ownerState's line, so none of them has a rule of its own for "working" or "waiting on you"
 * (#317 class 5). The supervisor's own state (running, halted, ...) says whether its session
 * runs, not whether work can move: it is one input here, never the owner's state.
 */

export type OwnerState = "working" | "waiting" | "idle" | "paused" | "blocked";

/** What of the supervisor the state reads: the real Supervisor, or the dashboard's SupervisorLike. */
export interface StateSupervisor {
  readonly state: string;
  readonly haltReason?: string;
  status(): { turnActive?: boolean; limit?: { resumeAt: string; kind?: "usage" | "budget" } | null };
}

export interface StateInput {
  paused: boolean;
  /** The Idle variant the owner or the working hours set, with its reason; null when not idle. */
  idle: { maintenance: boolean; reason: string | null } | null;
  /** Without one, no orchestrator runs here (watch-only, or Orchid is not running). */
  supervisor?: { state: string; haltReason?: string; limit?: { resumeAt: string; kind?: "usage" | "budget" } | null };
  /** Whether Orchid runs here at all; false: `orchid status` with no daemon. */
  running: boolean;
  turnActive: boolean;
  /** Workers working now: a worker that asked and has done nothing since waits on the owner (workerStatuses). */
  agentsRunning: number;
  /** What waits on the owner, as the dashboard lists it. */
  waiting: readonly WaitingEntry[];
  /** A problem the owner must fix before anything starts (#578's setup panel; no caller yet). */
  setupProblem?: string;
  /** Why the usage budget holds ready work back, read only when nothing else explains a quiet project. */
  usageHold?: () => { reason: string; short: string } | undefined;
}

export const STATE_LABEL: Record<OwnerState, string> = { working: "Working", waiting: "Waiting on you", idle: "Idle", paused: "Paused", blocked: "Blocked" };

const firstLine = (s: string) => s.split(LINE_BREAK)[0]!.trim();
const utc = (iso: string) => `${iso.slice(11, 16)} UTC`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const quoted = (s: string) => `"${s.length > 80 ? `${s.slice(0, 79)}…` : s}"`;

/** One thing that waits, named the way the owner finds it: a question by number, a task by id. */
export function waitingName(e: WaitingEntry): string {
  switch (e.kind) {
    case "question":
    case "approval":
      return `question #${e.question!.id} ${quoted(e.title)}`;
    case "merge":
      return e.stream!.held ? `stream ${e.stream!.name} is not merged yet: ${e.stream!.held.replace(/\.$/, "")}` : `stream ${e.stream!.name} waits for your merge`;
    case "blocked":
      return `task ${e.task!.id} is blocked (${quoted(e.task!.title)})`;
    case "halted":
      return `the orchestrator halted: ${e.title}`;
    case "proposal":
      return `proposed task ${e.task!.id} ${quoted(e.task!.title)}`;
  }
}

/** "question #7 "Ship it?"", or the first one and how many more. */
function waitingList(waiting: readonly WaitingEntry[]): string {
  const first = waitingName(waiting[0]!);
  return waiting.length > 1 ? `${first}, and ${waiting.length - 1} more` : first;
}

/**
 * The owner's state and its line. Precedence: paused, then blocked (halted, a usage or budget
 * stop), then working (a turn or a worker runs), then waiting (nothing runs and something needs
 * the owner), then idle. While paused, blocked or working, the line still says how many things wait
 * on the owner (a halt is the state's own reason, not counted again).
 */
export interface OwnerLine {
  state: OwnerState;
  /** The full line: the state, its reason, and how many things wait on the owner. */
  line: string;
  /** A word or two for a status badge (Discord's presence): the state, with a blocked state's cause. */
  short: string;
  /** How many things wait on the owner (a halt is the blocked state's own reason, not counted). */
  waitingCount: number;
}

export function ownerStateOf(i: StateInput): OwnerLine {
  const sup = i.supervisor;
  const waiting = i.waiting.filter((e) => e.kind !== "halted");
  const n = waiting.length;
  // Beside another state, only the count: the waiting state's own line names them.
  const also = n ? ` ${count(n, "thing waits", "things wait")} on you.` : "";
  const say = (state: OwnerState, reason: string, short: string = STATE_LABEL[state]) => ({ state, line: `${STATE_LABEL[state]}: ${reason}${/[.?!]$/.test(reason) ? "" : "."}${also}`, short, waitingCount: n });
  if (i.paused || sup?.state === "paused") return say("paused", "the owner paused Orchid, so nothing new starts.");
  if (i.setupProblem) return say("blocked", firstLine(i.setupProblem), "Blocked: setup");
  if (sup?.state === "halted") return say("blocked", firstLine(sup.haltReason ?? "the orchestrator halted."), "Blocked: halted");
  if (sup?.state === "limited" || sup?.limit) {
    if (sup.limit?.kind === "budget") return say("blocked", "stopped at the API budget: raise apiBudget.monthlyUsd or wait for the next month.", "Blocked: API budget");
    const at = sup.limit?.resumeAt ? utc(sup.limit.resumeAt) : undefined;
    return say("blocked", at ? `usage limit reached; work resumes at ${at}.` : "usage limit reached; work resumes when it resets.", at ? `Usage limit until ${at}` : "Usage limit");
  }
  // A checkpoint and a fresh session (supervisor.ts), or a start the line has not seen yet.
  if (sup?.state === "clearing" || sup?.state === "starting") return say("working", "the orchestrator is starting a fresh session.");
  if (i.turnActive || i.agentsRunning > 0) {
    return say("working", [i.turnActive ? "the orchestrator is mid-turn" : "", i.agentsRunning ? count(i.agentsRunning, "worker works", "workers work") : ""].filter(Boolean).join("; "));
  }
  if (n) return { state: "waiting", line: `${STATE_LABEL.waiting} (${n}): ${waitingList(waiting)}.`, short: `${STATE_LABEL.waiting} (${n})`, waitingCount: n };
  if (!i.running) return say("idle", "Orchid is not running here; `orchid supervise` starts it.");
  if (!sup) return say("idle", "watching only; no orchestrator runs here.");
  if (i.idle?.maintenance) return say("idle", "the roadmap is done (Maintenance). Orchid fixes reproduced bugs and security issues, and starts no new features.");
  if (i.idle) return say("idle", i.idle.reason?.replace(/^Idle /, "") ?? "no new development starts.");
  // Ready work held back by the usage budget, below the limit itself: nothing runs, and not for lack of work.
  const held = i.usageHold?.();
  if (held) return say("blocked", held.reason, held.short);
  return say("idle", "no work is in progress and nothing needs you.");
}

export interface OwnerSource {
  ledger: Ledger;
  /** The main checkout: whether streams land through PRs Orchid merges itself (prRequired). */
  root?: string;
  config: OrchidConfig;
  supervisor?: StateSupervisor;
  /** Whether Orchid runs here; default true (the daemon and the dashboard run in its process). */
  running?: boolean;
}

/**
 * The one builder of the owner's state: what waits on the owner (waitingOnOwner, as the dashboard
 * lists it: proposed work is not counted yet) and the state's line.
 */
export function ownerState(src: OwnerSource, now = Date.now()): OwnerLine & { waiting: WaitingEntry[]; workersWorking: number } {
  const { ledger, config, supervisor } = src;
  const running = src.running ?? true;
  const waiting = ownerWaiting({ ledger, root: src.root, config, supervisor }, now);
  const st = idleStatus(ledger, config, now);
  const status = supervisor?.status();
  const workersWorking = workerStatuses(ledger, running).filter((w) => w.state === "working").length;
  const owner = ownerStateOf({
    paused: isPaused(ledger),
    idle: st.state === "working" ? null : { maintenance: st.state === "maintenance", reason: st.line ?? null },
    supervisor: supervisor ? { state: supervisor.state, haltReason: supervisor.haltReason, limit: status?.limit } : undefined,
    running,
    turnActive: !!status?.turnActive,
    // The house rule for a worker: one that asked and did nothing since waits; with Orchid stopped, none runs.
    agentsRunning: workersWorking,
    waiting,
    usageHold: () => {
      // Ready work, or paused work no worker holds that the orchestrator picks up next (orchid next), unless it waits on the owner.
      const open = ledger.listQuestions("open");
      if (!ledger.tasksWithStatus(["ready", "paused"]).some((t) => t.status === "ready" || (!t.owner_agent && !taskWaitsFor(ledger, t, open).length))) return undefined;
      const b = usageBudget(ledger, config, now);
      const reason = b.level === "limited" || b.level === "hard" ? holdReason(b, config.usage, { cmd: config.hookCommand }) : undefined;
      return reason ? { reason, short: holdShort(b) } : undefined;
    },
  });
  return { ...owner, waiting, workersWorking };
}

/** Which limit holds the work back, in a word or two: pacing is Orchid's choice, a limit is not. */
export function holdShort(b: Budget): string {
  switch (b.hold?.kind) {
    case "pace":
    case "soft":
    case "warning":
      return "Blocked: usage pacing";
    case "hard":
      return "Blocked: usage hard limit";
    case "limited":
      return b.hold.apiBudget ? "Blocked: API budget" : "Blocked: usage limit";
    default:
      return "Blocked: usage limit";
  }
}

/** What waits on the owner, as every surface counts it: waitingOnOwner less proposed work (not counted yet). */
export function ownerWaiting(src: WaitingSource, now = Date.now()): WaitingEntry[] {
  return waitingOnOwner(src, now).filter((e) => e.kind !== "proposal");
}

/**
 * When a frequent reader (the daemon's window, Discord's sync) must build the state again: the
 * ledger logged an event, a worker made a tool call (its heartbeat: one that asked and went on works
 * again), the supervisor's state or turn changed, or a minute passed. Another change that logs no
 * event (a setting alone, such as a pause in a watch-only daemon) shows within the minute.
 */
export function ownerStateKey(ledger: Ledger, supervisor: StateSupervisor | undefined, now = Date.now()): string {
  // The newest heartbeat, read through the settings' key index (noteToolCall writes `heartbeat:<agent>`).
  const beat = (ledger.db.prepare("SELECT MAX(value) AS v FROM kv WHERE key >= 'heartbeat:' AND key < 'heartbeat;'").get() as { v: string | null }).v;
  return `${ledger.lastEventId()} ${beat} ${supervisor?.state} ${supervisor?.status().turnActive} ${Math.floor(now / 60_000)}`;
}

/** The daemon's last state, for `orchid status` while it runs: only its process knows the turn, a halt or a limit. */
export const OWNER_STATE_SETTING = "owner.state";

/** The daemon keeps its line for `orchid status`, or clears it (a start, a stop). */
export function keepOwnerState(ledger: Ledger, o: Pick<OwnerLine, "state" | "line"> | undefined): void {
  ledger.setSetting(OWNER_STATE_SETTING, o ? JSON.stringify({ state: o.state, line: o.line }) : undefined);
}

/** A daemon that runs but has not said its state yet is starting its orchestrator. */
const STARTING: StateSupervisor = { state: "starting", status: () => ({}) };

/**
 * The state from outside the daemon (`orchid status`): while Orchid runs, the line its window
 * printed last; before it says one, "starting"; with Orchid stopped, built here from the ledger.
 */
export function ownerStateOutside(src: Omit<OwnerSource, "supervisor"> & { running: boolean }, now = Date.now()): Pick<OwnerLine, "state" | "line"> {
  if (src.running) {
    try {
      const kept = JSON.parse(src.ledger.getSetting(OWNER_STATE_SETTING) ?? "null") as Pick<OwnerLine, "state" | "line"> | null;
      if (kept && typeof kept.line === "string" && typeof kept.state === "string") return { state: kept.state, line: kept.line };
    } catch {
      // Not the daemon's JSON (an older Orchid's plain line): built here instead.
    }
  }
  const { state, line } = ownerState({ ...src, supervisor: src.running ? STARTING : undefined }, now);
  return { state, line };
}
