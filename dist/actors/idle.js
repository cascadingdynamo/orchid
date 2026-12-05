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
/** Why a development move is refused in Idle, and what to do instead. */
export function idleRefusal(what, cmd = "orchid") {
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
