import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DISCORD_OWNER_LABEL } from "../authority/applied.js";
import { Ledger, type LedgerEvent, type Question } from "../ledger/ledger.js";
import { questionTaskId } from "../ledger/questions.js";

/**
 * What one measured run's ledger says (#107): the owner's interventions, regressions, the blind
 * reviews, resets and time spent waiting for a usage limit. Counts only: no question text, answer,
 * finding title or note is copied out.
 *
 * The run's ledger file is never opened. It is copied (with its write-ahead log) to a temporary
 * folder and read there, because opening a ledger runs its migrations.
 */

/**
 * One event per message Orchid sends the owner: a Discord post and a push (#285 F7). They are
 * many, so readers of the whole log that do not count them (the work summary, recall) skip them.
 */
export const SENT_EVENTS = ["discord.posted", "push.sent"] as const;

export interface LedgerMeasure {
  /** The owner acting: answers, owner actions, forced gates, pauses and resumes, settings applied from Discord. */
  interventions: number;
  interventionKinds: Record<string, number>;
  questionsAnswered: number;
  /** Of those answered, how many took the asker's recommended answer. */
  recommendationTaken: number;
  /** Regressions caught, reverts opened, tasks reopened by a revert, bugs reopened. */
  regressions: number;
  /** Blind reviews finished, findings they recorded, and clean reviews that flagged something anyway. */
  blindReviews: number;
  blindFindings: number;
  flaggedApproved: number;
  /** Done-when verifications: every point checked, or some left unchecked. */
  verifications: { ok: number; gaps: number };
  /** Sessions cleared (a context reset), crashed, and compactions recorded. */
  resets: number;
  crashes: number;
  compactions: number;
  /** Usage-limit waits started, and the time from each to its resume (a wait never resumed adds nothing). */
  limitWaits: number;
  limitWaitMs: number;
  /** Every Claude session the ledger knows (orchestrator sessions and agents'), to find their transcripts. */
  sessionIds: string[];
  /** What the run asked of the owner (#285 F7). Missing from runs collected before it was kept. */
  ownerLoad?: OwnerLoad;
}

/**
 * The owner-load line: what the run put in front of the owner and what they did. Context for the
 * owner, not a score: a taken recommendation never shows on its own that a question was unneeded.
 */
export interface OwnerLoad {
  /** Questions asked, by kind (confirm, choose, text, poll, action). */
  questionsByKind: Record<string, number>;
  /** Questions refused because the owner had already answered them. */
  refusedRepeats: number;
  /** Promote, Drop and Merge pressed on inbox cards. */
  inboxClicks: number;
  /** @owner reminders sent. */
  reminders: number;
  /** Discord posts and push notifications sent. */
  posts: number;
  pushes: number;
  /** The median time from a question to the owner's answer, in minutes; null with no answers. */
  medianAnswerMinutes: number | null;
  /** Tasks that waited on a question about them. */
  tasksHeld: number;
}

const INTERVENTIONS = ["question.answered", "owner.action", "gate.forced", "orchid.paused", "orchid.resumed"];
/** An inbox card's buttons, recorded as the owner's own events (src/discord/control.ts). */
const INBOX_CLICKS = ["task.promoted", "task.dropped", "task.merged"];
const isInboxClick = (e: LedgerEvent) => INBOX_CLICKS.includes(e.kind) && e.actor === DISCORD_OWNER_LABEL;
const REGRESSIONS = ["task.regressed", "task.reopened_by_revert", "stream.revert_opened", "bug.reopened"];

/**
 * Owner writes from Discord are also noted as authority.owner_applied. One that names a question
 * repeats the answer already counted; one that names a setting is the only record of that change.
 */
function isIntervention(e: LedgerEvent): boolean {
  if (INTERVENTIONS.includes(e.kind) || isInboxClick(e)) return true;
  return e.kind === "authority.owner_applied" && String(e.payload.what ?? "").startsWith("setting:");
}

