import { copyFileSync, existsSync, rmSync } from "node:fs";
import { scratchDir } from "../git/scratch.js";
import path from "node:path";
import { Ledger, type LedgerEvent, type Question } from "../ledger/ledger.js";
import { questionTaskId } from "../ledger/questions.js";
import { isInboxClick, isIntervention, ownerDecisions, type OwnerDecisions } from "./decisions.js";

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
  /** The owner's decisions, each once however many records it left (#711). Runs collected before `decisions` was kept hold the records' total here. */
  interventions: number;
  /** The records those decisions left, by kind: answers, owner actions, forced gates, pauses and resumes, inbox clicks, settings applied from Discord. */
  interventionKinds: Record<string, number>;
  /** How the decisions divide. Missing from runs collected before v0.7.1. */
  decisions?: OwnerDecisions;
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
  /** Sessions cleared (a context reset), and compactions recorded. */
  resets: number;
  compactions: number;
  /** Orchestrator sessions that died while Orchid ran. Runs collected before `endings` was kept count every ending recorded as a crash here. */
  crashes: number;
  /** The endings that are no such crash (#711). Missing from runs collected before v0.7.1. */
  endings?: SessionEndings;
  /** Usage-limit waits started, and the time from each to its resume (a wait never resumed adds nothing). */
  limitWaits: number;
  limitWaitMs: number;
  /** Every Claude session the ledger knows (orchestrator sessions and agents'), to find their transcripts. */
  sessionIds: string[];
  /** What the run asked of the owner (#285 F7). Missing from runs collected before it was kept. */
  ownerLoad?: OwnerLoad;
}

export interface SessionEndings {
  /** Workers whose session failed while Orchid ran. Never recorded as a crash, so no earlier report counted them. */
  workersFailed: number;
  /** Workers cut off when Orchid itself was stopped, as its supervisor recorded: recorded as crashes by the next start. */
  planned: number;
  /** Recorded as crashes with nothing that says how they ended (a kill, a power cut, a first turn that died and halted Orchid). */
  unknown: number;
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

const REGRESSIONS = ["task.regressed", "task.reopened_by_revert", "stream.revert_opened", "bug.reopened"];

export function measureLedger(file: string): LedgerMeasure {
  if (!existsSync(file)) throw new Error(`No ledger at ${file}.`);
  const tmp = scratchDir("orchid-measure-");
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
  const decisions = ownerDecisions(events);
  const { crashes, ...endings } = sessionEndings(events);

  return {
    interventions: Object.values(decisions.kinds).reduce((a, b) => a + b, 0),
    interventionKinds,
    decisions,
    questionsAnswered: answered.length,
    recommendationTaken: answered.filter((q) => q.recommend_taken === true).length,
    regressions: events.filter((e) => REGRESSIONS.includes(e.kind)).length,
    blindReviews: reviewed.length,
    blindFindings: count("stream.blind_finding"),
    flaggedApproved: reviewed.filter((e) => e.payload.flagged_approved === true).length,
    verifications: { ok: count("task.verified", (e) => e.payload.ok === true), gaps: count("task.verified", (e) => e.payload.ok !== true) },
    resets: count("session.ended", (e) => e.payload.reason === "clear"),
    compactions: count("session.compacted"),
    crashes,
    endings,
    limitWaits,
    limitWaitMs,
    sessionIds: [...new Set([...sessions, ...agentSessions])].sort(),
    ownerLoad: ownerLoad(ledger, events, answered),
  };
}

/**
 * Every session.ended recorded as a crash, by what the ledger shows of how it ended (#711):
 * - An orchestrator's is a crash when Orchid was running to see it: it recorded the session's last
 *   size, set out to restart it, or started the next one because of it. The next start records one it
 *   finds open the same way but with none of these, so how that one ended is unknown.
 * - A worker's is always the next start settling a worker the last run left (giveBackLost in
 *   src/supervisor/supervisor.ts). It was planned only if that run's orchestrator session ended as a
 *   `stop`, none was open since, and neither a usage limit nor a run that ended unknown had cut the
 *   worker off before that. One that had ended by itself was not cut off (v0.5 left its session open). Only sessions
 *   the same actor started count: the owner's own Claude Code sessions, recorded by their hooks, say
 *   nothing about the daemon.
 */
function sessionEndings(events: LedgerEvent[]): SessionEndings & { crashes: number } {
  const n = { crashes: 0, workersFailed: 0, planned: 0, unknown: 0 };
  const workers = new Set(events.filter((e) => e.kind.startsWith("worker.")).map((e) => e.payload.session));
  const startedBy = new Map<unknown, string>();
  const runs = new Map<string, { open: Set<unknown>; last?: unknown }>();
  const workerStarted = new Map<unknown, number>();
  const finished = new Set<unknown>();
  /** Where workers were last cut off by something other than a stop. */
  let cutOff = -1;
  for (const [i, e] of events.entries()) {
    const { id, reason } = e.payload;
    if (e.kind === "session.started") {
      startedBy.set(id, e.actor);
      if (!runs.has(e.actor)) runs.set(e.actor, { open: new Set() });
      runs.get(e.actor)!.open.add(id);
    } else if (e.kind === "session.ended") {
      const run = runs.get(startedBy.get(id) ?? "");
      run?.open.delete(id);
      if (run) run.last = reason;
      if (reason !== "crash" || finished.has(id)) continue;
      if (workers.has(id)) {
        const left = runs.get(e.actor);
        if (left?.last === "stop" && !left.open.size && cutOff < (workerStarted.get(id) ?? 0)) n.planned++;
        else n.unknown++;
      } else {
        const next = events.slice(i).find((x) => (x.kind === "session.started" && x.actor === e.actor) || (x.kind === "actor.trace" && x.actor === "crashRestart"));
        if (typeof e.payload.tokens_at_end === "number" || next?.kind === "actor.trace" || next?.payload.source === "crash") n.crashes++;
        else {
          n.unknown++;
          cutOff = i;
        }
      }
    } else if (e.kind === "worker.started") {
      workerStarted.set(e.payload.session, i);
      finished.delete(e.payload.session);
    } else if (e.kind === "usage.limited") {
      cutOff = i;
    } else if (e.kind === "worker.ended" && e.payload.was === undefined) {
      // `was` marks a worker the next start settled: its ending is judged above.
      finished.add(e.payload.session);
      if (e.payload.ok === false) n.workersFailed++;
    }
  }
  return n;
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
