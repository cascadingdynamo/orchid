import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger } from "../ledger/ledger.js";
import { DEFAULT_RATIO, translate } from "../streams/ratio.js";
import { describeWhen, nextRun, parseWhen, type When } from "./when.js";

/**
 * Scheduled jobs: a plain-English time and what to do then. Kept in the ledger, so the
 * orchestrator can add one when the owner asks in Discord, and the daemon runs them.
 *
 * What to do is one of the built-in jobs (`sweep`, `summary`) or any other text, which is sent to
 * the orchestrator as a message from the schedule.
 */

export const BUILTIN_JOBS = {
  sweep: "the health sweep: the weekly health report, and inbox tasks for bugs that keep coming back",
  summary: "a summary of the work since the last one, posted to #alerts",
} as const;

export type JobSize = "small" | "medium" | "large" | "extra-large";
export const SIZES: readonly JobSize[] = ["small", "medium", "large", "extra-large"];
/** How a job ranks against streams for usage: high runs unless at the limit; low waits whenever usage is tight. */
export type JobPriority = "high" | "normal" | "low";

export interface Schedule {
  id: string;
  /** How much the owner expects it to use. Nudges when Orchid asks first. Default medium. */
  size?: JobSize;
  /** Who set the size last: the owner, or Orchid from the job's runs (it relabels either). */
  sizeBy?: "owner" | "history";
  priority?: JobPriority;
  /** The owner's words, kept as written. */
  when: string;
  what: string;
  created_at: string;
  by: string;
  paused?: boolean;
}

const INDEX = "schedules.index";
const key = (id: string) => `schedule:${id}`;
const lastKey = (id: string) => `schedule.last:${id}`;

function ids(ledger: Ledger): string[] {
  return JSON.parse(ledger.getSetting(INDEX) ?? "[]") as string[];
}

export function listSchedules(ledger: Ledger): Schedule[] {
  return ids(ledger).flatMap((id) => {
    const raw = ledger.getSetting(key(id));
    return raw ? [JSON.parse(raw) as Schedule] : [];
  });
}

export function getSchedule(ledger: Ledger, id: string): Schedule | undefined {
  const raw = ledger.getSetting(key(id));
  return raw ? (JSON.parse(raw) as Schedule) : undefined;
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "job";
}

