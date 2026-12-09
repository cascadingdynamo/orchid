import { type Piece, pieceLane } from "../direction/plan-pieces.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * The fix-lane guard of the first plan (#241): when the owner's answer about the next release is a
 * bug report, which task piece of the first plan is the fix, and what the drafter does about it. One
 * decision from a table, so no state can lead to drafting work that exists or asking the owner twice (#285).
 *
 * Only the first plan counts: the task pieces proposed before the owner accepted the first task
 * piece. Later pieces are later features, and never bring the guard back.
 *
 * A piece's state is its status; an accepted piece whose task was dropped since counts as dropped.
 * Its lane is the task's for an accepted piece (fixed once accepted), else the one it will get (`pieceLane`).
 *
 * The actions:
 * - `silent`: a fix-lane piece stands, or the owner dropped it (they chose), so the guard says nothing at all.
 * - `propose again`: not asked yet, so proposing it again under the same id with `--lane fix` replaces it.
 * - `wait`: asked; the owner decides it. Draft nothing for it.
 * - `settled`: accepted, started or not. Named nothing: the owner decided it, and its lane stays.
 * - `none`: dropped in the feature lane; not a candidate.
 *
 * With no fix-lane piece, every draft and asked piece is named. Only while none of them is asked and
 * none is accepted is the drafter told to draft the fix with `--lane fix`. A failed fix-lane piece is
 * the fix: it is proposed again, and nothing else is said.
 */
export type FixLaneState = "draft" | "failed" | "asked" | "accepted" | "dropped";
export type FixLaneAction = "silent" | "propose again" | "wait" | "settled" | "none";

export const FIX_LANE_TABLE: Record<FixLaneState, { fix: FixLaneAction; other: FixLaneAction }> = {
  draft: { fix: "silent", other: "propose again" },
  failed: { fix: "propose again", other: "propose again" },
  asked: { fix: "silent", other: "wait" },
  accepted: { fix: "silent", other: "settled" },
  dropped: { fix: "silent", other: "none" },
};

/** A task piece's cell: its state and whether it is in (or will get) the fix lane. */
export function fixLaneCell(ledger: Ledger, p: Piece): { state: FixLaneState; fix: boolean } {
  if (p.status !== "accepted") return { state: p.status, fix: pieceLane(p) === "fix" };
  const task = p.task ? ledger.getTask(p.task) : undefined;
  const fix = (task?.lane ?? pieceLane(p)) === "fix";
  return { state: !task || task.status === "dropped" ? "dropped" : "accepted", fix };
}

/** The task pieces of the first plan: proposed before the owner accepted the first task piece. */
export function firstPlanTasks(ledger: Ledger, pieces: readonly Piece[]): Piece[] {
  const tasks = pieces.filter((p) => p.kind === "task");
  const end = ledger.eventsSince(0, "piece.accepted").find((e) => e.payload.kind === "task");
  if (!end) return tasks;
  const before = new Set(ledger.eventsSince(0, "piece.proposed").filter((e) => e.id < end.id).map((e) => e.payload.id));
  return tasks.filter((p) => before.has(p.id));
}

/**
 * Whether the first plan is still being settled: no task piece accepted yet, or a first-plan piece
 * still draft, asked or failed. The one rule for when the bug-report lines and the guard belong in the prompt.
 */
export function firstPlanOpen(ledger: Ledger, pieces: readonly Piece[]): boolean {
  if (!pieces.some((p) => p.kind === "task" && p.status === "accepted")) return true;
  return firstPlanTasks(ledger, pieces).some((p) => p.status === "draft" || p.status === "asked" || p.status === "failed");
}

/** The guard's line for the prompt, or nothing. */
export function fixLaneAdvice(ledger: Ledger, pieces: readonly Piece[]): string[] {
  const rows = firstPlanTasks(ledger, pieces)
    .map((p) => {
      const cell = fixLaneCell(ledger, p);
      return { p, action: FIX_LANE_TABLE[cell.state][cell.fix ? "fix" : "other"], fix: cell.fix };
    })
    .filter((r) => r.action !== "none");
  if (rows.some((r) => r.action === "silent")) return [];
  const failedFixes = rows.filter((r) => r.fix);
  if (failedFixes.length) {
    return failedFixes.map(
      ({ p }) => `- ${p.task} is the fix, but its question could not be asked (${p.reason ?? "no reason recorded"}): propose it again under the same id with \`--lane fix\`, reworded.`,
    );
  }
  const group = (a: FixLaneAction) => rows.filter((r) => r.action === a);
  const again = group("propose again");
  const wait = group("wait");
  const named = rows.filter((r) => r.action === "propose again" || r.action === "wait");
  if (!named.length) return [];
  const ids = (rs: typeof rows) => rs.map((r) => r.p.task).join(", ");
  const which = (rs: typeof rows) => (rs.length > 1 ? "if the fix is among them" : "if it is the fix");
  const be = (rs: typeof rows) => (rs.length > 1 ? "are" : "is");
  const parts = [`- No task piece drafted so far goes to the fix lane (${ids(named)}).`];
  if (again.length) parts.push(`${ids(again)} ${be(again)} not asked yet: ${which(again)}, propose it again under the same id with \`--lane fix\`.`);
  if (wait.length) parts.push(`${ids(wait)} ${be(wait)} already asked: ${which(wait)}, draft nothing for it and wait for the owner's answer.`);
  // A new fix only while no piece of the first plan is before the owner or accepted: never ask twice.
  if (!wait.length && !group("settled").length) {
    parts.push(`${named.length > 1 ? "If none of them is the fix" : `If ${ids(named)} is not the fix`}, draft the fix with \`--lane fix\`, or the owner's bug waits behind usage pacing.`);
  }
  return [parts.join(" ")];
}
