/**
 * Holds for a cause in the machine, not in the work (#500): generalised from the usage-limit hold
 * (holdWork/resumeWork in the supervisor). When a worker ends for such a cause (its sandbox could not
 * start, #498), its task waits paused under a hold keyed by the cause. While the hold is open:
 * - every worker start is refused with the cause (spawnProblem, and WorkerPool.start behind it);
 * - `orchid next` does not hand the held tasks back (nextWork);
 * - the held task shows the cause and what to do (statusLabel), on every surface;
 * - the owner gets one notice per cause, however many tasks it holds.
 * A re-check (on supervise start, or the owner's "Fixed, check again") lets exactly one worker start
 * as the probe: its first sandboxed command that runs clears the hold, and the held tasks come back
 * ready, in the same worktree, with nothing charged to the retry budget. A probe that meets the same
 * cause puts the hold back as it was, with no new notice.
 * Stored in the ledger, so it survives a restart and every process sees it.
 */
export const ENV_CAUSES = ["sandbox"];
const KEY = "env.holds";
/** The answer to the cause's question that re-checks it. */
export const CHECK_AGAIN = "Fixed, check again";
/** Orchid's own tag and subject for a cause's one question. */
export const envTag = (cause) => `env:${cause}`;
/** The cause in a few plain words, for the task's status. */
const WHAT = { sandbox: "worker sandbox can't start" };
export function envCauseText(cause) {
    return WHAT[cause];
}
/** The cause gone, in a few plain words. */
const GONE = { sandbox: "the worker sandbox starts again" };
export function envResolvedText(cause) {
    return GONE[cause];
}
function read(ledger) {
    try {
        return JSON.parse(ledger.getSetting(KEY) ?? "{}") ?? {};
    }
    catch {
        return {};
    }
}
function write(ledger, holds) {
    ledger.setSetting(KEY, Object.keys(holds).length ? JSON.stringify(holds) : undefined);
}
/** The open holds. */
export function envHolds(ledger) {
    return ENV_CAUSES.map((c) => read(ledger)[c]).filter((h) => !!h);
}
/** The open hold on a task: it is paused and a cause holds it. The probe's task, made ready for the re-check, is not held. */
export function taskHold(ledger, taskId) {
    if (!taskId || ledger.getTask(taskId)?.status !== "paused")
        return undefined;
    return envHolds(ledger).find((h) => h.tasks.includes(taskId));
}
/**
 * Record that `cause` stopped a worker. `opened`: the hold is new (the owner is told once);
 * `checkFailed`: it was being re-checked and the probe met the same cause.
 */
export function openEnvHold(ledger, cause, detail, taskId, said, now = new Date()) {
    const holds = read(ledger);
    const before = holds[cause];
    const hold = before ? { ...before, detail } : { cause, detail, since: now.toISOString(), tasks: [] };
    if (said)
        hold.said = said;
    const checkFailed = !!before?.checking;
    delete hold.checking;
    if (taskId && !hold.tasks.includes(taskId))
        hold.tasks.push(taskId);
    holds[cause] = hold;
    write(ledger, holds);
    if (!before)
        ledger.logEvent("env.hold_opened", { cause, task: taskId ?? null, detail }, "supervisor");
    else if (checkFailed)
        ledger.logEvent("env.check_failed", { cause, task: taskId ?? null }, "supervisor");
    return { hold, opened: !before, checkFailed };
}
export function setHoldQuestion(ledger, cause, question) {
    const holds = read(ledger);
    const h = holds[cause];
    if (!h)
        return;
    h.question = question;
    write(ledger, holds);
}
/**
 * Start a re-check of every open hold: one worker start is let through as the probe, and the first
 * held task is made ready for it. Returns the holds being checked, with that task.
 */