/** Add a schedule. Throws when the time is not understood. */
export function addSchedule(ledger: Ledger, input: { when: string; what: string; by: string; id?: string; now?: Date; size?: JobSize; priority?: JobPriority }): { schedule: Schedule; parsed: When } {
  const parsed = parseWhen(input.when);
  const what = input.what.trim();
  if (!what) throw new Error("Say what to do: sweep, summary, or a message for the orchestrator.");
  let id = input.id ? slug(input.id) : slug(what in BUILTIN_JOBS ? `${what}-${input.when}` : what);
  const taken = new Set(ids(ledger));
  for (let n = 2; taken.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
  const schedule: Schedule = { id, when: input.when, what, created_at: (input.now ?? new Date()).toISOString(), by: input.by, ...(input.size ? { size: input.size, sizeBy: "owner" as const } : {}), ...(input.priority ? { priority: input.priority } : {}) };
  ledger.transaction(() => {
    ledger.setSetting(key(id), JSON.stringify(schedule));
    ledger.setSetting(INDEX, JSON.stringify([...taken, id]));
    // A new schedule counts from now, so it does not fire at once for a time already past today.
    ledger.setSetting(lastKey(id), schedule.created_at);
  });
  ledger.logEvent("schedule.added", { id, when: input.when, what }, input.by);
  return { schedule, parsed };
}

export function removeSchedule(ledger: Ledger, id: string, by: string): boolean {
  if (!getSchedule(ledger, id)) return false;
  ledger.transaction(() => {
    ledger.setSetting(key(id), undefined);
    ledger.setSetting(lastKey(id), undefined);
    ledger.setSetting(INDEX, JSON.stringify(ids(ledger).filter((x) => x !== id)));
  });
  ledger.logEvent("schedule.removed", { id }, by);
  return true;
}

export function updateSchedule(ledger: Ledger, id: string, patch: Partial<Pick<Schedule, "paused" | "size" | "sizeBy" | "priority">>): Schedule | undefined {
  const s = getSchedule(ledger, id);
  if (!s) return undefined;
  const next = { ...s, ...patch };
  ledger.setSetting(key(id), JSON.stringify(next));
  return next;
}

export function lastRun(ledger: Ledger, id: string): number | undefined {
  const raw = ledger.getSetting(lastKey(id));
  return raw ? Date.parse(raw) : undefined;
}

/** When the schedule fires next, after its last run (or its creation). */
export function nextFor(ledger: Ledger, s: Schedule, now: number, timeZone?: string): number {
  const last = lastRun(ledger, s.id) ?? Date.parse(s.created_at);
  return nextRun(parseWhen(s.when), last, { last, timeZone });
}

export const isBuiltin = (s: Pick<Schedule, "what">) => s.what in BUILTIN_JOBS;

/** What usage looks like now, from the usage budget (src/streams/usage.ts). */
export interface UsageView {
  level: "ok" | "boost" | "soft" | "hard" | "limited";
  reason?: string;
  /** The highest share used of any window, 0 to 1, when known. */
  used?: number;
  /** When the window that binds resets (ms), when known. */
  resetsAt?: number;
  /** Every window Claude Code reported: the 5-hour session, the week, per-model weeks. */
  windows?: WindowReading[];
}

export interface WindowReading {
  /** Claude Code's rateLimitType: five_hour, seven_day, seven_day_opus, ... */
  window: string;
  used: number;
  resetsAt: number;
  /** The window's length (ms). */
  length: number;
}

/**
 * Whether a job should ask the owner before it runs. Only jobs that send the orchestrator work use
 * Claude; the built-in sweep and summary run here and never ask. Priority sets the bar, size nudges it:
 * high asks only at the limit; normal when usage is tight; low (or a large job) also when it is past
 * 60% of a window.
 */
export function usageConcern(s: Schedule, u: UsageView): string | undefined {
  if (isBuiltin(s)) return undefined;
  const priority = s.priority ?? "normal";
  const size = s.size ?? "medium";
  if (u.level === "hard" || u.level === "limited") return u.reason ?? "usage is at the limit";
  const used = u.used ?? 0;
  if (priority === "high") return size === "extra-large" && u.level === "soft" ? (u.reason ?? "usage is behind pace") : undefined;
  if (u.level === "soft" && !(size === "small" && priority === "normal")) return u.reason ?? "usage is behind pace";
  const bar = size === "extra-large" ? 0.4 : priority === "low" || size === "large" ? 0.6 : undefined;
  if (bar !== undefined && used >= bar) return `${Math.round(used * 100)}% of a usage window is used`;
  return undefined;
}

const occKey = (id: string) => `schedule.occurrence:${id}`;
export interface Occurrence {
  /** The fire time this is about (ms). */
  due: number;
  question?: number;
  /** Run at this time instead (after a reset). */
  deferUntil?: number;
  /** The owner reserved usage for it: at due time it runs unless usage is at the limit. */
  reserved?: boolean;
  /** For a forecast warning: the reset it is about, and how bad it looked. */
  resetsAt?: number;
  risk?: number;
}
export const getOcc = (ledger: Ledger, id: string) => JSON.parse(ledger.getSetting(occKey(id)) ?? "null") as Occurrence | null;
export const setOcc = (ledger: Ledger, id: string, o: Occurrence | null) => ledger.setSetting(occKey(id), o ? JSON.stringify(o) : undefined);
export const scheduleTag = (id: string) => `schedule:${id}`;
/** Asked at due time, when usage is tight now. */
export const CHOICES = ["Run anyway", "Move it after the reset", "Skip this time"] as const;
/** Asked ahead, when the forecast says the job may not fit before the reset. */
export const AHEAD_CHOICES = ["Run anyway", "Reserve usage for it", "Move it after the reset", "Skip this time"] as const;

export interface TickResult {
  run: Schedule[];
  asked: { schedule: Schedule; question: number }[];
  skipped: Schedule[];
  deferred: Schedule[];
}

function ask(ledger: Ledger, s: Schedule, due: number, concern: string, timeZone?: string): number {
  const at = new Date(due).toLocaleString("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit" });
  const hint = usageHint(ledger, s.id);
  const q = ledger.askQuestion({
    agent_id: scheduleTag(s.id),
    kind: "choose",
    options: [...CHOICES],
    recommend: "Move it after the reset",
    why: "Running now may hit the limit partway; after the reset it has the whole window.",
    text: `The scheduled job "${s.id}" (${s.what.slice(0, 120)}) is due ${at}, but ${concern}.${hint ? ` ${hint}.` : ""} Run it anyway, wait until usage resets, or skip this time?`,
  });
  ledger.logEvent("schedule.usage_asked", { id: s.id, concern, question: q.id }, "schedule");
  return q.id;
}

