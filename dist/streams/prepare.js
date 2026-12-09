import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { placeKey } from "../git/worktrees.js";
import { osProcessProbe } from "../jobs/queue.js";
import { runJob } from "../jobs/run.js";
import { everyTick } from "../db/ticks.js";
import { inodeText } from "../fs/identity.js";
/**
 * Preparing a fresh stream worktree (bug #1). `git worktree add` leaves no node_modules, so the
 * first build or test in a new stream failed on missing packages (TS2688). The project's
 * `worktreeSetup` commands run once per worktree, as `build` jobs through the machine-wide queue,
 * and the outcome is kept in the ledger so neither a later `stream open` nor `orchid run` repeats
 * them. Nothing is deleted, and the main checkout is never touched.
 */
/** Installs are heavy, like builds. */
export const SETUP_KIND = "build";
/** `orchid run`'s exit code when the worktree's setup failed and the command was not run (EX_CONFIG). */
export const EXIT_SETUP_FAILED = 78;
/**
 * A claim whose last heartbeat is older than the wait budget plus this margin is taken over even when its pid looks alive:
 * without a start token (Windows, a hidepid /proc) a reused pid counts as alive forever.
 */
export const STALE_MARGIN_MINUTES = 10;
export const settingKey = (worktree) => `worktree.setup:${placeKey(worktree) ?? worktree}`;
/**
 * What changes when a worktree is made again at the same path. A linked worktree's `.git` file is
 * written once by `git worktree add` and never again, so its inode and mtime name it; for a `.git`
 * folder (a separate clone), whose mtime moves with every commit, its birth time.
 */
export function worktreeIdentity(worktree) {
    const dotgit = path.join(worktree, ".git");
    try {
        const s = statSync(dotgit, { bigint: true });
        return s.isDirectory() ? `dir:${inodeText(s)}:${s.birthtimeNs}` : `file:${inodeText(s)}:${s.mtimeNs}`;
    }
    catch {
        const s = statSync(worktree, { bigint: true });
        return `none:${inodeText(s)}:${s.birthtimeNs}`;
    }
}
/**
 * The ledger's setup record for this path. A record that does not parse counts as absent, so the
 * setup runs again and rewrites it, rather than every run in the worktree failing on it.
 */
function readRecord(ledger, worktree, onCorrupt) {
    const raw = ledger.getSetting(settingKey(worktree));
    if (!raw)
        return undefined;
    try {
        const r = JSON.parse(raw);
        if (r && typeof r === "object" && typeof r.status === "string")
            return r;
        onCorrupt?.("it has no status");
    }
    catch (err) {
        onCorrupt?.(err.message);
    }
    return undefined;
}
/** This worktree's finished setup, if it ran here (not in an earlier worktree at the same path). */
export function setupRecord(ledger, worktree) {
    const r = readRecord(ledger, worktree);
    return r && r.status !== "running" && r.identity === worktreeIdentity(worktree) ? r : undefined;
}
/**
 * Run the configured setup in a stream worktree unless the ledger says it already ran there. Two
 * runs started at once in a fresh worktree must not both install (the second `npm ci` deletes
 * node_modules under the first one's command), so the first takes a claim in one immediate
 * transaction and the others wait for its outcome. Runs carry no task, so a failed install neither
 * sends a task back nor counts toward its repeat limit.
 */