export function startEnvCheck(ledger, by, now = new Date()) {
    const holds = read(ledger);
    const out = [];
    for (const c of ENV_CAUSES) {
        const h = holds[c];
        if (!h)
            continue;
        h.checking = { by, at: now.toISOString() };
        const task = h.tasks.find((t) => ledger.getTask(t)?.status === "paused");
        if (task)
            ledger.updateTask(task, { status: "ready" });
        out.push({ hold: h, ...(task ? { task } : {}) });
    }
    if (out.length) {
        write(ledger, holds);
        ledger.logEvent("env.check_started", { causes: out.map((o) => o.hold.cause), by }, "supervisor");
    }
    return out;
}
/** Clear a hold: it no longer stops anything. Returns it. */
export function clearEnvHold(ledger, cause, why) {
    const holds = read(ledger);
    const h = holds[cause];
    if (!h)
        return undefined;
    delete holds[cause];
    write(ledger, holds);
    ledger.logEvent("env.hold_resolved", { cause, tasks: h.tasks, why }, "supervisor");
    return h;
}
/** The probe `agent` showed the cause is gone: the holds it was checking. */
export function probePassed(ledger, agent) {
    return envHolds(ledger)
        .filter((h) => h.checking?.agent === agent)
        .map((h) => h.cause);
}
/** The probe `agent` ended without showing either way: the next start probes instead. */
export function releaseProbe(ledger, agent) {
    const holds = read(ledger);
    let changed = false;
    for (const h of Object.values(holds)) {
        if (h?.checking?.agent === agent) {
            delete h.checking.agent;
            changed = true;
        }
    }
    if (changed)
        write(ledger, holds);
}
/** "07:40": when a hold started, in the machine's local time. */
export function sinceText(iso) {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/** What the owner does about it, in one short clause. */
export function envRecovery(hold, cmd = "orchid") {
    const fix = /this is a bug/.test(hold.detail) ? "update Orchid (Orchid chose a folder that is too long: a bug)" : `run \`${cmd} doctor\` and fix what it reports`;
    return `${fix}, then answer ${hold.question !== undefined ? `question #${hold.question}` : "its question"} "${CHECK_AGAIN}"`;
}
/** A held task's status: "waiting: worker sandbox can't start (since 07:40) — <what to do>". */
export function heldLabel(hold, cmd = "orchid") {
    return `waiting: ${WHAT[hold.cause]} (since ${sinceText(hold.since)}) — ${envRecovery(hold, cmd)}`;
}
/**
 * Why no worker may start now, or undefined (#500): the one check every start path asks, through
 * spawnProblem and WorkerPool.start. While a re-check is under way the first start is let through as
 * the probe, and claims it; a later start of that same agent passes too. Worded without a
 * "Refused:" prefix: callers add it once (#334).
 */
export function envStartProblem(ledger, agentId, cmd = "orchid") {
    const holds = read(ledger);
    const open = ENV_CAUSES.map((c) => holds[c]).filter((h) => !!h);
    if (!open.length)
        return undefined;
    const blocking = open.filter((h) => {
        if (!h.checking)
            return true;
        const probe = h.checking.agent ? ledger.getAgent(h.checking.agent) : undefined;
        // A probe that never got going (its start failed, it ended) frees the slot.
        if (h.checking.agent && h.checking.agent !== agentId && probe && (probe.status === "queued" || probe.status === "running"))
            return true;
        return false;
    });
    if (!blocking.length) {
        let claimed = false;
        for (const h of open) {
            if (h.checking && h.checking.agent !== agentId) {
                h.checking.agent = agentId;
                claimed = true;
            }
        }
        if (claimed) {
            write(ledger, holds);
            ledger.logEvent("env.probe_started", { agent: agentId, causes: open.map((h) => h.cause) }, "supervisor");
        }
        return undefined;
    }
    const h = blocking[0];
    const checking = h.checking?.agent ? ` ${h.checking.agent} is checking whether it is fixed; the rest wait for its result.` : "";
    return `not starting ${agentId}: ${WHAT[h.cause]} (since ${sinceText(h.since)}), so every worker would fail the same way.${checking} To go on: ${envRecovery(h, cmd)}.`;
}