export function measureLedger(file: string): LedgerMeasure {
  if (!existsSync(file)) throw new Error(`No ledger at ${file}.`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "orchid-measure-"));
  const copy = path.join(tmp, "orchid.db");
  // The log first, then the database: a checkpoint between the two moves pages from the log into
  // the database, so the database copied after it still holds them. Copied the other way round,
  // those pages could be in neither copy. The arm must be stopped all the same (collectRun).
  if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${copy}-wal`);
  copyFileSync(file, copy);
  const ledger = new Ledger(copy);
  try {
    return read(ledger);
  } finally {
    ledger.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function read(ledger: Ledger): LedgerMeasure {
  const events = ledger.eventsSince(0);
  const count = (kind: string, test: (e: LedgerEvent) => boolean = () => true) => events.filter((e) => e.kind === kind && test(e)).length;
  const interventionKinds: Record<string, number> = {};
  for (const e of events.filter(isIntervention)) interventionKinds[e.kind] = (interventionKinds[e.kind] ?? 0) + 1;

  let limitWaits = 0;
  let limitWaitMs = 0;
  let waitingSince: number | undefined;
  for (const e of events) {
    if (e.kind === "usage.limited") {
      limitWaits++;
      waitingSince ??= Date.parse(e.ts);
    } else if (e.kind === "usage.resumed" && waitingSince !== undefined) {
      limitWaitMs += Math.max(0, Date.parse(e.ts) - waitingSince);
      waitingSince = undefined;
    }
  }

  const answered = ledger.listQuestions("answered").filter((q) => q.answered_by === "owner");
  const sessions = (ledger.db.prepare("SELECT id FROM sessions").all() as { id: string }[]).map((r) => r.id);
  const agentSessions = ledger.listAgents().flatMap((a) => (a.session_id ? [a.session_id] : []));
  const reviewed = events.filter((e) => e.kind === "stream.reviewed" && e.payload.blind === true);
  const ended = (reason: string) => count("session.ended", (e) => e.payload.reason === reason);

  return {
    interventions: Object.values(interventionKinds).reduce((a, b) => a + b, 0),
    interventionKinds,
    questionsAnswered: answered.length,
    recommendationTaken: answered.filter((q) => q.recommend_taken === true).length,
    regressions: events.filter((e) => REGRESSIONS.includes(e.kind)).length,
    blindReviews: reviewed.length,
    blindFindings: count("stream.blind_finding"),
    flaggedApproved: reviewed.filter((e) => e.payload.flagged_approved === true).length,
    verifications: { ok: count("task.verified", (e) => e.payload.ok === true), gaps: count("task.verified", (e) => e.payload.ok !== true) },
    resets: ended("clear"),
    crashes: ended("crash"),
    compactions: count("session.compacted"),
    limitWaits,
    limitWaitMs,
    sessionIds: [...new Set([...sessions, ...agentSessions])].sort(),
    ownerLoad: ownerLoad(ledger, events, answered),
  };
}

function ownerLoad(ledger: Ledger, events: LedgerEvent[], answered: Question[]): OwnerLoad {
  const questions = ledger.listQuestions();
  const questionsByKind: Record<string, number> = {};
  for (const q of questions) questionsByKind[q.kind] = (questionsByKind[q.kind] ?? 0) + 1;
  const minutes = answered.filter((q) => q.answered_at).map((q) => (Date.parse(q.answered_at!) - Date.parse(q.created_at)) / 60_000);
  const held = new Set(questions.map((q) => questionTaskId(q, (a) => ledger.getAgent(a)?.task_id)).filter((t): t is string => !!t));
  const count = (kind: string) => events.filter((e) => e.kind === kind).length;
  return {
    questionsByKind,
    refusedRepeats: count("question.repeat_refused"),
    inboxClicks: events.filter(isInboxClick).length,
    reminders: count("question.reminded"),
    posts: count(SENT_EVENTS[0]),
    pushes: count(SENT_EVENTS[1]),
    medianAnswerMinutes: minutes.length ? median(minutes) : null,
    tasksHeld: held.size,
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
