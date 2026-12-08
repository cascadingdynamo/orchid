import { pieceLane } from "../direction/plan-pieces.js";
export const FIX_LANE_TABLE = {
    draft: { fix: "fix drafted", other: "propose again" },
    failed: { fix: "propose again", other: "propose again" },
    asked: { fix: "fix drafted", other: "wait" },
    accepted: { fix: "fix drafted", other: "set lane" },
    "under way": { fix: "fix drafted", other: "leave" },
    dropped: { fix: "none", other: "none" },
};
const NOT_STARTED = new Set(["inbox", "planned", "ready"]);
/** A task piece's cell: its state and whether it is in (or will get) the fix lane. */
export function fixLaneCell(ledger, p) {
    if (p.status !== "accepted")
        return { state: p.status, fix: pieceLane(p) === "fix" };
    const task = p.task ? ledger.getTask(p.task) : undefined;
    if (!task || task.status === "dropped")
        return { state: "dropped", fix: pieceLane(p) === "fix" };
    return { state: NOT_STARTED.has(task.status) && !task.stream_id ? "accepted" : "under way", fix: task.lane === "fix" };
}
function fixLaneRows(ledger, pieces) {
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
export function fixLaneActionable(ledger, pieces) {
    const rows = fixLaneRows(ledger, pieces);
    return !rows.some((r) => r.action === "fix drafted") && rows.some((r) => r.action === "set lane" || (r.fix && r.action === "propose again"));
}
/** The guard's line for the prompt, or nothing. `cmd` is how the orchestrator runs orchid. */
export function fixLaneAdvice(ledger, pieces, cmd) {
    const rows = fixLaneRows(ledger, pieces);
    if (!rows.length || rows.some((r) => r.action === "fix drafted"))
        return [];
    const failedFixes = rows.filter((r) => r.fix);
    if (failedFixes.length) {
        return failedFixes.map(({ p }) => `- ${p.task} is the fix, but its question could not be asked (${p.reason ?? "no reason recorded"}): propose it again under the same id with \`--lane fix\`, reworded.`);
    }
    const ids = (rs) => rs.map((r) => r.p.task).join(", ");
    const which = (rs) => (rs.length > 1 ? "if the fix is among them" : "if it is the fix");
    const be = (rs) => (rs.length > 1 ? "are" : "is");
    const group = (a) => rows.filter((r) => r.action === a);
    const parts = [`- No task piece drafted so far goes to the fix lane (${ids(rows)}).`];
    const again = group("propose again");
    if (again.length)
        parts.push(`${ids(again)} ${be(again)} not asked yet: ${which(again)}, propose it again under the same id with \`--lane fix\`.`);
    const wait = group("wait");
    if (wait.length)
        parts.push(`${ids(wait)} ${be(wait)} already asked: ${which(wait)}, draft nothing for it and wait for the owner's answer.`);
    const relane = group("set lane");
    if (relane.length) {
        const how = relane.length > 1
            ? `\`${cmd} plan propose-task <id> "<title>" --goal "<goal>" --lane fix\` with its accepted title and goal`
            : `\`${cmd} plan propose-task ${relane[0].p.task} "${relane[0].p.name}" --goal "${relane[0].p.goal}" --lane fix\``;
        parts.push(`${ids(relane)} ${be(relane)} accepted and not started: ${which(relane)}, give it the fix lane with ${how}; the owner is not asked again.`);
    }
    const leave = group("leave");
    if (leave.length)
        parts.push(`${ids(leave)} ${be(leave)} already under way: ${which(leave)}, draft nothing for it.`);
    parts.push(`${rows.length > 1 ? "If none of them is the fix" : `If ${ids(rows)} is not the fix`}, draft the fix with \`--lane fix\`, or the owner's bug waits behind usage pacing.`);
    return [parts.join(" ")];
}
