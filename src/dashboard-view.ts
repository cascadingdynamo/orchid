import { idleStatus, isPaused, type IdleStatus } from "./actors/index.js";
import { answerCommand, plainWord } from "./ledger/answer-how.js";
import { configOrDefaults, type OrchidConfig } from "./config.js";
import type { RunningProject } from "./daemon.js";
import type { JobQueue, JobRow } from "./jobs/queue.js";
import type { Ledger, Question } from "./ledger/ledger.js";
import { ownerState } from "./owner/snapshot.js";
import { waitingOnOwner, type WaitingEntry } from "./owner/waiting.js";
import { accountFromEnv } from "./streams/account.js";
import { BOARD_STAGES, STAGE_LABELS, buildBoard, type BoardCard, type BoardRow } from "./streams/board.js";
import { staleReading, usageReadings } from "./streams/usage.js";
import { holdReason, modeBadge } from "./streams/usage-hold.js";
import { billingKind, type LoginKind } from "./supervisor/auth.js";
import { monthOf } from "./streams/spend.js";
import { modelLabel } from "./models/label.js";
import { streamModel } from "./models/record.js";

/**
 * What the dashboard shows, as plain data (docs/decisions/2026-12-07-dashboard-redesign.md): per
 * project, the state button, health badges, what waits on the owner and one row per stream; then
 * the test queue. dashboard-page.ts draws it; dashboard.ts serves it.
 */

export type Tone = "plain" | "ok" | "warn" | "crit";

export interface Badge {
  text: string;
  tone: Tone;
  /** Words the badge leaves out, for its tooltip. */
  title?: string;
  /** "mode": the usage mode badge; "hours": the working hours' next change. Drawn at a fixed width so their text changing moves nothing. */
  kind?: "mode" | "hours";
}

/**
 * The owner's switch: paused beats idle beats active. `maintenance` is how the roadmap-done Idle
 * shows (#415); the stored state is the same Idle, and the button leaves it as it leaves Idle.
 * Null when no orchestrator runs here.
 */
export type ControlState = "active" | "idle" | "maintenance" | "paused" | null;

export interface WaitingRow {
  key: string;
  kind: "question" | "blocked";
  critical: boolean;
  /** The question or the problem, one line. */
  title: string;
  /** Where it came from: a stream, a task, or Orchid. */
  from: string;
  minutes: number;
  /** What the terminal command does, including commands that only show more detail. */
  commandTitle: string;
  command: string;
}

export interface StreamTask {
  id: string;
  title: string;
  critical: boolean;
  blocked: boolean;
}

export interface StreamRow {
  key: string;
  name: string;
  lane: string;
  /** The task the stream is on now, or null before it has any. */
  task: StreamTask | null;
  /** Index into BOARD_STAGES of the current task, or -1 with none. */
  stage: number;
  stageLabel: string;
  stages: { label: string; tasks: StreamTask[] }[];
  /**
   * The model its work runs on now (#256), as a badge, and why in plain words ("raised for
   * high-risk work"), shown when the row is open; null while nothing works in it.
   */
  model: { text: string; why: string | null } | null;
}

export interface ProjectView {
  key: string;
  name: string;
  control: ControlState;
  /** Why the state holds and when it next changes ("Idle outside working hours; work starts again Mon 09:00."), shown on the state button; null with nothing to add. */
  reason: string | null;
  /** When the working hours next change the state (ms), or null. */
  until: number | null;
  /** The owner's state in one line, as the supervise window and `orchid status` print it (src/owner/snapshot.ts). */
  owner: string;
  health: Badge[];
  waiting: WaitingRow[];
  streams: StreamRow[];
}

export interface DashboardView {
  projects: ProjectView[];
  /** The machine's test and build queue in one line; null when the page has no queue. */
  queue: string | null;
  waitingCount: number;
  /** The browser tab's title: "(2) orchid" while two things wait, "orchid (Idle)" in Idle. */
  title: string;
  builtAt: number;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const utc = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const WINDOW_NAMES: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "Weekly limit",
  seven_day_opus: "Weekly Opus limit",
  seven_day_sonnet: "Weekly Sonnet limit",
};

