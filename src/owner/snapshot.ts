import { idleStatus, isPaused } from "../actors/index.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { LINE_BREAK } from "../text/lines.js";
import { waitingOnOwner, type WaitingEntry } from "./waiting.js";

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
  /** Workers running now. */
  agentsRunning: number;
  /** What waits on the owner, as the dashboard lists it. */
  waiting: readonly WaitingEntry[];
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
      return `stream ${e.stream!.name} waits for your merge`;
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
export function ownerStateOf(i: StateInput): { state: OwnerState; line: string } {
  const sup = i.supervisor;
  const waiting = i.waiting.filter((e) => e.kind !== "halted");
  const n = waiting.length;
  const also = n ? ` ${count(n, "thing waits", "things wait")} on you: ${waitingList(waiting)}.` : "";
  const say = (state: OwnerState, reason: string) => ({ state, line: `${STATE_LABEL[state]}: ${reason}${/[.?!]$/.test(reason) ? "" : "."}${also}` });
  if (i.paused || sup?.state === "paused") return say("paused", "the owner paused Orchid, so nothing new starts.");
  if (sup?.state === "halted") return say("blocked", firstLine(sup.haltReason ?? "the orchestrator halted."));
  if (sup?.state === "limited" || sup?.limit) {
    if (sup.limit?.kind === "budget") return say("blocked", "stopped at the API budget: raise apiBudget.monthlyUsd or wait for the next month.");
    return say("blocked", sup.limit?.resumeAt ? `usage limit reached; work resumes at ${utc(sup.limit.resumeAt)}.` : "usage limit reached; work resumes when it resets.");
  }
  if (i.turnActive || i.agentsRunning > 0) {
    return say("working", [i.turnActive ? "the orchestrator is mid-turn" : "", i.agentsRunning ? count(i.agentsRunning, "worker runs", "workers run") : ""].filter(Boolean).join("; "));
  }
  if (n) return { state: "waiting", line: `${STATE_LABEL.waiting} (${n}): ${waitingList(waiting)}.` };
  if (!i.running) return say("idle", "Orchid is not running here; `orchid supervise` starts it.");
  if (!sup) return say("idle", "watching only; no orchestrator runs here.");
  if (i.idle?.maintenance) return say("idle", "the roadmap is done (Maintenance). Orchid fixes reproduced bugs and security issues, and starts no new features.");
  if (i.idle) return say("idle", i.idle.reason?.replace(/^Idle /, "") ?? "no new development starts.");
  return say("idle", "nothing is running and nothing needs you.");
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
export function ownerState(src: OwnerSource, now = Date.now()): { state: OwnerState; line: string; waiting: WaitingEntry[] } {
  const { ledger, config, supervisor } = src;
  const running = src.running ?? true;
  const waiting = waitingOnOwner({ ledger, root: src.root, config, supervisor }, now).filter((e) => e.kind !== "proposal");
  const st = idleStatus(ledger, config, now);
  const status = supervisor?.status();
  const { state, line } = ownerStateOf({
    paused: isPaused(ledger),
    idle: st.state === "working" ? null : { maintenance: st.state === "maintenance", reason: st.line ?? null },
    supervisor: supervisor ? { state: supervisor.state, haltReason: supervisor.haltReason, limit: status?.limit } : undefined,
    running,
    turnActive: !!status?.turnActive,
    // A worker marked running by an Orchid that is not running has stopped (workerStatuses).
    agentsRunning: running ? ledger.listAgents({ active: true }).filter((a) => a.role === "worker" && a.status === "running").length : 0,
    waiting,
  });
  return { state, line, waiting };
}

/** The daemon's last line, for `orchid status` while it runs: only its process knows the turn, a halt or a limit. */
export const OWNER_STATE_SETTING = "owner.state";
