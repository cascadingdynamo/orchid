import { pieceLane } from "../direction/plan-pieces.js";
export const FIX_LANE_TABLE = {
    draft: { fix: "silent", other: "propose again" },
    failed: { fix: "propose again", other: "propose again" },
    asked: { fix: "silent", other: "wait" },
    accepted: { fix: "silent", other: "settled" },
    dropped: { fix: "silent", other: "none" },
};
/** A task piece's cell: its state and whether it is in (or will get) the fix lane. */
export function fixLaneCell(ledger, p) {
    if (p.status !== "accepted")
        return { state: p.status, fix: pieceLane(p) === "fix" };
    const task = p.task ? ledger.getTask(p.task) : undefined;
    const fix = (task?.lane ?? pieceLane(p)) === "fix";
    return { state: !task || task.status === "dropped" ? "dropped" : "accepted", fix };
}
/** The task pieces of the first plan: proposed before the owner accepted the first task piece. */
export function firstPlanTasks(ledger, pieces) {
    const tasks = pieces.filter((p) => p.kind === "task");
    const end = ledger.eventsSince(0, "piece.accepted").find((e) => e.payload.kind === "task");
    if (!end)
        return tasks;
    const before = new Set(ledger.eventsSince(0, "piece.proposed").filter((e) => e.id < end.id).map((e) => e.payload.id));
    return tasks.filter((p) => before.has(p.id));
}
/**
 * Whether the first plan is still being settled: no task piece accepted yet, or a first-plan piece
 * still draft, asked or failed. The one rule for when the bug-report lines and the guard belong in the prompt.
 */
export function firstPlanOpen(ledger, pieces) {
    if (!pieces.some((p) => p.kind === "task" && p.status === "accepted"))
        return true;
    return firstPlanTasks(ledger, pieces).some((p) => p.status === "draft" || p.status === "asked" || p.status === "failed");
}
/** The guard's line for the prompt, or nothing. */
export function fixLaneAdvice(ledger, pieces) {
    const rows = firstPlanTasks(ledger, pieces)
        .map((p) => {
        const cell = fixLaneCell(ledger, p);
        return { p, action: FIX_LANE_TABLE[cell.state][cell.fix ? "fix" : "other"], fix: cell.fix };
    })
        .filter((r) => r.action !== "none");
    if (rows.some((r) => r.action === "silent"))
        return [];
    const failedFixes = rows.filter((r) => r.fix);
    if (failedFixes.length) {
        return failedFixes.map(({ p }) => `- ${p.task} is the fix, but its question could not be asked (${p.reason ?? "no reason recorded"}): propose it again under the same id with \`--lane fix\`, reworded.`);
    }
    const group = (a) => rows.filter((r) => r.action === a);
    const again = group("propose again");
    const wait = group("wait");
    const named = rows.filter((r) => r.action === "propose again" || r.action === "wait");
    if (!named.length)
        return [];
    const ids = (rs) => rs.map((r) => r.p.task).join(", ");
    const which = (rs) => (rs.length > 1 ? "if the fix is among them" : "if it is the fix");
    const be = (rs) => (rs.length > 1 ? "are" : "is");
    const parts = [`- No task piece drafted so far goes to the fix lane (${ids(named)}).`];
    if (again.length)
        parts.push(`${ids(again)} ${be(again)} not asked yet: ${which(again)}, propose it again under the same id with \`--lane fix\`.`);
    if (wait.length)
        parts.push(`${ids(wait)} ${be(wait)} already asked: ${which(wait)}, draft nothing for it and wait for the owner's answer.`);
    // A new fix only while no piece of the first plan is before the owner or accepted: never ask twice.
    if (!wait.length && !group("settled").length) {
        parts.push(`${named.length > 1 ? "If none of them is the fix" : `If ${ids(named)} is not the fix`}, draft the fix with \`--lane fix\`, or the owner's bug waits behind usage pacing.`);
    }
    return [parts.join(" ")];
}