export interface HealthInput {
  /** The orchestrator's context use, 0..1; undefined when unknown or not supervised. */
  context?: number;
  slots: number;
  cap: number;
  maxStreams: number;
  /** Why the cap is below maxStreams: the shared hold reason (usage-hold.ts). */
  capReason?: string;
  /** The usage mode badge: always shown (a subscription login), so the header never shifts. */
  mode?: { text: string; title: string; free: boolean };
  /** The usage windows this account has readings for. */
  windows: { window: string; used: number; resetsAt?: number }[];
  /** Set for an API login (#142); budget 0 or absent means none is set. */
  api?: { budget?: number; spent?: number };
  /** Waiting for a usage limit to reset. */
  limitResetAt?: number;
  softLimit: number;
  hardLimit: number;
  /** The top tier's model, when models.allowTop is on (#256). */
  topTier?: string;
}

/** Health as badges: context, stream slots, and only the limits this account really has. */
export function healthBadges(h: HealthInput): Badge[] {
  const out: Badge[] = [];
  if (h.limitResetAt !== undefined) out.push({ text: `Usage limit, resumes ${utc(h.limitResetAt)}`, tone: "crit" });
  if (h.context !== undefined) out.push({ text: `Context ${pct(h.context)}`, tone: "plain", title: "How much of the current Claude session's memory is in use" });
  const lowered = h.cap < h.maxStreams;
  out.push({ text: `Open streams ${h.slots} of ${h.cap}`, tone: lowered ? "warn" : "plain", title: lowered ? `Your usual limit is ${h.maxStreams}. ${h.capReason ?? "Usage lowered it."}` : "Each stream is a group of tasks Orchid can work on in parallel with other groups." });
  for (const w of [...h.windows].sort((a, b) => a.window.localeCompare(b.window))) {
    const tone: Tone = w.used >= h.hardLimit ? "crit" : w.used >= h.softLimit ? "warn" : "plain";
    out.push({ text: `${WINDOW_NAMES[w.window] ?? `${w.window.replace(/_/g, " ")} limit`} ${pct(w.used)}`, tone, title: w.resetsAt ? `Resets ${utc(w.resetsAt)}` : undefined });
  }
  if (h.api) {
    const { budget, spent = 0 } = h.api;
    if (!Number.isFinite(spent)) out.push({ text: "API spend unreadable", tone: "crit", title: "Orchid paused because it cannot count API spending this month." });
    else if (!budget) out.push({ text: "API budget not set", tone: "warn", title: "This project has no individual limit on API spending." });
    else out.push({ text: `API $${spent.toFixed(2)} of $${budget % 1 ? budget.toFixed(2) : budget}`, tone: spent >= budget ? "crit" : spent >= budget * h.softLimit ? "warn" : "plain", title: "Spent this month" });
  }
  if (h.topTier) out.push({ text: `${h.topTier} on`, tone: "plain", title: `Orchid uses ${h.topTier} for work you assign to the top model. If it declines, Orchid uses the next model down.` });
  // Last, so its text changing moves no other badge.
  if (h.mode) out.push({ text: h.mode.text, tone: h.mode.free ? "warn" : "plain", title: h.mode.title, kind: "mode" });
  return out;
}

/** What the dashboard reads of a supervisor (src/supervisor/supervisor.ts). */
export interface SupervisorLike {
  readonly state: string;
  readonly haltReason?: string;
  status(): { context: { fraction: number } | null; limit: { resumeAt: string; kind?: "usage" | "budget" } | null; turnActive?: boolean };
}

export interface ViewSource {
  name: string;
  /** The project's main checkout: whether streams land through PRs Orchid merges itself (prRequired). */
  root?: string;
  ledger: Ledger;
  config: OrchidConfig;
  supervisor?: SupervisorLike;
  /**
   * How Claude Code is logged in, read when the supervisor started. With the project's
   * allowApiBilling and `env` it decides the billing (billingKind): a subscription sees only its
   * usage limits; API billing sees only its budget badge. Unknown: the limits it has readings for.
   */
  login?: LoginKind;
  /** The environment sessions start with, for whether an API key variable is set. Default: this process's. */
  env?: Record<string, string | undefined>;
}

const minutesSince = (iso: string, now: number) => Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));

/** The same command the terminal prints (answer-how.ts): agent text never inside it. */
const questionCommand = (q: Question & { revision: number }): string => answerCommand(q);

/**
 * Open questions, finished streams waiting to merge, blocked tasks and a halted orchestrator: the
 * entries of waitingOnOwner (src/owner/waiting.ts), as rows. Proposed work is not a row here yet.
 */
