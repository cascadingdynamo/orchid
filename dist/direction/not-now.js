import { archiveBranch } from "../git/branches.js";
import { baseOf, remoteOf } from "../streams/merge.js";
import { NEXT_RELEASE } from "./goals.js";
export function notNow(ledger, config, root, streamId, actor = "owner") {
    const stream = ledger.getStream(streamId);
    if (!stream)
        throw new Error(`No stream ${streamId}.`);
    if (stream.status === "merged")
        throw new Error(`${streamId} is already merged; there is nothing to stop.`);
    if (stream.status === "dropped")
        throw new Error(`${streamId} is already stopped.`);
    const result = { stream: streamId, moved: [], ...(stream.branch ? { branch: stream.branch } : {}) };
    ledger.transaction(() => {
        for (const t of ledger.listTasks().filter((x) => x.stream_id === streamId && x.status !== "done" && x.status !== "dropped")) {
            ledger.updateTask(t.id, { status: "inbox", milestone: NEXT_RELEASE, stream_id: null });
            result.moved.push(t.id);
        }
        ledger.updateStream(streamId, { status: "dropped" });
    });
    if (stream.branch) {
        const a = archiveBranch({ root, remote: remoteOf(config), base: baseOf(config) }, stream.branch);
        if (a.ref)
            result.archive = a.ref;
        if (a.problem)
            result.problem = a.problem;
    }
    ledger.logEvent("stream.not_now", { ...result }, actor);
    return result;
}
/** The confirmation, as the badge on the stream's Not now message and the CLI's answer. */
export function notNowText(r) {
    const tasks = r.moved.length ? `${r.moved.length} task${r.moved.length === 1 ? "" : "s"} moved to ${NEXT_RELEASE}` : "no open tasks to move";
    const branch = r.branch ? (r.archive ? `branch ${r.branch} kept and archived as ${r.archive}` : `branch ${r.branch} kept (${r.problem ?? "not archived"})`) : "no branch";
    return `⏸️ Not now: ${tasks}; ${branch}.`;
}