export async function prepareWorktree(o) {
    const commands = o.config.worktreeSetup ?? [];
    if (!commands.length)
        return { state: "none" };
    if (placeKey(o.worktree) !== undefined && placeKey(o.worktree) === placeKey(o.project))
        return { state: "skipped", reason: "it is the main checkout" };
    if (!existsSync(o.worktree))
        return { state: "skipped", reason: `${o.worktree} does not exist` };
    const probe = o.probe ?? osProcessProbe;
    const identity = worktreeIdentity(o.worktree);
    const key = settingKey(o.worktree);
    const waitMinutes = 2 * (o.config.jobKinds[SETUP_KIND]?.maxWaitMinutes ?? 20);
    const staleMs = (waitMinutes + STALE_MARGIN_MINUTES) * 60_000;
    const nowMs = () => (o.now?.() ?? new Date()).getTime();
    const stamp = () => new Date(nowMs()).toISOString();
    const myClaim = randomUUID();
    const holderOf = (r) => {
        const at = Date.parse(r.at);
        return { pid: r.pid, claim: r.claim, at: r.since ?? r.at, staleAt: new Date((Number.isNaN(at) ? 0 : at) + staleMs).toISOString() };
    };
    const tx = (fn) => o.ledger.db.transaction(fn).immediate();
    let reported = false;
    const read = () => readRecord(o.ledger, o.worktree, (why) => {
        if (reported)
            return;
        reported = true;
        o.log?.(`Ignoring an unreadable setup record for ${o.worktree} (${why}); setting the worktree up again.`);
        o.ledger.logEvent("worktree.setup_unreadable", { worktree: placeKey(o.worktree) ?? o.worktree, why });
    });
    const claim = (force) => tx(() => {
        const r = read();
        const mine = r?.identity === identity;
        let over;
        if (mine && r.status === "running") {
            // Age first: a stale claim is taken over even if its pid looks alive (and by a forced rerun too).
            const age = nowMs() - Date.parse(r.at);
            if (!(age < staleMs))
                over = { record: r, why: `its last sign of life is older than ${minutes(staleMs / 60_000)}` };
            else if (!r.pid || !probe.alive(r.pid, r.pidToken))
                over = { record: r, why: "its process is gone" };
            else
                return { take: false, holder: holderOf(r) };
        }
        if (mine && r.status !== "running" && !force)
            return { take: false, done: r };
        const now = stamp();
        const held = { status: "running", identity, commands, runs: [], pid: process.pid, pidToken: probe.startToken(process.pid) ?? null, claim: myClaim, since: now, at: now };
        o.ledger.setSetting(key, JSON.stringify(held));
        return { take: true, before: mine && r.status !== "running" ? r : undefined, over };
    });
    /** Write only while the record is still this process's claim; another may have taken it over. */
    const whileMine = (write) => tx(() => {
        const r = read();
        if (r?.status !== "running" || r.claim !== myClaim)
            return false;
        write(r);
        return true;
    });
    const install = async (before) => {
        const runs = [];
        let failed;
        for (const command of commands) {
            // A heartbeat: each command may wait maxWaitMinutes for its slot, so the age counts from the latest one.
            const beat = () => whileMine((r) => o.ledger.setSetting(key, JSON.stringify({ ...r, at: stamp() })));
            if (!beat())
                return undefined;
            // And while it runs: one `npm ci` can outlast the stale age by itself.
            const timer = everyTick("setup heartbeat", beat, o.heartbeatMs ?? 60_000, { live: () => o.ledger.isOpen });
            let result;
            try {
                result = await runJob({ ...o, kind: SETUP_KIND, command, cwd: o.worktree });
            }
            finally {
                timer.stop();
            }
            if (result.timedOut) {
                // No slot in time is not a failed install: put back what was there, so the next open or run tries again.
                whileMine(() => o.ledger.setSetting(key, before ? JSON.stringify(before) : undefined));
                return { state: "timeout", why: "slot" };
            }
            if (result.runId !== undefined)
                runs.push(result.runId);
            if (result.exitCode !== 0) {
                failed = { command, exitCode: result.exitCode };
                break;
            }
        }
        const record = {
            status: failed ? "failed" : "passed",
            identity,
            commands,
            ...(failed ? { failed } : {}),
            runs,
            ...(o.stream_id ? { stream: o.stream_id } : {}),
            at: stamp(),
        };
        const kept = whileMine(() => {
            o.ledger.setSetting(key, JSON.stringify(record));
            o.ledger.logEvent("worktree.setup", { worktree: placeKey(o.worktree) ?? o.worktree, stream: o.stream_id ?? null, status: record.status, runs, failed: failed ?? null });
        });
        return kept ? { state: "ran", record } : undefined;
    };
    let force = Boolean(o.force);
    for (;;) {
        const deadline = nowMs() + waitMinutes * 60_000;
        let got = claim(force);
        let holder;
        while (!got.take) {
            if (got.done)
                return { state: "recorded", record: got.done };
            if (got.holder && (got.holder.claim ?? got.holder.at) !== (holder?.claim ?? holder?.at)) {
                holder = got.holder;
                o.log?.(`Another orchid process is setting up ${o.worktree} (${describeHolder(holder)}); waiting up to ${minutes(Math.max(0, deadline - nowMs()) / 60_000)}.`);
            }
            if (nowMs() >= deadline)
                return { state: "timeout", why: "busy", holder: holder };
            await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
            // The setup this process waited for just ran: its outcome stands, even for a forced rerun.
            got = claim(false);
        }
        if (got.over)
            o.log?.(`Taking over the setup of ${o.worktree} from ${describeHolder(holderOf(got.over.record))}: ${got.over.why}.`);
        const outcome = await install(got.before);
        if (outcome)
            return outcome;
        // Its result would overwrite the new holder's claim while that one installs: wait for it instead.
        force = false;
        o.log?.(`Another orchid process took over the setup of ${o.worktree} while this one ran; waiting for its outcome.`);
    }
}
/**
 * The stream worktree holding `cwd`, the folder the command will run in. The named stream wins when
 * several contain it (nested worktrees), else the innermost.
 */
