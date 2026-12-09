import { consumeAnswer, isYes } from "./answers.js";
import type { GateName } from "./gate-names.js";
import { gateMode, WARN_BY_DEFAULT, type Enforcement, type OrchidConfig } from "../config.js";
import type { Ledger, Task } from "./ledger.js";

/**
 * Gate modes in layers (Marc, 2026-12-04): the project's default and per-gate modes, then the
 * stream's, then the task's.
 *
 * - The project and its streams are off, warn or block.
 * - Strict exists only for a task: block, plus no ratchet exceptions, an adversarial review that
 *   came back clean on the final commit, and evidence re-run on that commit.
 * - A task's risk tier only tightens: low follows the stream, medium is at least block, high is
 *   strict. The orchestrator or the owner can also make one task strict.
 * - Tightening is free. Loosening is only for a stream, and needs the owner: when an agent asks,
 *   it becomes a confirm question, applied once the owner says yes.
 * - A gate the project turned off stays off everywhere.
 */

export type StreamLevel = "off" | "warn" | "block";
export type TaskLevel = "block" | "strict";

export const RANK: Record<Enforcement, number> = { off: 0, warn: 1, block: 2, strict: 3 };
const tighter = (a: Enforcement, b: Enforcement): Enforcement => (RANK[b] > RANK[a] ? b : a);

/** "all" names the stream's or task's default, for every gate without its own setting. */
export const ALL = "all";

/** A gate, or "all" for the stream's or task's default. */
export type GateOrAll = GateName | typeof ALL;

interface StreamModes {
  default?: StreamLevel;
  gates: Record<string, StreamLevel>;
  /** Loosenings an agent asked for, waiting on the owner's answer. */
  pending: { gate: string; mode: StreamLevel; question: number; by: string }[];
}
interface TaskModes {
  default?: TaskLevel;
  gates: Record<string, TaskLevel>;
}

const streamKey = (id: string) => `gates.stream:${id}`;
const taskKey = (id: string) => `gates.task:${id}`;
export const loosenTag = (stream: string, gate: string, mode: string) => `gates:${stream}:${gate}:${mode}`;

function read<T>(ledger: Ledger, key: string, empty: T): T {
  const raw = ledger.getSetting(key);
  if (!raw) return empty;
  try {
    return { ...empty, ...(JSON.parse(raw) as T) };
  } catch {
    return empty;
  }
}

function setLevel<M extends { default?: string; gates: Record<string, string> }>(m: M, gate: string, mode: string): void {
  if (gate === ALL) m.default = mode;
  else m.gates[gate] = mode;
}


/** A stream's modes, with any loosening the owner has since approved applied (and refusals dropped). */
export function streamModes(ledger: Ledger, streamId: string): StreamModes {
  const m = read<StreamModes>(ledger, streamKey(streamId), { gates: {}, pending: [] });
  if (!m.pending.length) return m;
  let changed = false;
  for (const p of [...m.pending]) {
    const q = consumeAnswer(ledger, p.question);
    if (!q || q.status === "open") continue;
    m.pending = m.pending.filter((x) => x !== p);
    changed = true;
    if (isYes(q)) {
      const from = p.gate === ALL ? m.default : m.gates[p.gate];
      setLevel(m, p.gate, p.mode);
      ledger.logEvent("gates.changed", { stream: streamId, gate: p.gate, from: from ?? null, to: p.mode, by: p.by, approved: `question #${p.question}` }, "owner");
    } else {
      ledger.logEvent("gates.refused", { stream: streamId, gate: p.gate, to: p.mode, by: p.by, question: p.question }, "owner");
    }
  }
  if (changed) ledger.setSetting(streamKey(streamId), JSON.stringify(m));
  return m;
}

export function taskModes(ledger: Ledger, taskId: string): TaskModes {
  return read<TaskModes>(ledger, taskKey(taskId), { gates: {} });
}

/** The mode a stream applies to `gate` (or its default, for "all"), before any task tightens it. */
export function streamMode(ledger: Ledger, config: Pick<OrchidConfig, "enforcement" | "gates">, gate: GateOrAll, streamId?: string | null): Enforcement {
  const base = gateMode(config, gate === ALL ? undefined : gate);
  if (base === "off" || !streamId) return base;
  const m = streamModes(ledger, streamId);
  return (gate !== ALL && m.gates[gate]) || m.default || base;
}

/** The mode for `gate` on this task: project, then stream, then the task's risk tier and its own setting. */
export function effectiveMode(
  ledger: Ledger,
  config: Pick<OrchidConfig, "enforcement" | "gates"> & { health?: { blockVanity?: boolean } },
  gate: GateName | undefined,
  task?: Task | null,
  streamId?: string | null,
): Enforcement {
  const g = gate ?? ALL;
  const mode = layered(ledger, config, g, task, streamId);
  // Vanity metrics (file length, coverage, ...) only warn unless the project opts in (Marc, 2026-12-04).
  if (g === "ratchet_vanity" && !config.health?.blockVanity && RANK[mode] > RANK.warn) return "warn";
  return mode;
}

