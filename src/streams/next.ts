import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Agent, Ledger, Stream, Task } from "../ledger/ledger.js";

/**
 * The queue (design doc, "Queue, lanes and intake"). The orchestrator no longer picks
 * what to do next; it asks `orchid next`, which works this out from the ledger.
 */

/** Streams that hold a slot: open ones, and ones in review (their PR is still running checks). */
const HOLDS_SLOT = new Set(["open", "review"]);

export type UsageLevel = "ok" | "soft" | "hard" | "limited";

export interface Budget {
  /** The cap Orchid enforces: the smaller of maxStreams and what usage allows. */
  cap: number;
  level: UsageLevel;
  reason?: string;
}

/**
 * What the usage budget allows right now, from the latest rate-limit reading the supervisor saved.
 *
 * The thresholds come from `usage.softLimit` and `usage.hardLimit`. Claude Code's own
 * `allowed_warning` status is used only when a reading has no utilization figure: Claude
 * Code warns well before most people's soft limit, and the owner's setting has to win.
 * A reading whose window has already reset no longer counts.
 */
export function usageBudget(ledger: Ledger, config: OrchidConfig, now = Date.now()): Budget {
  const max = config.maxStreams;
  if (ledger.getSetting("usage.limit")) return { cap: 0, level: "limited", reason: "waiting for the usage limit to reset" };
  const raw = ledger.getSetting("usage.last");
  if (!raw) return { cap: max, level: "ok" };
  const last = JSON.parse(raw) as { status?: string; utilization?: number; window?: string; resetsAt?: number };
  if (last.resetsAt && last.resetsAt <= now) return { cap: max, level: "ok" };
  const used = typeof last.utilization === "number" ? last.utilization : undefined;
  const pct = used !== undefined ? ` (${Math.round(used * 100)}%)` : "";
  const hard = last.status === "rejected" || (used !== undefined && used >= config.usage.hardLimit);
  if (hard) return { cap: 0, level: "hard", reason: `usage at the hard limit${pct}: no new streams` };
  const soft = used !== undefined ? used >= config.usage.softLimit : last.status === "allowed_warning";
  if (soft) {
    return { cap: Math.max(1, Math.floor(max / 2)), level: "soft", reason: `usage past the soft limit${pct}: half the cap, fix lane only` };
  }
  return { cap: max, level: "ok" };
}

/**
 * Priority inheritance: a task that other unfinished tasks depend on ranks at least as
 * high as the highest of them.
 */
export function effectivePriorities(tasks: Task[]): Map<string, number> {
  const open = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
  const eff = new Map(open.map((t) => [t.id, t.priority]));
  for (let changed = true, rounds = 0; changed && rounds < open.length + 1; rounds++) {
    changed = false;
    for (const t of open) {
      for (const dep of t.depends_on) {
        if (eff.has(dep) && eff.get(dep)! < eff.get(t.id)!) {
          eff.set(dep, eff.get(t.id)!);
          changed = true;
        }
      }
    }
  }
  return eff;
}

export type NextResult =
  | { action: "continue"; stream: Stream; task: Task; resumed: boolean; notes: string }
  | { action: "open"; lane: string; task: Task; suggestedName: string; critical: boolean }
  | { action: "wait"; reason: string };

export function streamNotesPath(orchidDir: string, streamId: string): string {
  return path.join(orchidDir, "streams", streamId, "NOTES.md");
}

/** The stream's one editor, if it has one working now. */
export function activeEditor(ledger: Ledger, streamId: string, except?: string): Agent | undefined {
  return ledger
    .listAgents()
    .find((a) => a.stream_id === streamId && a.kind === "implementer" && a.status === "running" && a.id !== except);
}

/** Whether a new stream may open in `lane` now, and why not. */
export function canOpen(ledger: Ledger, config: OrchidConfig, lane: string, options: { critical?: boolean } = {}): { ok: boolean; reason?: string; budget: Budget } {
  const budget = usageBudget(ledger, config);
  const streams = ledger.listStreams().filter((s) => HOLDS_SLOT.has(s.status));
  const inLane = (l: string) => streams.filter((s) => s.lane === l).length;
  // Critical work may open a fix stream even over the cap, if none is open.
  if (options.critical && lane === "fix" && inLane("fix") === 0 && budget.level !== "limited") return { ok: true, budget };
  if (budget.level === "limited" || budget.level === "hard") return { ok: false, reason: budget.reason, budget };
  if (budget.level === "soft" && lane !== "fix") return { ok: false, reason: budget.reason, budget };
  if (streams.length >= budget.cap) {
    return { ok: false, reason: `${streams.length} of ${budget.cap} stream slots in use${budget.level !== "ok" ? ` (${budget.reason})` : ""}`, budget };
  }
  const min = config.lanes[lane]?.min ?? 0;
  if (inLane(lane) < min) return { ok: true, budget };
  // Keep slots for other lanes that are below their minimum and have work waiting.
  const waiting = unstreamedReady(ledger);
  let reserved = 0;
  for (const [other, def] of Object.entries(config.lanes)) {
    if (other === lane || !waiting.some((t) => t.lane === other)) continue;
    reserved += Math.max(0, def.min - inLane(other));
  }
  if (budget.cap - streams.length - reserved <= 0) {
    return { ok: false, reason: `the free slot is kept for another lane's waiting work (lane minimums: ${JSON.stringify(config.lanes)})`, budget };
  }
  return { ok: true, budget };
}

