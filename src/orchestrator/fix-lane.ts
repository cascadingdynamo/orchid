import { type Piece, pieceLane } from "../direction/plan-pieces.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * The fix-lane guard of the first plan (#241): when the owner's answer about the next release is a
 * bug report, which task piece is the fix, and what the drafter does about it. One decision from a
 * table, so no state can lead to drafting work that exists or asking the owner twice (#285).
 *
 * A piece's state is its status, with an accepted piece split by its task: `accepted` while the
 * task has not started (its lane can still change), `under way` once it has (or is done). Its lane
 * is the task's for an accepted piece, else the one it will get (`pieceLane`).
 *
 * The actions:
 * - `fix drafted`: a fix-lane piece exists, so the guard says nothing at all.
 * - `propose again`: not asked yet, so proposing it again under the same id with `--lane fix` replaces it.
 * - `wait`: asked; the owner decides it. Draft nothing for it; once accepted it is `set lane`.
 * - `set lane`: accepted, not started; `plan propose-task` with its accepted title, goal and `--lane fix` moves its task.
 * - `leave`: under way; its lane stays, and nothing is drafted for it.
 * - `none`: dropped, by the owner or with its task; not a candidate.
 *
 * With no fix-lane piece, every feature-lane candidate is named, and then: if none of them is the
 * fix, draft it with `--lane fix`. A failed fix-lane piece is the fix: it is proposed again, and
 * nothing else is said.
 */
export type FixLaneState = "draft" | "failed" | "asked" | "accepted" | "under way" | "dropped";
export type FixLaneAction = "fix drafted" | "propose again" | "wait" | "set lane" | "leave" | "none";

export const FIX_LANE_TABLE: Record<FixLaneState, { fix: FixLaneAction; other: FixLaneAction }> = {
  draft: { fix: "fix drafted", other: "propose again" },
  failed: { fix: "propose again", other: "propose again" },
  asked: { fix: "fix drafted", other: "wait" },
  accepted: { fix: "fix drafted", other: "set lane" },
  "under way": { fix: "fix drafted", other: "leave" },
  dropped: { fix: "none", other: "none" },
};

const NOT_STARTED = new Set(["inbox", "planned", "ready"]);

/** A task piece's cell: its state and whether it is in (or will get) the fix lane. */
export function fixLaneCell(ledger: Ledger, p: Piece): { state: FixLaneState; fix: boolean } {
  if (p.status !== "accepted") return { state: p.status, fix: pieceLane(p) === "fix" };
  const task = p.task ? ledger.getTask(p.task) : undefined;
  if (!task || task.status === "dropped") return { state: "dropped", fix: pieceLane(p) === "fix" };
  return { state: NOT_STARTED.has(task.status) && !task.stream_id ? "accepted" : "under way", fix: task.lane === "fix" };
}

function fixLaneRows(ledger: Ledger, pieces: readonly Piece[]) {
  return pieces
    .filter((p) => p.kind === "task")
    .map((p) => {
      const cell = fixLaneCell(ledger, p);
      return { p, action: FIX_LANE_TABLE[cell.state][cell.fix ? "fix" : "other"], fix: cell.fix };
    })
    .filter((r) => r.action !== "none");
}

/**
 * Whether the drafter can still put the fix in the fix lane without drafting anything new: no
 * fix-lane piece stands, and an accepted task that has not started can have its lane set, or a
 * failed fix piece can be proposed again. With no piece open, the first plan shows the guard only then.
 */
export function fixLaneActionable(ledger: Ledger, pieces: readonly Piece[]): boolean {
  const rows = fixLaneRows(ledger, pieces);
  return !rows.some((r) => r.action === "fix drafted") && rows.some((r) => r.action === "set lane" || (r.fix && r.action === "propose again"));
}

/** The guard's line for the prompt, or nothing. `cmd` is how the orchestrator runs orchid. */
export function fixLaneAdvice(ledger: Ledger, pieces: readonly Piece[], cmd: string): string[] {
  const rows = fixLaneRows(ledger, pieces);
  if (!rows.length || rows.some((r) => r.action === "fix drafted")) return [];
  const failedFixes = rows.filter((r) => r.fix);
  if (failedFixes.length) {
    return failedFixes.map(
      ({ p }) => `- ${p.task} is the fix, but its question could not be asked (${p.reason ?? "no reason recorded"}): propose it again under the same id with \`--lane fix\`, reworded.`,
    );
  }
  const ids = (rs: typeof rows) => rs.map((r) => r.p.task).join(", ");
  const which = (rs: typeof rows) => (rs.length > 1 ? "if the fix is among them" : "if it is the fix");
  const be = (rs: typeof rows) => (rs.length > 1 ? "are" : "is");
  const group = (a: FixLaneAction) => rows.filter((r) => r.action === a);
  const parts = [`- No task piece drafted so far goes to the fix lane (${ids(rows)}).`];
  const again = group("propose again");
  if (again.length) parts.push(`${ids(again)} ${be(again)} not asked yet: ${which(again)}, propose it again under the same id with \`--lane fix\`.`);
  const wait = group("wait");
  if (wait.length) parts.push(`${ids(wait)} ${be(wait)} already asked: ${which(wait)}, draft nothing for it and wait for the owner's answer.`);
  const relane = group("set lane");
  if (relane.length) {
    const how =
      relane.length > 1
        ? `\`${cmd} plan propose-task <id> "<title>" --goal "<goal>" --lane fix\` with its accepted title and goal`
        : `\`${cmd} plan propose-task ${relane[0]!.p.task} "${relane[0]!.p.name}" --goal "${relane[0]!.p.goal}" --lane fix\``;
    parts.push(`${ids(relane)} ${be(relane)} accepted and not started: ${which(relane)}, give it the fix lane with ${how}; the owner is not asked again.`);
  }
  const leave = group("leave");
  if (leave.length) parts.push(`${ids(leave)} ${be(leave)} already under way: ${which(leave)}, draft nothing for it.`);
  parts.push(`${rows.length > 1 ? "If none of them is the fix" : `If ${ids(rows)} is not the fix`}, draft the fix with \`--lane fix\`, or the owner's bug waits behind usage pacing.`);
  return [parts.join(" ")];
}