/** Rough share of the weekly limit each size stands for, for forecasts and reservations (a 5-hour window translates it). */
export const SIZE_SHARE: Record<JobSize, number> = { small: 0.02, medium: 0.06, large: 0.15, "extra-large": 0.3 };

function fire(ledger: Ledger, s: Schedule, now: number, u: UsageView | undefined): void {
  ledger.setSetting(`usage.reserve:${s.id}`, undefined);
  ledger.setSetting(lastKey(s.id), new Date(now).toISOString());
  setOcc(ledger, s.id, null);
  ledger.logEvent("schedule.fired", { id: s.id, what: s.what }, "schedule");
  if (!isBuiltin(s)) ledger.setSetting(`schedule.started:${s.id}`, JSON.stringify({ at: now, windows: u?.windows ?? [], tokens: tokensSoFar(ledger) }));
}

/**
 * One pass of the scheduler. An hour before a job that uses Claude is due, and again when it is due,
 * usage is checked; when it is tight the owner is asked to run it anyway, wait for the reset, or skip.
 * Deferred and skipped runs are logged. A job missed while Orchid was down runs once, not once per
 * missed time.
 */
export function tick(ledger: Ledger, now: number, usage: () => UsageView, timeZone?: string, hold?: (s: Schedule) => boolean): TickResult {
  const out: TickResult = { run: [], asked: [], skipped: [], deferred: [] };
  let view: UsageView | undefined;
  const u = () => (view ??= usage());
  for (const s of listSchedules(ledger)) {
    // A held job (Idle holds development jobs) stays due, and runs once when the hold ends.
    if (s.paused || hold?.(s)) continue;
    let next: number;
    try {
      next = nextFor(ledger, s, now, timeZone);
    } catch {
      continue;
    }
    let occ = getOcc(ledger, s.id);
    if (occ && occ.due !== next && !occ.deferUntil) occ = null;
    // An answer to the question for this occurrence decides it.
    if (occ?.question !== undefined) {
      const q = consumeAnswer(ledger, occ.question);
      if (q && q.status !== "open") {
        const answer = (q.answer ?? "").toLowerCase();
        if (answer.startsWith("skip") || q.status !== "answered") {
          ledger.setSetting(lastKey(s.id), new Date(Math.max(now, occ.due)).toISOString());
          setOcc(ledger, s.id, null);
          ledger.setSetting(`usage.reserve:${s.id}`, undefined);
          ledger.logEvent("schedule.skipped", { id: s.id, due: new Date(occ.due).toISOString(), by: "owner" }, "schedule");
          out.skipped.push(s);
          continue;
        }
        if (answer.startsWith("reserve") && !occ.reserved) {
          occ = { ...occ, reserved: true };
          setOcc(ledger, s.id, occ);
          ledger.setSetting(`usage.reserve:${s.id}`, JSON.stringify({ share: SIZE_SHARE[s.size ?? "medium"], until: occ.due }));
          ledger.logEvent("schedule.reserved", { id: s.id, share: SIZE_SHARE[s.size ?? "medium"], due: new Date(occ.due).toISOString() }, "schedule");
        }
        if ((answer.startsWith("wait") || answer.startsWith("move")) && !occ.deferUntil) {
          occ = { ...occ, deferUntil: Math.max(occ.due, occ.resetsAt ?? u().resetsAt ?? occ.due + 5 * 3_600_000) };
          setOcc(ledger, s.id, occ);
          ledger.logEvent("schedule.deferred", { id: s.id, until: new Date(occ.deferUntil!).toISOString() }, "schedule");
          out.deferred.push(s);
        }
        if ((answer.startsWith("run") || occ.reserved) && now >= occ.due) {
          if (occ.reserved && (u().level === "hard" || u().level === "limited")) continue;
          fire(ledger, s, now, u());
          out.run.push(s);
          continue;
        }
      }
    }
    if (occ?.deferUntil) {
      if (now >= occ.deferUntil) {
        fire(ledger, s, now, u());
        out.run.push(s);
      }
      continue;
    }
    // Not due yet: the forecast (forecast.ts) warns ahead when it may not fit.
    if (next > now) continue;
    // Due now. Still waiting on an answer to a question about it: hold the run.
    if (occ?.question !== undefined && occ.due === next && ledger.getQuestion(occ.question)?.status === "open") {
      // Still waiting on the owner; hold the run (it is in the summary as held).
      continue;
    }
    const concern = usageConcern(s, u());
    if (concern) {
      const question = ask(ledger, s, next, concern, timeZone);
      setOcc(ledger, s.id, { due: next, question });
      out.asked.push({ schedule: s, question });
      continue;
    }
    fire(ledger, s, now, u());
    out.run.push(s);
  }
  return out;
}