function depsDone(ledger: Ledger, t: Task): boolean {
  return t.depends_on.every((id) => ledger.getTask(id)?.status === "done");
}

function unstreamedReady(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => !t.stream_id && t.status === "ready" && depsDone(ledger, t));
}

/** A short slug from a task title, unique among streams. */
export function suggestName(ledger: Ledger, title: string): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w && !["the", "a", "an", "to", "of", "and", "for", "in"].includes(w))
      .slice(0, 3)
      .join("-")
      .slice(0, 24)
      .replace(/-+$/, "") || "stream";
  let name = base;
  for (let i = 2; ledger.getStream(name); i++) name = `${base}-${i}`;
  return name;
}

export function nextWork(ledger: Ledger, config: OrchidConfig, orchidDir: string): NextResult {
  const tasks = ledger.listTasks();
  const eff = effectivePriorities(tasks);
  const rank = (t: Task) => [
    t.status === "paused" ? 0 : 1, // interrupted work first (usage limit, stalls)
    t.severity === "critical" ? 0 : 1,
    -(eff.get(t.id) ?? t.priority),
    t.seq,
  ];
  const byRank = (a: Task, b: Task) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
    return 0;
  };

  // 1. An open stream without a working editor continues with its best task.
  const open = ledger.listStreams().filter((s) => s.status === "open");
  const candidates: { stream: Stream; task: Task }[] = [];
  for (const stream of open) {
    if (activeEditor(ledger, stream.id)) continue;
    const mine = tasks
      .filter((t) => t.stream_id === stream.id && (t.status === "ready" || t.status === "paused" || (t.status === "running" && !t.owner_agent)))
      .filter((t) => depsDone(ledger, t))
      .sort(byRank);
    if (mine[0]) candidates.push({ stream, task: mine[0] });
  }
  candidates.sort((a, b) => byRank(a.task, b.task));
  if (candidates[0]) {
    const { stream, task } = candidates[0];
    return { action: "continue", stream, task, resumed: task.status === "paused", notes: streamNotesPath(orchidDir, stream.id) };
  }

  // 2. Otherwise open a stream for the best ready task that has a slot in its lane.
  const ready = unstreamedReady(ledger).sort(byRank);
  const refusals: string[] = [];
  for (const task of ready) {
    const critical = task.severity === "critical";
    const lane = critical ? "fix" : task.lane;
    const check = canOpen(ledger, config, lane, { critical });
    if (check.ok) return { action: "open", lane, task, suggestedName: suggestName(ledger, task.title), critical };
    refusals.push(`${lane}: ${check.reason}`);
  }

  // 3. Nothing to start. Say why.
  const busy = open.filter((s) => activeEditor(ledger, s.id)).map((s) => s.id);
  const inbox = tasks.filter((t) => t.status === "inbox").length;
  const planned = tasks.filter((t) => t.status === "planned").length;
  const parts: string[] = [];
  if (refusals.length) parts.push(`ready work is waiting for a slot (${[...new Set(refusals)].join("; ")})`);
  if (busy.length) parts.push(`streams with an editor at work: ${busy.join(", ")}`);
  if (planned) parts.push(`${planned} planned task(s) need a plan file and \`orchid task ready\``);
  if (inbox) parts.push(`${inbox} inbox item(s) wait for the owner to promote them`);
  return { action: "wait", reason: parts.length ? parts.join(". ") + "." : "Nothing is ready. The roadmap may be done." };
}

/** Does `file` (relative, forward slashes) fall in one of the stream's owned path globs? */
export function ownsPath(patterns: string[], file: string): boolean {
  return patterns.some((p) => globToRegExp(p).test(file));
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A bare folder name or a trailing slash covers everything under it.
  if (!/[*?]/.test(glob)) re = glob.endsWith("/") ? `${re}.*` : `${re}(/.*)?`;
  return new RegExp(`^${re}$`);
}
