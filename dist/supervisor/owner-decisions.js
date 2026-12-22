import { intentTag, INTENT_KINDS } from "../direction/intent.js";
import { listGoals } from "../direction/goals.js";
import { listPieces } from "../direction/plan-pieces.js";
import { DISCORD_OWNER_LABEL } from "../authority/applied.js";
import { ORCHID_SUPERVISOR_ASKER } from "../authority/index.js";
import { TERMINAL_ASKER } from "../ledger/answer-how.js";
import { AGENT_STATUS_HOLDS_SESSION } from "../ledger/schema.js";
import { draftCommands, firstPlanWaiting } from "../orchestrator/prompt.js";
import { reviewOf } from "../streams/blind-review.js";
import { askedAbout, questionAgent, taskWaitsFor } from "../streams/worker-status.js";
import { ENV_CAUSES, envTag } from "../streams/env-hold.js";
/**
 * What the owner decided that the orchestrator has not been told. "Delivered" is one durable fact,
 * apart from "acted on" (questions.acted_at): the id of the last ledger event the orchestrator has
 * read, moved only once the turn that read it ended. The ledger is the queue, so a decision made
 * while Orchid is stopped, paused, clearing or mid-turn waits here, and a crash repeats one rather
 * than loses it (docs/decisions/2026-12-11-owner-decisions-are-delivered-once.md).
 */
export const DELIVERED_KEY = "owner.delivered";
/** The first-plan draft notice went out (#495). */
export const DRAFT_NOTICE_KEY = "intent.draftNoticed";
/** Every event told this way: an owner's decision, what came of it, and landed work that failed its check. A new one the owner causes goes here. */
export const OWNER_DECISION_EVENTS = [
    "question.answered", "owner.action", "task.promoted", "task.dropped", "task.merged",
    "task.retry_requested", "stream.merged_locally", "stream.merge_held", "stream.not_now", "intent.applied", "task.verify_failed",
];
/** Orchid's own questions whose answer it carries out itself; the orchestrator hears it so as to carry on. */
const ORCHID_APPLIES = /^(piece|archive|skill-proposal|decision-merge|release|land):/;
/** One command's approval: the command takes the answer itself (src/authority/approval.ts). */
const APPROVAL = /^approval:/;
/** Orchid's own questions that concern only its own process: it acts on the answer and tells the orchestrator what follows. */
const ORCHID_ALONE = /^(orchid-update|schedule):/;
/**
 * Whether telling the orchestrator is what acts on this answer, so a later change goes to it as a new
 * decision. Not one Orchid carries out, or an approval its command still has to take: those act on it.
 */
