import { describeStreamModes, effectiveMode } from "../ledger/modes.js";
import { recommendationRates } from "../ledger/questions.js";
import { warningLine } from "../ledger/warnings.js";
import { precision, precisionBadge } from "../direction/record.js";
import { activeEditor, holdsSlot, usageBudget } from "./next.js";
export const BOARD_STAGES = ["ready", "running", "verifying", "done"];
/** One row per stream and a column per task stage (design doc, "Names in the feed and board"). */
export function buildBoard(ledger, config) {
    const card = (t) => ({ id: t.id, title: t.title, status: t.status, severity: t.severity, mode: effectiveMode(ledger, config, undefined, t) });
    const tasks = ledger.listTasks();
    const streams = ledger.listStreams().filter((s) => s.status !== "dropped");
    const rows = streams.map((s) => {
        const mine = tasks.filter((t) => t.stream_id === s.id && t.status !== "dropped");
        const stage = (t) => (t.status === "running" || t.status === "verifying" || t.status === "done" ? t.status : "ready");
        const stages = Object.fromEntries(BOARD_STAGES.map((st) => [st, mine.filter((t) => stage(t) === st).map(card)]));
        const editor = activeEditor(ledger, s.id);
        return { stream: s.id, display: s.display_name, lane: s.lane, status: s.status, editor: editor ? { id: editor.id, task: editor.task_id } : null, gates: describeStreamModes(ledger, config, s.id), stages };
    });
    const loose = tasks.filter((t) => !t.stream_id);
    return {
        slots: streams.filter((s) => holdsSlot(ledger, s)).length,
        budget: usageBudget(ledger, config),
        maxStreams: config.maxStreams,
        rows,
        waiting: {
            inbox: loose.filter((t) => t.status === "inbox").map(card),
            planned: loose.filter((t) => t.status === "planned").map(card),
            ready: loose.filter((t) => t.status === "ready" || t.status === "paused").map(card),
        },
        warnings: warningLine(ledger),
        recommendations: recommendationRates(ledger.listQuestions("answered")),
        precision: precisionBadge(precision(ledger)),
    };
}
