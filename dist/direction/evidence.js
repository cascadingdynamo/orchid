import { bugHits } from "../bugs/bugs.js";
import { mixedResults } from "../bugs/mixed.js";
import { isAncestor as gateIsAncestor } from "../git/gate-read.js";
import { baseHead, remoteOf } from "../streams/landed.js";
/** `ctx` with a fresh store of git's answers (GitAnswers). */
export function rememberGit(ctx) {
    return { ...ctx, git: { answers: new Map(), sealed: false } };
}
function askGit(ctx, key, ask, cannotTell) {
    const kept = ctx.git;
    if (!kept)
        return ask();
    if (kept.answers.has(key))
        return kept.answers.get(key);
    if (kept.sealed)
        return cannotTell;
    const answer = ask();
    kept.answers.set(key, answer);
    return answer;
}
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const forgeKey = (runId) => `run.forge:${runId}`;
/**
 * Mark a `ci` run as one Orchid read from the forge itself. Only `orchid ci sync` calls this, after
 * it asked the forge about the full commit `sha` and every check the forge returned named that commit.
 */
export function markForgeRun(ledger, run, sha) {
    if (!FULL_SHA.test(sha))
        throw new Error(`A forge run is marked only for a full commit id, not "${sha}".`);
    ledger.setSetting(forgeKey(run.id), JSON.stringify({ sha, stream: run.stream_id }));
}
function forgeMark(ledger, runId) {
    try {
        const m = JSON.parse(ledger.getSetting(forgeKey(runId)) ?? "null");
        return m && typeof m.sha === "string" ? m : undefined;
    }
    catch {
        return undefined;
    }
}
/** Whether `orchid ci sync` recorded run `r` from the forge's own answer (a run merely shaped like one is not). */
export function isForgeRun(ledger, r) {
    return r.kind === "ci" && !!r.commit_sha && forgeMark(ledger, r.id)?.sha === r.commit_sha;
}
function isAncestor(ctx, cwd, sha, ref) {
    return askGit(ctx, `ancestor\0${cwd}\0${sha}\0${ref}`, () => {
        // Through gate-read: "not on it" only where git proved it, never from a failed read (#322 review).
        const r = gateIsAncestor(cwd, sha, ref);
        return r.ok ? r.out : undefined;
    }, undefined);
}
/**
 * Whether `sha` is in the stream's branch: the copy brought back to the main checkout, the forge's
 * copy last fetched, or the stream's own place (read through Orchid's mirror of it).
 */
function onStreamBranch(ctx, ledger, streamId, sha) {
    const stream = ledger.getStream(streamId);
    if (!stream?.branch)
        return false;
    if (isAncestor(ctx, ctx.root, sha, `refs/heads/${stream.branch}`))
        return true;
    if (isAncestor(ctx, ctx.root, sha, `refs/remotes/${remoteOf(ctx.config)}/${stream.branch}`))
        return true;
    return !!stream.worktree && isAncestor(ctx, stream.worktree, sha, `refs/heads/${stream.branch}`) === true;
}
/** Whether `sha` is on the default branch already; yes when this checkout cannot tell, so an unknown base proves nothing. */
function onBase(ctx, sha) {
    const base = askGit(ctx, "base", () => baseHead(ctx.root, ctx.config), undefined);
    return !base || isAncestor(ctx, ctx.root, sha, base) !== false;
}
/**
 * The one hint for a red commit whose run another stream holds (#317): it names that stream and the
 * owner's way to count the failure for `stream`. A run's stream is never moved by an agent; the
 * owner promotes the task instead, which needs no proof.
 */
export function recordedUnder(r, stream) {
    return `this commit's failure is recorded under ${r.stream_id ? `stream ${r.stream_id}'s` : "no stream's"} run #${r.id}, not stream ${stream}'s; only the owner can count it for stream ${stream}, by promoting the task (orchid task promote <task>)`;
}
/**
 * Why run `r` does not prove a failure in stream `stream`'s work, or undefined when it does. This
 * is the one rule: see the comment at the top of this file.
 */
