import type { Ledger, Task } from "../ledger/ledger.js";
import { laneFor } from "../streams/lane.js";
import { workState } from "../streams/work-state.js";
import { NEXT_RELEASE } from "./goals.js";

/**
 * What each task serves, who found it, and the notes Orchid keeps instead of tasks. Storage only,
 * with no dependencies beyond the ledger, so the areas that file work (bugs, the sweep, the CLI)
 * can record it without import cycles. The rules for what may be recorded are in serves.ts.
 *
 * Kept in the kv table (`task.serves:<id>`), like a task's kind, so this needs no migration.
 */

export type ServesKind = "goal" | "request" | "bug";

export interface ServesRecord {
  kind: ServesKind;
  /** The goal's name, the owner request's link, or the bug's proof (a link, run:<id> or bug#<n>). */
  ref: string;
  /** For a bug Orchid found: the command or test that fails, and what it showed. */
  repro?: string;
  observed?: string;
}

const KEY = (task: string) => `task.serves:${task}`;
const FOUND = (task: string) => `task.found:${task}`;

/** Who found the work: the owner, or Orchid (an agent, a sweep, a gate or a review). */
export type FoundBy = "owner" | "orchid";

export function setFoundBy(ledger: Ledger, taskId: string, by: FoundBy): void {
  ledger.setSetting(FOUND(taskId), by);
}

export function foundBy(ledger: Ledger, taskId: string): FoundBy | undefined {
  return ledger.getSetting(FOUND(taskId)) as FoundBy | undefined;
}

export function recordServes(ledger: Ledger, taskId: string, rec: ServesRecord, actor?: string): void {
  ledger.setSetting(KEY(taskId), JSON.stringify(rec));
  ledger.logEvent("task.serves", { task: taskId, ...rec }, actor);
}

export function servesOf(ledger: Ledger, taskId: string): ServesRecord | undefined {
  const raw = ledger.getSetting(KEY(taskId));
  return raw ? (JSON.parse(raw) as ServesRecord) : undefined;
}

/**
 * Work Orchid generated itself (a sweep's finding, a recurring bug, a follow-up): into the inbox,
 * in Next release, recorded as Orchid's, and never started until the owner promotes it.
 */
export function addFoundTask(
  ledger: Ledger,
  input: Pick<Task, "id" | "title"> & Partial<Pick<Task, "lane" | "stream_id" | "roadmap_ref" | "parent" | "severity">>,
  serves: ServesRecord,
): Task {
  const task = ledger.addTask({
    id: input.id,
    title: input.title,
    status: "inbox",
    milestone: NEXT_RELEASE,
    lane: laneFor({ lane: input.lane, wording: [input.title], serves }),
    ...(input.stream_id ? { stream_id: input.stream_id } : {}),
    ...(input.roadmap_ref ? { roadmap_ref: input.roadmap_ref } : {}),
    ...(input.parent ? { parent: input.parent } : {}),
    ...(input.severity ? { severity: input.severity } : {}),
  });
  setFoundBy(ledger, task.id, "orchid");
  recordServes(ledger, task.id, serves, "orchid");
  return task;
}

// ---- notes: findings that are not tasks ---------------------------------------------------

export interface FindingNote {
  at: string;
  by: string;
  text: string;
  /** Why it is a note and not a task. */
  why: string;
  /** Where it came from: an agent, the sweep. */
  source: string;
}

/** Record a finding as a note: it shows in the weekly report, never in the inbox or as a poll. */
export function noteFinding(ledger: Ledger, note: Omit<FindingNote, "at">): void {
  ledger.logEvent("finding.noted", { ...note }, note.by);
}

export function notesSince(ledger: Ledger, sinceIso: string): FindingNote[] {
  return ledger
    .listEvents({ kind: "finding.noted", limit: 100_000 })
    .filter((e) => e.ts >= sinceIso)
    .map((e) => ({ at: e.ts, by: String(e.payload.by ?? e.actor), text: String(e.payload.text ?? ""), why: String(e.payload.why ?? ""), source: String(e.payload.source ?? "") }));
}

// ---- precision ------------------------------------------------------------------------------

export interface Precision {
  /** Orchid-found tasks whose work landed on the default branch (landed or verified, workState). */
  fixed: number;
  /** Orchid-found tasks the owner dropped. */
  dropped: number;
  /** Still open (inbox to verifying, or built but not landed). */
  open: number;
}

/** How many of the issues and tasks Orchid found itself were worth fixing. */
export function precision(ledger: Ledger): Precision {
  const p: Precision = { fixed: 0, dropped: 0, open: 0 };
  // Only the tasks Orchid found, by their task.found keys: not a pass over every task (#248).
  for (const { key, value } of ledger.settingsWithPrefix(FOUND(""))) {
    if (value !== "orchid") continue;
    const t = ledger.getTask(key.slice(FOUND("").length));
    if (!t) continue;
    const state = workState(ledger, t);
    if (state === "landed" || state === "verified") p.fixed++;
    else if (t.status === "dropped") p.dropped++;
    else p.open++;
  }
  return p;
}

/** The badge: "🎯 70% (7 fixed, 3 dropped)", or undefined before anything Orchid found was settled. */
export function precisionBadge(p: Precision): string | undefined {
  const settled = p.fixed + p.dropped;
  if (!settled) return undefined;
  return `🎯 ${Math.round((p.fixed / settled) * 100)}% (${p.fixed} fixed, ${p.dropped} dropped)`;
}
