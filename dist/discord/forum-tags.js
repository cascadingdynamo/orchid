import { questionTaskId } from "../ledger/questions.js";
import { taskKind } from "../ledger/spec.js";
import { awaitingMerge } from "../streams/next.js";
/**
 * Tags on the tasks forum's posts: a state tag and a kind tag on every post, so the forum filters
 * at a glance (first run: most posts had no tag, because only six task statuses had one). The
 * maps are typed over every status, so a new status without a tag does not compile. Discord
 * allows 20 tags per forum; this set is 18, leaving room for the owner's own.
 */
export const STATE_TAGS = ["inbox", "planned", "ready", "running", "in review", "blocked", "paused", "done", "dropped", "waiting", "in progress", "needs you", "ready to merge"];
export const KIND_TAGS = ["fix", "feature", "maintenance", "foundation", "spike"];
export const FORUM_TAGS = [...STATE_TAGS, ...KIND_TAGS];
export const TASK_TAG = {
    inbox: "inbox",
    planned: "planned",
    ready: "ready",
    running: "running",
    verifying: "in review",
    blocked: "blocked",
    paused: "paused",
    done: "done",
    dropped: "dropped",
};
export const STREAM_TAG = {
    waiting: "waiting",
    open: "in progress",
    review: "in review",
    merged: "done",
    dropped: "dropped",
};
function kindTag(lane, kind) {
    if (kind && KIND_TAGS.includes(kind))
        return kind;
    return KIND_TAGS.includes(lane) ? lane : undefined;
}
/** Tasks with an open question for the owner (by tag, or from an agent working on them). */
export function tasksWaitingOnOwner(ledger) {
    const out = new Set();
    for (const q of ledger.listQuestions("open")) {
        const t = questionTaskId(q, (a) => ledger.getAgent(a)?.task_id);
        if (t)
            out.add(t);
    }
    return out;
}
export function taskTags(ledger, task, waiting = tasksWaitingOnOwner(ledger)) {
    const live = task.status !== "done" && task.status !== "dropped";
    const state = live && waiting.has(task.id) ? "needs you" : TASK_TAG[task.status];
    const kind = kindTag(task.lane, taskKind(ledger, task.id));
    return kind ? [state, kind] : [state];
}
/**
 * A stream's state: needs you (an open question about one of its tasks or from one of its
 * agents, or a task paused for the owner), blocked, ready to merge (all tasks done), in progress,
 * or its status tag.
 */
export function streamState(ledger, stream, waiting = tasksWaitingOnOwner(ledger)) {
    if (stream.status === "merged" || stream.status === "dropped")
        return STREAM_TAG[stream.status];
    const agents = new Set(ledger.listAgents().filter((a) => a.stream_id === stream.id).map((a) => a.id));
    const tasks = ledger.listTasks().filter((t) => t.stream_id === stream.id);
    if (ledger.listQuestions("open").some((q) => q.agent_id && agents.has(q.agent_id)))
        return "needs you";
    if (tasks.some((t) => waiting.has(t.id) || t.status === "paused"))
        return "needs you";
    if (tasks.some((t) => t.status === "blocked") || stream.status === "waiting")
        return "blocked";
    if (awaitingMerge(ledger, stream))
        return "ready to merge";
    return STREAM_TAG[stream.status];
}
export function streamTags(ledger, stream, waiting) {
    const kind = kindTag(stream.lane);
    const state = streamState(ledger, stream, waiting);
    return kind ? [state, kind] : [state];
}
/** Tag names to the forum's ids, dropping any the forum lacks. */
export function tagIdsFor(tags, names) {
    return names.map((n) => tags[n]).filter((x) => !!x);
}
