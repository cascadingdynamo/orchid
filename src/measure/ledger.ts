import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Ledger, type LedgerEvent } from "../ledger/ledger.js";

/**
 * What one measured run's ledger says (#107): the owner's interventions, regressions, the blind
 * reviews, resets and time spent waiting for a usage limit. Counts only: no question text, answer,
 * finding title or note is copied out.
 *
 * The run's ledger file is never opened. It is copied (with its write-ahead log) to a temporary
 * folder and read there, because opening a ledger runs its migrations.
 */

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
}

const INTERVENTIONS = ["question.answered", "owner.action", "gate.forced", "orchid.paused", "orchid.resumed"];
const REGRESSIONS = ["task.regressed", "task.reopened_by_revert", "stream.revert_opened", "bug.reopened"];

/**
 * Owner writes from Discord are also noted as authority.owner_applied. One that names a question
 * repeats the answer already counted; one that names a setting is the only record of that change.
 */
function isIntervention(e: LedgerEvent): boolean {
  if (INTERVENTIONS.includes(e.kind)) return true;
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
  };
}
