import { NOT_READY_LABEL } from "../forge/pulls.js";
import { baseOf } from "./landed.js";
import { awaitingMerge, holdsSlot } from "./next.js";
import { headWaits } from "./pressure.js";
import { isSpikeStream } from "./spike.js";
import { savedPr } from "./work-state.js";
import { LINE_BREAK } from "../text/lines.js";
export { NOT_READY_LABEL };
/** Wait kinds that mean the PR's head goes back for fixes: a new head will replace it. */
const SENT_BACK = new Set(["changes", "findings"]);
export function verifyStage(ledger, stream, now = Date.now()) {
    if (!awaitingMerge(ledger, stream)) {
        const open = ledger.streamTasks(stream.id).filter((t) => t.status !== "done" && t.status !== "dropped");
        return { stage: "working", why: open.length ? `tasks not done: ${open.map((t) => t.id).join(", ")}` : holdsSlot(ledger, stream) ? "an editor is at work on it" : `the stream is ${stream.status}` };
    }
    const waits = headWaits(ledger, stream.id, now);
    const back = waits?.kinds.filter((k) => SENT_BACK.has(k)) ?? [];
    if (back.length)
        return { stage: "working", why: `its head ${waits.head.slice(0, 7)} was sent back (${back.join(", ")})`, head: waits.head };
    return { stage: "candidate", why: "its tasks are done and no review sent its head back" };
}
const stageKey = (stream) => `land.stage:${stream}`;
function readStage(ledger, stream) {
    try {
        const v = JSON.parse(ledger.getSetting(stageKey(stream)) ?? "null");
        return v && typeof v.pr === "number" && (v.stage === "candidate" || v.stage === "working") ? v : undefined;
    }
    catch {
        return undefined;
    }
}
/** A merged or closed stream's PR has no stage. */
export function clearStage(ledger, stream) {
    ledger.setSetting(stageKey(stream), undefined);
    ledger.setSetting(`land.stage_failed:${stream}`, undefined);
}
/**
 * Bring the forge in line with the stream's stage, when it changed since the last pass (or this PR
 * was not seen before). Returns what it did, for the event log, or undefined when nothing changed.
 */
export async function syncVerifyStage(env, stream) {
    const { ledger, pulls, ci } = env;
    const saved = savedPr(ledger, stream.id);
    if (!saved || !stream.branch || stream.branch === baseOf(env.config) || isSpikeStream(ledger, stream))
        return undefined;
    const want = verifyStage(ledger, stream);
    const last = readStage(ledger, stream.id);
    if (last?.pr === saved.number && last.stage === want.stage)
        return undefined;
    const pr = await pulls.get(saved.number);
    if (!pr || pr.state !== "open" || pr.head !== stream.branch) {
        clearStage(ledger, stream.id);
        return undefined;
    }
    const labelled = (pr.labels ?? []).includes(NOT_READY_LABEL);
    const rec = { pr: pr.number, stage: want.stage, ...(want.stage === "candidate" && pr.headSha ? { sha: pr.headSha } : {}) };
    const did = [];
    const failKey = `land.stage_failed:${stream.id}`;
    try {
        if (want.stage === "working") {
            if (!labelled && pulls.setReadyToLand) {
                await pulls.setReadyToLand(pr.number, false);
                did.push(`labelled "${NOT_READY_LABEL}"`);
            }
            // P5: only the head that was sent back. Findings name their head; unfinished work sends back
            // the head this PR was a candidate at. A newer head (a fix pushed before its task was marked
            // done) is the next candidate, and its runs are left alone.
            const sentBack = want.head ? want.head === pr.headSha : last?.pr === pr.number && last.stage === "candidate" && last.sha === pr.headSha;
            if (ci.cancelRuns && pr.headSha && sentBack) {
                const cancelled = await ci.cancelRuns({ sha: pr.headSha, branch: stream.branch, pr: pr.number });
                rec.sha = pr.headSha;
                rec.cancelled = cancelled.map((r) => r.id);
                if (cancelled.length)
                    did.push(`cancelled ${cancelled.map((r) => `${r.name} (${r.id})`).join(", ")} on ${pr.headSha.slice(0, 7)}`);
            }
        }
        else {
            const unlabelled = labelled && !!pulls.setReadyToLand;
            if (unlabelled) {
                await pulls.setReadyToLand(pr.number, true);
                did.push(`took "${NOT_READY_LABEL}" off`);
            }
            // A head Orchid cancelled that lands after all (a finding withdrawn, no new push). Taking the
            // label off starts its run (the unlabeled event; GitLab's merge request pipeline), so the
            // cancelled runs start again only where no label came off, and each is tried once: the
            // stage is recorded whatever the forge says, so no pass asks again.
            const cancelled = last?.pr === pr.number && last.stage === "working" && last.sha === pr.headSha ? (last.cancelled ?? []) : [];
            if (cancelled.length && !unlabelled && ci.rerunRuns) {
                const started = await ci.rerunRuns(cancelled);
                const refused = cancelled.filter((id) => !started.includes(id));
                if (started.length)
                    did.push(`started again ${started.join(", ")} on ${pr.headSha.slice(0, 7)}`);
                if (refused.length)
                    did.push(`could not start again ${refused.join(", ")}: rerun them on the forge`);
            }
        }
    }
    catch (err) {
        // The forge refused: nothing is recorded, so the next pass tries again. Logged once per PR
        // head and error, not every pass.
        const error = err.message.split(LINE_BREAK)[0];
        const sig = JSON.stringify([pr.number, pr.headSha ?? null, error]);
        if (ledger.getSetting(failKey) !== sig) {
            ledger.setSetting(failKey, sig);
            ledger.logEvent("stream.verify_stage_failed", { stream: stream.id, pr: pr.number, sha: pr.headSha ?? null, error }, "supervisor");
        }
        return undefined;
    }
    ledger.setSetting(failKey, undefined);
    ledger.setSetting(stageKey(stream.id), JSON.stringify(rec));
    const line = `PR #${pr.number} for ${stream.id} is ${want.stage === "candidate" ? "a landing candidate" : "not ready to land"}: ${want.why}${did.length ? `; ${did.join("; ")}` : ""}.`;
    ledger.logEvent("stream.verify_stage", { stream: stream.id, pr: pr.number, stage: want.stage, why: want.why, sha: pr.headSha ?? null, did }, "supervisor");
    return line;
}
const LIVE = new Set(["open", "review"]);
/** Every one of Orchid's own live streams with a PR: the land pass runs this after its merges. */
export async function syncVerifyStages(env) {
    const out = [];
    for (const s of env.ledger.listStreams()) {
        if (!LIVE.has(s.status) || !savedPr(env.ledger, s.id))
            continue;
        try {
            const line = await syncVerifyStage(env, s);
            if (line)
                out.push(line);
        }
        catch (err) {
            // Reading the PR failed: the next pass tries again. Logged once per error, not every pass.
            const error = err.message.split(LINE_BREAK)[0];
            const key = `land.stage_failed:${s.id}`;
            const sig = JSON.stringify([savedPr(env.ledger, s.id)?.number ?? null, null, error]);
            if (env.ledger.getSetting(key) !== sig) {
                env.ledger.setSetting(key, sig);
                env.ledger.logEvent("stream.verify_stage_failed", { stream: s.id, error }, "supervisor");
            }
        }
    }
    return out;
}
