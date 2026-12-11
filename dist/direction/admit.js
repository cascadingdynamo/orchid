import { reservedIdReason } from "../ledger/task-ids.js";
import { setTaskKind } from "../ledger/spec.js";
import { kindMix } from "../streams/spike.js";
import { rememberGit } from "./evidence.js";
import { NEXT_RELEASE } from "./goals.js";
import { recordServes, setFoundBy, TASK_ADMITTED } from "./record.js";
import { admitAgentTask, followUpsTag, judgeServes, noteAgentFinding } from "./serves.js";
export function fileTask(ledger, input) {
    // Git before the write lock (#317): the evidence rule asks git about the red commit, so it is
    // judged once here, outside the transaction, keeping git's answers; inside, the whole judgment and
    // the claim run again under the lock from those answers, and a git question the first look did
    // not ask is answered "cannot tell" (evidence.ts rememberGit), so git never runs while it is held.
    const ctx = rememberGit(input.ctx);
    const judge = (dry) => {
        const t = input.task;
        const claim = input.serves ?? (t.milestone ? `goal:${t.milestone}` : undefined);
        return admitAgentTask(ledger, ctx, { task: t.id, serves: claim, repro: input.repro, observed: input.observed, wanted: t.status ?? "inbox", milestone: t.milestone, parent: t.parent, kind: input.kind ?? "normal", stream: t.stream_id, hold: input.hold, reviewed: input.reviewed, dry });
    };
    if (input.by.agent)
        judge(true);
    ctx.git.sealed = true;
    return ledger.transaction(() => {
        const t = input.task;
        if (ledger.getTask(t.id))
            throw new Error(`Task ${t.id} already exists`);
        const reserved = input.generated ? undefined : reservedIdReason(ledger, t.id);
        if (reserved)
            throw new Error(`Refused: ${reserved}.`);
        let status = t.status;
        let milestone = t.milestone;
        let stream = t.stream_id;
        let serves;
        let admitted;
        let hint;
        if (input.by.agent) {
            const a = judge(false);
            if (a.note)
                return { note: noteAgentFinding(ledger, t.title, input.by.noteAs ?? input.by.id, a.note) };
            status = input.hold ? "inbox" : a.status;
            milestone = a.milestone;
            serves = a.record;
            admitted = a.admitted;
            hint = a.hint ? `${t.id} waits in ${NEXT_RELEASE} until the owner promotes it. ${a.hint}` : undefined;
            // An admitted fix is worked where the failure is.
            if (admitted)
                stream = admitted.stream;
            // A review's correction that was not admitted waits for the owner outside the stream it was found in.
            else if (input.reviewed)
                stream = undefined;
        }
        else if (input.serves) {
            const v = judgeServes(ledger, { serves: input.serves, repro: input.repro, observed: input.observed }, true);
            if (!("ok" in v) || !v.ok)
                throw new Error("hint" in v ? v.hint : "That is not something a task can serve.");
            serves = v.record;
        }
        else
            serves = { kind: "request", ref: "added by the owner" };
        const mixed = stream ? kindMix(ledger, stream, [{ task: t.id, spike: input.kind === "spike" }]) : undefined;
        if (mixed)
            throw new Error(`Refused: ${mixed}`);
        const task = ledger.addTask({ ...t, status, milestone, stream_id: stream });
        setFoundBy(ledger, task.id, input.by.agent ? "orchid" : "owner");
        if (serves)
            recordServes(ledger, task.id, serves, input.by.id);
        if (input.kind)
            setTaskKind(ledger, task.id, input.kind);
        const cap = t.parent ? followUpCap(ledger, t.parent, input.followUpCap) : undefined;
        // Admitted to planned work under its parent's goal: a notice with Drop, nothing to answer.
        if (admitted)
            ledger.logEvent(TASK_ADMITTED, { task: task.id, goal: admitted.goal, parent: admitted.parent, evidence: admitted.evidence, runs: admitted.runs }, input.by.id);
        return { task: ledger.getTask(task.id), ...(admitted ? { admitted } : {}), ...(hint ? { hint } : {}), ...(cap ? { cap } : {}) };
    });
}
/** A feature that has collected `cap` open follow-ups pauses for the owner's review: the question asked, if this add reached it. */
function followUpCap(ledger, parentId, cap) {
    const parent = ledger.getTask(parentId);
    // A done parent has nothing to pause; its findings wait in the inbox one by one.
    if (!parent || !cap || parent.status === "done")
        return undefined;
    const children = ledger.listTasks().filter((t) => t.parent === parentId && t.status !== "done" && t.status !== "dropped");
    if (children.length < cap || parent.status === "blocked")
        return undefined;
    if (ledger.listQuestions("open").some((q) => q.agent_id === followUpsTag(parentId)))
        return undefined;
    const q = ledger.askQuestion({
        agent_id: followUpsTag(parentId),
        text: `${parentId} (${parent.title}) has ${children.length} open follow-ups: ${children.map((c) => c.id).join(", ")}. It is paused until you review them. Carry on?`,
        // A re-plan is an outcome Orchid carries out; "I'll look" hands the review back to the owner (#285 F4).
        options: ["Re-plan with the follow-ups", "Carry on", "Drop the follow-ups", "I'll look"],
        recommend: "Re-plan with the follow-ups",
        why: `${children.length} follow-ups on one task usually means its scope grew; a re-plan folds them into its plan, so the scope is checked once.`,
    });
    ledger.updateTask(parentId, { status: "blocked" });
    ledger.logEvent("task.followup_cap", { task: parentId, children: children.map((c) => c.id), question: q.id });
    return { parent: parentId, question: q.id, children: children.map((c) => c.id) };
}