export function streamWorktreeFor(ledger, cwd, streamId) {
    const here = placeKey(cwd);
    if (here === undefined)
        return undefined;
    // A stream whose stored worktree cannot be resolved (a symlink loop) holds nothing.
    const holding = ledger
        .listStreams()
        .flatMap((s) => {
        const at = s.worktree ? placeKey(s.worktree) : undefined;
        return at !== undefined && (here === at || here.startsWith(at + path.sep)) ? [{ s, at }] : [];
    })
        .sort((a, b) => Number(b.s.id === streamId) - Number(a.s.id === streamId) || b.at.length - a.at.length);
    const s = holding[0]?.s;
    return s ? { worktree: s.worktree, stream: s.id } : undefined;
}
export const rerunHint = (stream) => `orchid stream setup ${stream}`;
/** Which command failed, where its log is, and how to run it again. */
export function describeFailedSetup(ledger, record, stream) {
    const lastRun = record.runs.length ? ledger.getRun(record.runs[record.runs.length - 1]) : undefined;
    const where = lastRun ? ` (run #${lastRun.id}${lastRun.log_path ? `, log ${lastRun.log_path}` : ""})` : "";
    const what = record.failed ? `"${record.failed.command}" exited ${record.failed.exitCode}` : "it did not finish";
    return `Setting up stream ${stream}'s worktree failed: ${what}${where}, so its dependencies may be missing. Fix the cause, then run the setup again with: ${rerunHint(stream)}`;
}
/** "10:02" in local time, or the raw text if it is not a date. */
const clock = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toTimeString().slice(0, 5);
};
/** "40 min", or seconds below a minute. */
export const minutes = (m) => (m >= 1 ? `${Math.round(m)} min` : `${Math.max(1, Math.round(m * 60))} s`);
export const describeHolder = (h) => `${h.pid ? `pid ${h.pid}` : "no pid"} since ${clock(h.at)}`;
/** Said instead of running a command when setup could not finish in time. */
export function describeSetupTimeout(t, stream) {
    if (t.why === "slot") {
        return `Setting up stream ${stream}'s worktree found no build slot in time, so its dependencies may be missing. Try the run again later, or set it up now with: ${rerunHint(stream)}`;
    }
    return `Setting up stream ${stream}'s worktree is still running in another orchid process (${describeHolder(t.holder)}), so its dependencies may be missing. Try the run again later. If that process is stuck, its claim counts as abandoned from ${clock(t.holder.staleAt)}, and the next orchid run or ${rerunHint(stream)} takes it over.`;
}