export function whyNotEvidence(ledger, ctx, r, stream) {
    if (r.exit_code === null || r.exit_code === 0)
        return `run ${r.id} did not fail (exit ${r.exit_code ?? "unfinished"})`;
    const mark = r.kind === "ci" ? forgeMark(ledger, r.id) : undefined;
    if (!mark)
        return `run ${r.id} ran in an agent's shell, so the agent could have made it fail; only CI Orchid read from the forge (orchid ci sync) proves a failure`;
    if (!r.commit_sha || mark.sha !== r.commit_sha || !FULL_SHA.test(r.commit_sha))
        return `run ${r.id} names no commit the forge reported`;
    if (!stream)
        return `run ${r.id} is not from a stream`;
    if (r.stream_id !== stream || mark.stream !== stream)
        return recordedUnder(r, stream);
    if (!onStreamBranch(ctx, ledger, stream, r.commit_sha))
        return `run ${r.id}'s commit ${r.commit_sha.slice(0, 10)} is not in stream ${stream}'s branch`;
    if (onBase(ctx, r.commit_sha))
        return `run ${r.id}'s commit ${r.commit_sha.slice(0, 10)} is on the default branch already, so it is not stream ${stream}'s own work`;
    if (mixedResults(ledger, r))
        return `run ${r.id} does not prove a failure alone: the same checks on that commit also passed`;
    return undefined;
}
/**
 * What a proving run is evidence of: its red commit. Every run on the same commit is the same
 * evidence, whichever task, sync or stream recorded it (#317: one red commit synced as no task, as
 * P1 and as P2 made three runs; relabelled under a second stream it made two claims). Admission
 * claims this, never a run id; that the run's stream is the parent's is checked by whyNotEvidence.
 */
export function evidenceIdentity(r) {
    return r.commit_sha ?? "";
}
/** The forge runs `orchid ci sync` recorded on `sha`, under any task or stream, oldest first. */
export function forgeRunsOn(ledger, sha) {
    return ledger.runsOnCommit(sha).filter((r) => isForgeRun(ledger, r));
}
/** A failed run for people: "CI failed on 1a2b3c4 (run #42)", or "`npm test` failed on ..." for any other run. */
export function describeFailure(r) {
    const what = r.kind === "ci" ? "CI" : `\`${r.command.trim()}\``;
    return `${what} failed on ${r.commit_sha ? r.commit_sha.slice(0, 7) : "an unknown commit"} (run #${r.id})`;
}
/**
 * Whether proof reference `ref` (`run:<id>` or `bug#<n>`) proves a failure in stream `stream`'s
 * work. `stream` undefined means the run's own stream. A bug class counts through its hits' runs,
 * each judged by the same rule (whyNotEvidence).
 */
export function failureEvidence(ledger, ctx, ref, stream) {
    const judge = (r) => (ctx ? whyNotEvidence(ledger, ctx, r, stream === undefined ? r.stream_id : stream) : "Orchid cannot check the commit here");
    const run = /^run:(\d+)$/.exec(ref);
    if (run) {
        const r = ledger.getRun(Number(run[1]));
        if (!r)
            return { proven: false, failed: false, why: `run ${run[1]} does not exist` };
        if (r.exit_code === null || r.exit_code === 0)
            return { proven: false, failed: false, why: `run ${run[1]} did not fail (exit ${r.exit_code ?? "unfinished"})` };
        const why = judge(r);
        if (!why)
            return { proven: true, runs: [r], evidence: describeFailure(r) };
        return { proven: false, failed: true, why, repro: r.command, observed: `exit ${r.exit_code}${r.log_path ? `, log ${r.log_path}` : ""}` };
    }
    const bug = /^bug#(\d+)$/.exec(ref);
    if (bug) {
        const hits = bugHits(ledger, Number(bug[1])).filter((h) => !h.flaky);
        const runs = hits.flatMap((h) => {
            const r = h.run_id === null ? undefined : ledger.getRun(h.run_id);
            return r ? [r] : [];
        });
        const proving = runs.filter((r) => !judge(r));
        if (proving.length)
            return { proven: true, runs: proving, evidence: `bug #${bug[1]}, ${proving.length} hit${proving.length === 1 ? "" : "s"}: ${describeFailure(proving.at(-1))}` };
        // An agent's own report (`orchid bug`) is its word, not a recorded failure: a note, as before.
        const real = hits.filter((h) => h.run_id !== null || h.source !== "agent");
        if (!real.length)
            return { proven: false, failed: false, why: `bug #${bug[1]} has no real hits` };
        return { proven: false, failed: true, why: `bug #${bug[1]} has ${real.length} hit${real.length === 1 ? "" : "s"}, none from CI Orchid read from the forge on the stream's own commits` };
    }
    return { proven: false, failed: false, why: "" };
}