function layered(ledger: Ledger, config: Pick<OrchidConfig, "enforcement" | "gates">, g: GateOrAll, task?: Task | null, streamId?: string | null): Enforcement {
  let mode = streamMode(ledger, config, g, streamId ?? task?.stream_id);
  if (mode === "off" || !task) return mode;
  // Risk tiers tighten the gates that guard behaviour; the advisory ones (warn by default) stay advisory.
  if (g === ALL || !WARN_BY_DEFAULT.has(g)) {
    if (task.risk === "medium") mode = tighter(mode, "block");
    if (task.risk === "high") mode = tighter(mode, "strict");
  }
  const t = taskModes(ledger, task.id);
  const own = (g !== ALL && t.gates[g]) || t.default;
  if (own) mode = tighter(mode, own);
  return mode;
}

export interface SetResult {
  applied: boolean;
  /** The confirm question the owner must answer before a loosening applies. */
  question?: number;
  message: string;
}

/**
 * Set a stream's mode for one gate or "all". Tightening applies at once. Loosening applies at
 * once for the owner (who ran it), and otherwise asks the owner a confirm question.
 */
export function setStreamMode(
  ledger: Ledger,
  config: Pick<OrchidConfig, "enforcement" | "gates">,
  streamId: string,
  gate: GateOrAll,
  mode: StreamLevel,
  who: { owner: boolean; actor: string },
): SetResult {
  if (!ledger.getStream(streamId)) throw new Error(`No stream ${streamId}.`);
  if (!["off", "warn", "block"].includes(mode)) throw new Error(`A stream's mode is off, warn or block. Strict is for one task: orchid gates set ${gate} strict --task <id>.`);
  const current = streamMode(ledger, config, gate, streamId);
  const m = streamModes(ledger, streamId);
  if (RANK[mode] < RANK[current] && !who.owner) {
    const open = m.pending.find((p) => p.gate === gate && p.mode === mode);
    if (open) return { applied: false, question: open.question, message: `Already waiting for the owner (question #${open.question}).` };
    const q = ledger.askQuestion({
      agent_id: loosenTag(streamId, gate, mode),
      kind: "confirm",
      text: `Loosen ${gate === ALL ? "every gate" : `the ${gate} gate`} in stream ${streamId} from ${current} to ${mode}? Asked by ${who.actor}.`,
      recommend: "reject",
      why: "A looser gate lets weaker work through; approve only if the gate is wrong for this stream.",
    });
    m.pending.push({ gate, mode, question: q.id, by: who.actor });
    ledger.setSetting(streamKey(streamId), JSON.stringify(m));
    ledger.logEvent("gates.requested", { stream: streamId, gate, from: current, to: mode, by: who.actor, question: q.id }, who.actor);
    return { applied: false, question: q.id, message: `Loosening needs the owner: asked question #${q.id}. It applies once they say yes.` };
  }
  setLevel(m, gate, mode);
  ledger.setSetting(streamKey(streamId), JSON.stringify(m));
  ledger.logEvent("gates.changed", { stream: streamId, gate, from: current, to: mode, by: who.actor }, who.actor);
  return { applied: true, message: `Stream ${streamId}: ${gate === ALL ? "every gate" : gate} is ${mode} (was ${current}).` };
}

/** Make one task stricter for one gate or "all". A task can never loosen. */
export function setTaskMode(ledger: Ledger, config: Pick<OrchidConfig, "enforcement" | "gates">, taskId: string, gate: GateOrAll, mode: Enforcement, actor: string): SetResult {
  const task = ledger.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}.`);
  if (mode !== "block" && mode !== "strict") throw new Error("A task can only be made stricter (block or strict). To loosen, set the stream's mode; that needs the owner.");
  const current = effectiveMode(ledger, config, gate === ALL ? undefined : gate, task);
  if (RANK[mode] <= RANK[current]) return { applied: false, message: `${taskId} is already ${current} for ${gate === ALL ? "every gate" : gate}; a task can only tighten.` };
  const t = taskModes(ledger, taskId);
  setLevel(t, gate, mode);
  ledger.setSetting(taskKey(taskId), JSON.stringify(t));
  ledger.logEvent("gates.changed", { task: taskId, stream: task.stream_id, gate, from: current, to: mode, by: actor }, actor);
  return { applied: true, message: `${taskId}: ${gate === ALL ? "every gate" : gate} is ${mode} (was ${current}).` };
}

/** One line for a stream's board row: its default and any per-gate settings. */
export function describeStreamModes(ledger: Ledger, config: Pick<OrchidConfig, "enforcement" | "gates">, streamId: string): string {
  const m = streamModes(ledger, streamId);
  const parts = [`${m.default ?? config.enforcement}${m.default ? "" : " (project)"}`, ...Object.entries(m.gates).map(([g, v]) => `${g} ${v}`)];
  if (m.pending.length) parts.push(`${m.pending.length} loosening(s) waiting on you`);
  return parts.join(", ");
}