/** Due schedules, ignoring usage (tests and `orchid schedule run`). */
export function takeDue(ledger: Ledger, now: number, timeZone?: string): Schedule[] {
  return tick(ledger, now, () => ({ level: "ok" }), timeZone).run;
}

/** What one run of a job used: its share of the plan's limit (the rise in the busiest window), and tokens. */
export interface JobRun {
  /** The run's cost in weekly terms: the larger of the weekly rise and the 5-hour rise translated. */
  share?: number;
  /** The window that rose most in those terms: the one the job strains. */
  window?: string;
  tokens?: number;
}

/** Tokens the orchestrator has processed, as the supervisor counts them. */
const tokensSoFar = (ledger: Ledger) => Number(ledger.getSetting("tokens.total") ?? 0);

/**
 * The size one run suggests. Usage share comes first: it is relative to the owner's plan. Tokens
 * stand in when there is no share (no reading, a reset in between, or a rise too small to show).
 */
export function sizeOf(run: JobRun): JobSize | undefined {
  if (run.share !== undefined && run.share > 0) return run.share < 0.03 ? "small" : run.share < 0.1 ? "medium" : run.share < 0.25 ? "large" : "extra-large";
  if (run.tokens !== undefined && run.tokens > 0) return run.tokens < 200_000 ? "small" : run.tokens < 1_000_000 ? "medium" : run.tokens < 4_000_000 ? "large" : "extra-large";
  return undefined;
}

/**
 * The size runs back, or undefined to keep `current`. Up is easy: one run clearly over the current
 * size. Down needs more: the last five runs all at least a size under it.
 */
export function relabel(current: JobSize, runs: JobRun[]): JobSize | undefined {
  const sized = runs.map(sizeOf).filter((x): x is JobSize => x !== undefined);
  if (!sized.length) return undefined;
  const rank = (x: JobSize) => SIZES.indexOf(x);
  const last = sizeOf(runs.at(-1)!);
  if (last && rank(last) > rank(current)) return last;
  const recent = sized.slice(-5);
  if (recent.length === 5) {
    const top = recent.reduce((a, b) => (rank(b) > rank(a) ? b : a));
    if (rank(top) < rank(current)) return top;
  }
  return undefined;
}