export function waitingRows(src: ViewSource, now: number, entries: readonly WaitingEntry[] = waitingOnOwner({ ledger: src.ledger, root: src.root, config: src.config, supervisor: src.supervisor }, now)): WaitingRow[] {
  const { ledger } = src;
  const rows = entries.flatMap((e): WaitingRow[] => {
    const minutes = minutesSince(e.since, now);
    const row = { key: e.key, critical: e.critical, title: e.title, from: e.from, minutes };
    switch (e.kind) {
      case "halted":
        return [{ ...row, kind: "blocked", command: "orchid supervise", commandTitle: "Restart Orchid after fixing the problem." }];
      case "question":
      case "approval":
        return [{ ...row, kind: "question", command: questionCommand(ledger.withRevision(e.question!)), commandTitle: "Review the question and all your choices with orchid question list before answering." }];
      case "merge":
        return [{ ...row, kind: "question", command: `orchid stream merge ${e.stream!.id}`, commandTitle: "Merge this stream into the default branch." }];
      case "blocked":
        // A stream id is a slug (ledger.addStream); a task id is printed only when every shell takes it as it is.
        return [{ ...row, kind: "blocked", command: plainWord(e.task!.id) ? `orchid task show ${e.task!.id}` : "orchid task list", commandTitle: "Inspect the blocked task in your terminal." }];
      case "proposal":
        return [];
    }
  });
  // Critical first, then the longest wait.
  return rows.sort((a, b) => Number(b.critical) - Number(a.critical) || b.minutes - a.minutes);
}

const NOW_FIRST: BoardCard["status"][] = ["running", "verifying", "blocked", "paused", "ready"];

/** One row per stream that is not merged: its current task, the task's stage, and its tasks by stage. */
export function streamRows(rows: BoardRow[], ledger: Ledger): StreamRow[] {
  const blocked = (c: BoardCard) => c.status === "blocked";
  const toTask = (c: BoardCard): StreamTask => ({ id: c.id, title: c.title, critical: c.severity === "critical", blocked: blocked(c) });
  return rows
    .filter((r) => r.status !== "merged")
    .map((r) => {
      const stageOf = (c: BoardCard) => BOARD_STAGES.findIndex((st) => r.stages[st].includes(c));
      const all = BOARD_STAGES.flatMap((st) => r.stages[st]);
      const editing = r.editor?.task ? all.find((c) => c.id === r.editor!.task) : undefined;
      const current = editing ?? NOW_FIRST.map((s) => all.find((c) => c.status === s)).find(Boolean) ?? all.at(-1);
      const stage = current ? stageOf(current) : -1;
      const stream = ledger.getStream(r.stream);
      const model = streamModel(ledger, r.stream);
      return {
        key: r.stream,
        name: r.display,
        lane: r.lane,
        task: current ? toTask(current) : null,
        stage,
        stageLabel: current ? (blocked(current) ? "blocked" : STAGE_LABELS[BOARD_STAGES[stage]!]) : (stream?.status ?? r.status),
        stages: BOARD_STAGES.map((st) => ({ label: STAGE_LABELS[st], tasks: r.stages[st].map(toTask) })),
        model: model ? { text: modelLabel(model.model), why: model.why } : null,
      };
    });
}

/** One project's view. */
export function projectView(src: ViewSource, now: number): ProjectView {
  const { ledger, config } = src;
  const board = buildBoard(ledger, config);
  const status = src.supervisor?.status();
  const readings = usageReadings(ledger, accountFromEnv()).filter((r) => (!r.resetsAt || r.resetsAt > now) && !staleReading(r, config.usage, now));
  const windows = readings.flatMap((r) => (typeof r.utilization === "number" && r.window ? [{ window: r.window, used: r.utilization, resetsAt: r.resetsAt }] : []));
  // Only API billing sees the budget, and only it: never a subscription's limits (#142).
  const api = billingKind(config, src.login, src.env ?? process.env) === "api";
  const health = healthBadges({
    context: status?.context?.fraction,
    slots: board.slots,
    cap: board.budget.cap,
    maxStreams: board.maxStreams,
    capReason: holdReason(board.budget, config.usage, { cmd: config.hookCommand, plain: true }) ?? board.budget.reason,
    // Pacing applies to subscription limits only; API billing has its budget badge instead.
    mode: api ? undefined : modeBadge(board.budget, config.usage, config.hookCommand),
    windows: api ? [] : windows,
    api: api ? { budget: config.apiBudget.monthlyUsd, spent: ledger.apiSpent(monthOf(now)) } : undefined,
    // A stop at the API budget shows as the budget badge, red.
    limitResetAt: status?.limit && status.limit.kind !== "budget" ? Date.parse(status.limit.resumeAt) : undefined,
    softLimit: config.usage.softLimit ?? 0.75,
    hardLimit: config.usage.hardLimit,
    topTier: config.models?.allowTop ? modelLabel(config.models.tiers.top) : undefined,
  });
  const st = idleStatus(ledger, config, now);
  const paused = isPaused(ledger) || src.supervisor?.state === "paused";
  const control: ControlState = !src.supervisor ? null : paused ? "paused" : st.state === "working" ? "active" : st.state;
  // The reason belongs to the Idle state it explains: none while paused, since Pause comes first.
  const reason = control && !paused ? (st.line ?? null) : null;
  const hours = paused ? undefined : hoursBadge(st);
  // The owner's state line and the rows come from one read of what waits (src/owner/snapshot.ts, #539).
  const owner = ownerState({ ledger, root: src.root, config, supervisor: src.supervisor }, now);
  return { key: src.name, name: src.name, control, reason, until: reason ? (st.until ?? null) : null, owner: owner.line, health: hours ? [...health, hours] : health, waiting: waitingRows(src, now, owner.waiting), streams: streamRows(board.rows, ledger) };
}

