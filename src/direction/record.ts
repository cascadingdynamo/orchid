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

/** The `ref` markPromoted records: an improvement the owner promoted from the inbox, not their own request. */
export const PROMOTED_BY_OWNER = "promoted by the owner";
export const isPromoted = (rec: ServesRecord) => rec.kind === "request" && rec.ref.startsWith(PROMOTED_BY_OWNER);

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
  // What a task serves is one of the facts its admission read: frozen once it is admitted (#286 D2),
  // checked in the write's own transaction (#317).
  ledger.transaction(() => {
    const frozen = admittedLock(ledger, taskId);
    if (frozen) throw new Error(`Refused: what ${taskId} serves is fixed, since ${frozen}.`);
    ledger.setSetting(KEY(taskId), JSON.stringify(rec));
    ledger.logEvent("task.serves", { task: taskId, ...rec }, actor);
  });
}

/** The event a follow-up admitted straight to planned work logs (#286 D2). */
export const TASK_ADMITTED = "task.admitted";

/**
 * Why `taskId`'s admission facts (serves.ts FROZEN_AFTER_ADMISSION) are frozen, or undefined when
 * it was never admitted. Every path that changes one of them asks this; only the owner may go on.
 */
export function admittedLock(ledger: Ledger, taskId: string): string | undefined {
  const e = ledger.eventsSince(0, TASK_ADMITTED).find((x) => x.payload.task === taskId);
  return e ? `it was admitted to planned work on proof of a failure (${String(e.payload.evidence ?? "forge CI")})` : undefined;
}

const EVIDENCE_CLAIM = (identity: string) => `admission.evidence:${identity}`;

/**
 * Let the evidence `identities` (evidence.ts evidenceIdentity: a red commit) admit `taskId`,
 * unless one already admitted another task: one piece of evidence admits at most one follow-up
 * (#286 D2: admission must not scale past its evidence). The claim is keyed to the commit alone,
 * never to a run or a stream, so every run recording the same red commit, under any task or stream
 * label, is the same claim (#317). Checked and claimed in one write transaction; inside fileTask's,
 * it rolls back with the rest. Returns why not, or undefined when the evidence is now the task's.
 */
export function claimEvidence(ledger: Ledger, identities: string[], taskId: string): string | undefined {
  return ledger.transaction(() => {
    for (const id of identities) {
      const by = ledger.getSetting(EVIDENCE_CLAIM(id));
      if (by && by !== taskId) return `the failure on ${id.slice(0, 10)} already admitted ${by}`;
    }
    for (const id of identities) ledger.setSetting(EVIDENCE_CLAIM(id), taskId);
    return undefined;
  });
}

/**
 * Why moving task `taskId` into stream `to` is the owner's, or undefined when anyone may. A task
 * admitted to planned work keeps the stream it was admitted to (#286 D2, #317), but only while it
 * has one: Orchid's own reopen after a revert or a regression (landed.ts, verify.ts) and Not now
 * (not-now.ts) take it out of its stream, and the next stream it opens in is free to choose.
 */
export function streamLock(ledger: Ledger, taskId: string, to: string): string | undefined {
  const t = ledger.getTask(taskId);
  if (!t?.stream_id || t.stream_id === to) return undefined;
  return admittedLock(ledger, taskId);
}

/**
 * The one way an existing task is put in a stream (#317 class 5): `stream open --task` and
 * `orchid next`'s adoption both come here, and a guard test holds that nothing else writes a task's
 * stream but Orchid's own clears to none. Checked and written in one write transaction; when the
 * stream is fixed (streamLock), `allow` is asked with the reason and throws to refuse.
 */
export function assignStream(ledger: Ledger, taskId: string, to: string, allow: (why: string) => void): Task {
  return ledger.transaction(() => {
    const why = streamLock(ledger, taskId, to);
    if (why) allow(why);
    return ledger.updateTask(taskId, { stream_id: to });
  });
}

export function servesOf(ledger: Ledger, taskId: string): ServesRecord | undefined {
  const raw = ledger.getSetting(KEY(taskId));
  return raw ? (JSON.parse(raw) as ServesRecord) : undefined;
}

/**
 * The owner's own words behind a Discord request link: the message the bot relayed (`relay:<id>`,
 * written only for the owner's messages, and updated when they edit it), or undefined when the link
 * is not one. Agent text never gets here: only the control bot writes `relay:` keys (#620).
 */
export function relayedText(ledger: Ledger, ref: string): string | undefined {
  const msg = /\/channels\/[^/]+\/([^/\s]+)\/([^/\s]+)$/.exec(ref);
  const raw = msg ? ledger.getSetting(`relay:${msg[2]}`) : undefined;
  if (!raw) return undefined;
  const r = JSON.parse(raw) as { channelId?: string; text?: string };
  return r.channelId === msg![1] && typeof r.text === "string" ? r.text : undefined;
}

/** The owner's request a task serves, verbatim, when it is a message they sent Orchid (#620). */
export function ownerRequest(ledger: Ledger, taskId: string): { ref: string; text: string } | undefined {
  const rec = servesOf(ledger, taskId);
  const text = rec?.kind === "request" ? relayedText(ledger, rec.ref) : undefined;
  return text?.trim() ? { ref: rec!.ref, text } : undefined;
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