export const tellingActs = (q) => !ORCHID_APPLIES.test(q.agent_id ?? "") && !APPROVAL.test(q.agent_id ?? "");
/** Whether the orchestrator need not hear this answer, because Orchid or the asking agent already has it. */
function notForOrchestrator(q, firstPlan) {
    const asker = q.agent_id ?? "";
    if (asker === ORCHID_SUPERVISOR_ASKER || ORCHID_ALONE.test(asker))
        return true;
    if (ENV_CAUSES.some((c) => asker === envTag(c)))
        return true;
    // The agent whose command waited for this has run it, or was told no.
    if (APPROVAL.test(asker))
        return !!q.acted_at;
    // Told once applied, with the drafting commands (intent.applied).
    if (INTENT_KINDS.some((k) => asker === intentTag(k)))
        return firstPlan;
    return asker === TERMINAL_ASKER && q.answer === "Declined";
}
/** The owner's own move. Not "terminal", which may be an agent that dropped its variables (src/authority/actor.ts). */
const byOwner = (e) => e.actor === DISCORD_OWNER_LABEL || e.actor === "owner";
/** How long a command still waiting on its approval has to take the answer itself (it looks every second) before the orchestrator is told. */
const APPROVAL_GRACE_MS = 5000;
export function ownerDecisions(ledger, cmd, since, now) {
    const events = ledger.eventsSince(since);
    const lines = [];
    const answered = [];
    const applied = [];
    const firstPlan = !ledger.getSetting(DRAFT_NOTICE_KEY) && !listGoals(ledger).length && !listPieces(ledger).length;
    let last = since;
    read: for (const e of events) {
        const p = e.payload;
        const task = () => {
            const t = ledger.getTask(String(p.task));
            return `${String(p.task)}${t ? ` ("${t.title}")` : ""}`;
        };
        switch (e.kind) {
            case "question.answered": {
                const q = ledger.getQuestion(Number(p.id));
                const age = now - Date.parse(q?.answered_at ?? "");
                // This and what follows it wait for the next look.
                if (APPROVAL.test(q?.agent_id ?? "") && !q.acted_at && age >= 0 && age < APPROVAL_GRACE_MS)
                    break read;
                if (q?.status !== "answered" || answered.some((x) => x.id === q.id) || notForOrchestrator(q, firstPlan))
                    break;
                // The current answer (the owner may have changed it since), with their notes.
                const notes = q.notes.length ? ` Their note${q.notes.length === 1 ? "" : "s"}: ${q.notes.join(" / ")}` : "";
                const applies = ORCHID_APPLIES.test(q.agent_id ?? "") ? " Orchid carries this out itself." : "";
                // The worker that asked has ended, and its task can go on now (#615).
                const waited = ledger.getTask(askedAbout(ledger, q) ?? questionAgent(ledger, q)?.task_id ?? "");
                const goesOn = waited?.status === "paused" && !taskWaitsFor(ledger, waited).length ? ` ${waited.id} waited for this and its worker has ended: start a new one with \`${cmd} next\`.` : "";
                const asker = questionAgent(ledger, q);
                const review = waited ? undefined : reviewOf(ledger, asker?.id ?? "");
                const reviewed = !asker || AGENT_STATUS_HOLDS_SESSION[asker.status] ? ""
                    : review ? ` The blind review of ${review.stream} waited for this and its reviewer has ended: start a new one with \`${cmd} next\`.`
                        : asker.kind === "reviewer" && !goesOn && waited?.status !== "dropped" && ledger.getStream(asker.stream_id ?? "")?.status !== "dropped" ? ` Its reviewer ${asker.id} has ended: if neither it nor a later one gave ${asker.task_id ?? asker.stream_id ?? "its work"} a verdict, start a new one.`
                            : "";
                lines.push(`The human answered question #${q.id} ("${q.text}"): "${q.answer ?? ""}".${notes}${applies}${goesOn}${reviewed}`);
                answered.push(q);
                break;
            }
            case "owner.action": {
                // A run that worked is told as the question's answer; a failed one leaves the question open.
                const q = p.question !== undefined && p.code !== 0 ? ledger.getQuestion(Number(p.question)) : undefined;
                if (q?.status === "open")
                    lines.push(`The owner ran question #${q.id}'s command (orchid ${(q.action ?? []).join(" ")}), and it failed${p.said ? `: ${String(p.said)}` : "."} The question stays open; fix what stopped it if you can.`);
                break;
            }
            case "task.promoted":
                // Run from a question's button in Discord: told as that question's answer.
                if ((byOwner(e) || e.actor === "github") && !(p.via === "cli" && e.actor === DISCORD_OWNER_LABEL) && ledger.getTask(String(p.task))?.status !== "inbox") {
                    lines.push(`The owner promoted task ${task()}: it is approved work now, so do not ask about it again. Start it with \`${cmd} next\`.`);
                }
                break;
            case "task.dropped":
                if (byOwner(e))
                    lines.push(`The owner dropped task ${task()}. Do no work on it.`);
                break;
            case "task.merged":
                if (byOwner(e))
                    lines.push(`The owner merged task ${task()} into ${String(p.into)}. Do no separate work on it.`);
                break;
            case "task.retry_requested":
                lines.push(`The owner asked to retry ${String(p.task)}; it is ready again. Ask \`${cmd} next\`.`);
                break;
            // The owner's ✅ on a finished stream: Orchid merges it itself, and this is what came of it (#609).
            case "stream.merged_locally":
                lines.push(`Orchid merged stream ${String(p.stream)} into ${String(p.base)}, with the owner's yes. Ask \`${cmd} next\`.`);
                break;
            case "stream.merge_held":
                if (p.who === "stream") {
                    lines.push(`The owner said yes to merging stream ${String(p.stream)}, but Orchid can't merge it: ${String(p.why)} Add a task to that stream for a worker to fix it ` +
                        `(for a conflict: fetch main from origin in its worktree and merge it in). Once it is done Orchid asks the owner again.`);
                }
                break;
            // Not the owner's, but it must reach the orchestrator the same way: work it thought was finished is not.
            case "task.verify_failed":
                if (p.retry) {
                    const words = (p.words ?? []).map((w) => `"${w}"`).join(" ");
                    lines.push(`The owner wants ${String(p.task)} fixed, not closed as it is${words ? `: ${words}` : ""}. It is planned again: put ${words ? "their words and " : ""}what failed in its plan (${(p.wrong ?? []).join("; ")}), then have it fixed in a new stream. Ask \`${cmd} next\`.`);
                }
                else if (p.question)
                    lines.push(`The check of ${String(p.task)} failed again: ${(p.wrong ?? []).join("; ")}. Question #${String(p.question)} asks the owner whether to close it anyway. Leave it until they answer, and go on with other work.`);
                else {
                    lines.push(`The verifier found that ${String(p.task)}, landed at ${String(p.commit).slice(0, 10)}, does not hold: ${(p.wrong ?? []).join("; ")}. ` +
                        `It is planned again: put this in its plan, then have it fixed in a new stream. Ask \`${cmd} next\`.`);
                }
                break;
            case "stream.not_now": {
                // Not now (#86): the stream is dropped and its tasks are back in the inbox. Never an interrupt:
                // that would end every stream's worker in the turn, not just this one.
                const moved = (p.moved ?? []);
                lines.push(`The owner pressed Not now on stream ${String(p.stream)}. Stop its worker and send it no more work; its worktree and branch keep what it did. ` +
                    `${moved.length ? `Its tasks ${moved.join(", ")} are back in the inbox under Next release; ` : ""}do not work on them or reopen the stream until the owner promotes them. ` +
                    `Its branch ${String(p.branch ?? "")} is kept${p.archive ? ` (archived as ${String(p.archive)})` : ""}. Ask \`${cmd} next\`.`);
                break;
            }
            case "intent.applied":
                applied.push(`${String(p.kind)} (#${String(p.question)}): ${String(p.text)}`);
                break;
        }
        last = e.id;
    }
    // The owner's intent answers, once Orchid applied them (#495): one short notice with the drafting commands, so the
    // orchestrator acts on them now instead of rereading help. Each intent applies on its own, so it goes only once the
    // prompt stops saying wait (no release answer still awaited), once, and only before any piece or goal of the plan exists.
    const draft = applied.length > 0 && firstPlan && !firstPlanWaiting(ledger);
    if (draft)
        lines.push(`Orchid applied the owner's answers: ${applied.join("; ")}. Draft the first plan now, each release goal first, then its tasks:\n${draftCommands(cmd).join("\n")}`);
    if (lines.length)
        lines.push("Carry on from this now; the owner will not write again about it. If you already acted on any of it, do not repeat it.");
    return { ...(lines.length ? { text: lines.join("\n\n") } : {}), last, answered, draft };
}
