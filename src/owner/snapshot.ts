import { loadConfig } from "../config.js";
import type { RunningProject } from "../daemon.js";
import { projectView, type ControlState, type StreamRow } from "../dashboard-view.js";
import type { LoginKind } from "../supervisor/auth.js";
import type { SupervisorState } from "../supervisor/supervisor.js";
import { LINE_BREAK } from "../text/lines.js";
import { waitingOnOwner, type WaitingEntry } from "./waiting.js";

/**
 * Where each project stands, for the owner, in one word and one reason (#544 slice 2, design §2.2).
 * Built in the daemon's process only, from what the dashboard already composes (projectView) and
 * waitingOnOwner, so no surface writes a rule of its own for "working" or "waiting on you".
 */

export type OwnerState = "working" | "waiting" | "idle" | "paused" | "blocked";

export interface StateInput {
  /** The dashboard's state button (projectView): paused, idle, maintenance, active; null without an orchestrator. */
  control: ControlState;
  /** The dashboard's reason for an Idle state (idleStatus's line), when it has one. */
  idleReason: string | null;
  supervisor?: { state: SupervisorState | string; haltReason?: string; limit?: { resumeAt: string; kind?: "usage" | "budget" } | null };
  /** A problem the owner must fix before anything starts (the setup panel's, in a later slice). */
  setupProblem?: string;
  turnActive: boolean;
  /** Workers running now. */
  agentsRunning: number;
  waiting: readonly Pick<WaitingEntry, "title">[];
}

const firstLine = (s: string) => s.split(LINE_BREAK)[0]!.trim();
const utc = (iso: string) => `${iso.slice(11, 16)} UTC`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The owner's state, with its reason in one line. Precedence: paused, then blocked (halted, a
 * usage or budget stop, a setup problem), then working (a turn or a worker runs), then waiting
 * (nothing runs and something needs the owner), then idle. The waiting count is its own badge
 * beside the state, so "Working" and "2 need you" can show together.
 */
export function ownerStateOf(i: StateInput): { state: OwnerState; reason: string } {
  const sup = i.supervisor;
  if (i.control === "paused" || sup?.state === "paused") return { state: "paused", reason: "Paused: nothing new starts until you resume." };
  if (i.setupProblem) return { state: "blocked", reason: firstLine(i.setupProblem) };
  if (sup?.state === "halted") return { state: "blocked", reason: firstLine(sup.haltReason ?? "The orchestrator halted.") };
  if (sup?.state === "limited" || sup?.limit) {
    const at = sup.limit?.resumeAt;
    if (sup.limit?.kind === "budget") return { state: "blocked", reason: "Stopped at the API budget: raise apiBudget.monthlyUsd or wait for the next month." };
    return { state: "blocked", reason: at ? `Usage limit reached: work resumes at ${utc(at)}.` : "Usage limit reached: work resumes when it resets." };
  }
  if (i.turnActive || i.agentsRunning > 0) {
    const parts = [i.turnActive ? "the orchestrator is mid-turn" : "", i.agentsRunning ? `${count(i.agentsRunning, "worker runs", "workers run")}` : ""].filter(Boolean);
    const text = parts.join("; ");
    return { state: "working", reason: `${text.charAt(0).toUpperCase()}${text.slice(1)}.` };
  }
  if (i.waiting.length) return { state: "waiting", reason: `${count(i.waiting.length, "thing needs", "things need")} you; first: ${i.waiting[0]!.title}` };
  if (i.control === null) return { state: "idle", reason: "Watching only: no orchestrator runs here." };
  return { state: "idle", reason: i.idleReason ?? (i.control === "active" ? "Nothing is running and nothing needs you." : "Idle: no new work starts.") };
}

export interface ProjectSnapshot {
  name: string;
  root: string;
  state: OwnerState;
  reason: string;
  orchestrator: { state: SupervisorState; turnActive: boolean; queued: number; context: number | null; compactions: number } | null;
  streams: StreamRow[];
  waiting: WaitingEntry[];
}

export interface OwnerSnapshot {
  /** This process: a restart is a new run. */
  run: string;
  seq: number;
  at: string;
  /** Discord runs: a header badge only. */
  discord: boolean;
  projects: ProjectSnapshot[];
}

let seq = 0;

/** Every project this daemon runs, as the owner sees it now. */
export function ownerSnapshot(projects: RunningProject[], o: { discord: boolean; now?: number; login?: LoginKind }): OwnerSnapshot {
  const now = o.now ?? Date.now();
  return {
    run: String(process.pid),
    seq: ++seq,
    at: new Date(now).toISOString(),
    discord: o.discord,
    projects: projects.map((p) => {
      const ledger = p.project.ledger;
      const root = p.project.paths.root;
      const config = loadConfig(root);
      const view = projectView({ name: p.entry.name, root, ledger, config, supervisor: p.supervisor, login: o.login }, now);
      const status = p.supervisor?.status();
      const waiting = waitingOnOwner({ ledger, root, config, supervisor: p.supervisor }, now);
      const { state, reason } = ownerStateOf({
        control: view.control,
        idleReason: view.reason,
        supervisor: p.supervisor ? { state: p.supervisor.state, haltReason: p.supervisor.haltReason, limit: status?.limit } : undefined,
        turnActive: !!status?.turnActive,
        agentsRunning: ledger.listAgents().filter((a) => a.status === "running").length,
        waiting,
      });
      return {
        name: p.entry.name,
        root,
        state,
        reason,
        orchestrator: status ? { state: status.state, turnActive: status.turnActive, queued: status.queuedMessages, context: status.context?.fraction ?? null, compactions: status.compactions } : null,
        streams: view.streams,
        waiting,
      };
    }),
  };
}