/**
 * For repeating jobs, a rough record of what each run used over the hour after it fired (other
 * work shares that hour, so it is rough). Orchid relabels the job's size from it, whoever set it:
 * up after one run clearly over, down only after five runs well under. It never skips a job on it.
 * Returns the jobs it relabelled, for a note in Discord.
 */
export function recordJobUsage(ledger: Ledger, now: number, windows: WindowReading[], ratio = DEFAULT_RATIO): { schedule: Schedule; from?: JobSize; to: JobSize }[] {
  const relabelled: { schedule: Schedule; from?: JobSize; to: JobSize }[] = [];
  for (const s of listSchedules(ledger)) {
    const raw = ledger.getSetting(`schedule.started:${s.id}`);
    if (!raw) continue;
    const start = JSON.parse(raw) as { at: number; windows?: WindowReading[]; tokens?: number };
    if (now - start.at < 3_600_000) continue;
    ledger.setSetting(`schedule.started:${s.id}`, undefined);
    // Each window on its own; one that reset in between says nothing (tokens still count).
    let share: number | undefined;
    let window: string | undefined;
    for (const w of windows) {
      const before = start.windows?.find((x) => x.window === w.window);
      if (!before || before.resetsAt !== w.resetsAt || w.used < before.used) continue;
      const weekly = translate(w.used - before.used, w.window, "seven_day", ratio);
      if (share === undefined || weekly > share) (share = weekly), (window = w.window);
    }
    const tokens = start.tokens !== undefined ? tokensSoFar(ledger) - start.tokens : undefined;
    const run: JobRun = { ...(share !== undefined ? { share, window } : {}), ...(tokens ? { tokens } : {}) };
    const runs = [...(JSON.parse(ledger.getSetting(`schedule.usage:${s.id}`) ?? "[]") as JobRun[]), run].slice(-20);
    ledger.setSetting(`schedule.usage:${s.id}`, JSON.stringify(runs));
    const size = relabel(s.size ?? "medium", runs);
    if (!size) continue;
    const next = { ...s, size, sizeBy: "history" as const };
    ledger.setSetting(key(s.id), JSON.stringify(next));
    ledger.logEvent("schedule.relabelled", { id: s.id, from: s.size ?? "medium", to: size, runs: runs.length }, "schedule");
    relabelled.push({ schedule: next, from: s.size ?? "medium", to: size });
  }
  return relabelled;
}

/** Where a job's size came from, in words (no usage figures: they are too rough to show). */
export function usageHint(ledger: Ledger, id: string): string | undefined {
  const s = getSchedule(ledger, id);
  const runs = (JSON.parse(ledger.getSetting(`schedule.usage:${id}`) ?? "[]") as number[]).length;
  if (s?.sizeBy === "history") return `sized ${s.size} by Orchid from its runs (${runs} so far)`;
  return undefined;
}

export function formatSchedules(ledger: Ledger, now: number, timeZone?: string): string {
  const list = listSchedules(ledger);
  if (!list.length) return 'No schedules. Add one: orchid schedule add "every friday at 5pm" summary';
  return list
    .map((s) => {
      const parsed = parseWhen(s.when);
      const next = s.paused ? "paused" : `next ${new Date(nextFor(ledger, s, now, timeZone)).toLocaleString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
      const hint = usageHint(ledger, s.id);
      return `${s.id}: ${describeWhen(parsed)} (${next}) -> ${s.what}${isBuiltin(s) ? "" : ` [${s.size ?? "medium"}, ${s.priority ?? "normal"} priority]`}${hint ? `\n  ${hint}` : ""}`;
    })
    .join("\n");
}
