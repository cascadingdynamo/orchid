import { describeStreamModes, effectiveMode } from "../ledger/modes.js";
import { recommendationRates } from "../ledger/questions.js";
import { warningLine } from "../ledger/warnings.js";
import { precision, precisionBadge } from "../direction/record.js";
import { activeEditor, holdsSlot, usageBudget } from "./next.js";
import { workState } from "./work-state.js";
import { landedOutcomes, reworkLine, reworkRatio } from "./rework.js";
/** Finished work is split into built, landed and verified (work-state.ts); there is no done column. */
export const BOARD_STAGES = ["ready", "running", "verifying", "built", "landed", "verified"];
/** Column headings where the stage key reads wrong next to "verified". */
export const STAGE_LABELS = { ready: "ready", running: "running", verifying: "in review", built: "built", landed: "landed", verified: "verified" };
/** One row per stream and a column per task stage (design doc, "Names in the feed and board"). */
export function buildBoard(ledger, config) {
    const card = (t) => ({ id: t.id, title: t.title, status: t.status, severity: t.severity, mode: effectiveMode(ledger, config, undefined, t) });
    const tasks = ledger.listTasks();
    const streams = ledger.listStreams().filter((s) => s.status !== "dropped");
    const rows = streams.map((s) => {
        const mine = tasks.filter((t) => t.stream_id === s.id && t.status !== "dropped");
        const stage = (t) => (t.status === "done" ? workState(ledger, t) : t.status === "running" || t.status === "verifying" ? t.status : "ready");
        const stages = Object.fromEntries(BOARD_STAGES.map((st) => [st, mine.filter((t) => stage(t) === st).map(card)]));
        const editor = activeEditor(ledger, s.id);
        return { stream: s.id, display: s.display_name, lane: s.lane, status: s.status, editor: editor ? { id: editor.id, task: editor.task_id } : null, gates: describeStreamModes(ledger, config, s.id), rework: reworkLine(reworkRatio(ledger, s.id), landedOutcomes(ledger, s.id)), stages };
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
