/**
 * Idle mode (Marc, 2026-12-05): the orchestrator stays on as a chatbot with its context, and
 * nothing develops. Orchid itself refuses new streams, workers and task starts, and holds its
 * development actors; work already running finishes. The state is a ledger setting, so it
 * survives a restart and every process (the daemon, the CLI, hooks) sees the same answer.
 */
const KEY = "idle";
/** The idle.after release that already turned Idle on, so leaving Idle does not re-enter it. */
const FIRED_KEY = "idle.after.fired";
export function idleState(ledger) {
    const raw = ledger.getSetting(KEY);
    if (!raw)
        return undefined;
    try {
        return JSON.parse(raw);
    }
    catch {
        return { since: "", by: "unknown" };
    }
}
export function isIdle(ledger) {
    return ledger.getSetting(KEY) !== undefined;
}
/** Turn Idle on. False when it already was. */
export function enterIdle(ledger, by, now = new Date()) {
    if (isIdle(ledger))
        return false;
    ledger.transaction(() => {
        ledger.setSetting(KEY, JSON.stringify({ since: now.toISOString(), by }));
        ledger.logEvent("idle.entered", { by }, by);
    });
    return true;
}
/** Turn Idle off. False when it was not on. */
export function leaveIdle(ledger, by) {
    const was = idleState(ledger);
    if (!was)
        return false;
    ledger.transaction(() => {
        ledger.setSetting(KEY, undefined);
        ledger.logEvent("idle.left", { by, since: was.since }, by);
    });
    return true;
}
/**
 * The idle.after trigger: once the named release tag exists, turn Idle on, once per tag. Returns
 * the tag when it fired.
 */
export function idleAfter(ledger, tag, tagExists, now = new Date()) {
    if (!tag || ledger.getSetting(FIRED_KEY) === tag || !tagExists(tag))
        return undefined;
    ledger.setSetting(FIRED_KEY, tag);
    return enterIdle(ledger, `idle.after (${tag})`, now) ? tag : undefined;
}
/**
 * The Idle variant Orchid enters by itself when the roadmap is done (#130): every ROADMAP task's
 * issue is closed and nothing is open (src/streams/roadmap-done.ts). Unlike the owner's Idle,
 * bug and security fixes still run, and open PRs still land and release; new features, planning
 * from roadmap gaps and upkeep for its own sake wait. A new ROADMAP task or the owner resumes.
 */
export const ROADMAP_DONE = "roadmap done";
/** Whether Orchid is idle because the roadmap is done, so fixes go through. */
export function fixesAllowed(ledger) {
    return idleState(ledger)?.by === ROADMAP_DONE;
}
/** Fix work: the fix lane (bug and security fixes; a critical task opens in it too). */
export function isFixWork(task) {
    return task.lane === "fix" || task.severity === "critical";
}
/**
 * Whether Idle holds a development move. `fix` says the move serves fix work (a fix task, or a
 * worker, which can only work on a task that was let start): in the roadmap-done variant it goes through.
 */
export function idleHolds(ledger, fix = false) {
    const state = idleState(ledger);
    if (!state)
        return false;
    return !(fix && state.by === ROADMAP_DONE);
}
/**
 * Whether a worker for `taskId` serves fix work: its task is in the fix lane or critical. A worker
 * with no task, or a task the ledger does not have, does not. Private: workerStartHeld is the rule.
 */
function workerIsFixWork(ledger, taskId) {
    const task = taskId ? ledger.getTask(taskId) : undefined;
    return !!task && isFixWork(task);
}
/**
 * Whether Idle holds starting a worker for `taskId` (#170): the one rule for every place a worker
 * starts. `orchid agent start` and the PreToolUse hook (spawnProblem), `agent register --role
 * worker`, and the supervisor's fresh agent for a failed worker all ask it, through
 * workerStartRefusal or directly; none restates it (a test keeps it so). In the roadmap-done
 * variant a worker starts only for fix work; in the owner's Idle, none starts.
 */
export function workerStartHeld(ledger, taskId) {
    return idleHolds(ledger, workerIsFixWork(ledger, taskId));
}
/** Why Idle holds starting a worker for `taskId`, or undefined when it may start (workerStartHeld). */
export function workerStartRefusal(ledger, taskId, cmd = "orchid") {
    return workerStartHeld(ledger, taskId) ? idleRefusal(WORKER_START, cmd, fixesAllowed(ledger)) : undefined;
}
/** The move a worker-start refusal names. */
const WORKER_START = "starting a worker";
/** What the orchestrator is told in the roadmap-done variant: its prompt and the live notice say the same. */
export function roadmapDoneBrief(cmd = "orchid") {
    return ("The roadmap is done: every ROADMAP task's issue is closed. Keep answering the owner. Reproduced bug and security fixes still run " +
        `(fix-lane tasks: \`${cmd} next\` offers them), and open PRs still land. Start no new feature, no planning from roadmap gaps and no upkeep ` +
        `for its own sake (a failing check with evidence is a bug): Orchid refuses them. File what the owner asks for with \`${cmd} task add\` ` +
        "(it goes to the inbox). Work resumes when a new ROADMAP task is merged or the owner resumes.");
}
/** Why a development move is refused in Idle, and what to do instead. */
export function idleRefusal(what, cmd = "orchid", roadmapDone = false) {
    if (roadmapDone)
        return `Refused: the roadmap is done, so ${what} waits. Only bug and security fixes run until a new ROADMAP task is merged or the owner resumes. File it with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for the owner.`;
    return `Refused: Orchid is idle, so ${what} waits until the owner resumes. File what the owner asks for with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for later.`;
}
export function idleConfig(raw, file) {
    if (raw === undefined)
        return {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(`${file}: idle must be an object, such as {"after": "v0.1.0"}`);
    const after = raw.after;
    if (after !== undefined && (typeof after !== "string" || !after.trim() || /\s/.test(after)))
        throw new Error(`${file}: idle.after must be a release tag, such as "v0.1.0"`);
    return { after };
}