/**
 * The working hours' next change as a badge (#415), last in the health row so a change of its
 * text moves nothing before it: "Work starts Mon 09:00" in the schedule's Idle, "Hours end 18:00" while
 * working inside them, "Resumed until Mon 09:00" after a Resume outside them. None for Maintenance,
 * the plain Idle, or a project without working hours. The state itself is the state button's.
 */
export function hoursBadge(st: IdleStatus): Badge | undefined {
  if (!st.line || !st.untilText || st.state === "maintenance") return undefined;
  const text = st.resumed ? `Resumed until ${st.untilText}` : st.state === "idle" ? `Work starts ${st.untilText}` : `Hours end ${st.untilText}`;
  return { text, tone: "plain", kind: "hours" };
}

/** The test and build queue in one line. */
export function queueLine(jobs: JobRow[]): string {
  const running = jobs.filter((j) => j.state === "running");
  const waiting = jobs.length - running.length;
  if (!jobs.length) return "Test queue: nothing running";
  const tasks = running.flatMap((j) => (j.task_id ? [j.task_id] : []));
  // Why they wait, when every waiting job waits for the same thing ("waiting for 1.8 GB free").
  const reasons = new Set(jobs.filter((j) => j.state !== "running").map((j) => j.wait_reason ?? "waiting"));
  const why = reasons.size === 1 ? [...reasons][0]! : "waiting";
  return `Test queue: ${running.length} running${tasks.length ? ` (${tasks.join(", ")})` : ""}${waiting ? `, ${waiting} ${why}` : ""}`;
}

/** Everything the page shows, for every project this process runs. */
export function buildView(projects: RunningProject[], jobs?: Pick<JobQueue, "list">, now = Date.now(), login?: LoginKind): DashboardView {
  const views = projects.map((p) => {
    let problem: string | undefined;
    const config = configOrDefaults(p.project.paths.root, (text) => (problem = text));
    const src = { name: p.entry.name, root: p.project.paths.root, ledger: p.project.ledger, supervisor: p.supervisor, login };
    if (!problem) return projectView({ ...src, config }, now);
    // Who lands the streams is in the config too: no merge is offered that may not be the owner's.
    const view = projectView({ ...src, config: { ...config, merge: { ...config.merge, requirePr: true } } }, now);
    const badge: Badge = { text: "Config does not load", tone: "crit", title: `${problem} Until it loads, this page shows default limits and billing, and lists no merges.` };
    return { ...view, health: [badge, ...view.health] };
  });
  const waitingCount = views.reduce((n, v) => n + v.waiting.length, 0);
  const name = views.length === 1 ? views[0]!.name : "orchid";
  // A state that lasts shows in the title, with several projects only once it holds for all of them.
  const states = new Set(views.flatMap((v) => v.control ?? []));
  const state = states.size > 1 ? "" : states.has("idle") ? " (Idle)" : states.has("maintenance") ? " (Maintenance)" : "";
  return { projects: views, queue: jobs ? queueLine(jobs.list()) : null, waitingCount, title: `${waitingCount ? `(${waitingCount}) ` : ""}${name}${state}`, builtAt: now };
}
