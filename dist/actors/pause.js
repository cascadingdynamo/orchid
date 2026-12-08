/**
 * The owner's pause (/orchid pause, `orchid pause`): all Claude use stops, the orchestrator's
 * session and its workers with it, and Orchid's own actors hold until the owner resumes (#120).
 * Stored in the ledger, so it survives a restart and every process sees it.
 */
export const PAUSED_KEY = "paused";
/** The work the pause interrupted, for the resume to pick up first. */
export const PAUSED_WORK_KEY = "paused.work";
export function isPaused(ledger) {
    return ledger.getSetting(PAUSED_KEY) === "1";
}
export function setPaused(ledger, on) {
    ledger.setSetting(PAUSED_KEY, on ? "1" : undefined);
}
/** Read and clear the interrupted work. */
export function takePausedWork(ledger) {
    const raw = ledger.getSetting(PAUSED_WORK_KEY);
    if (!raw)
        return undefined;
    ledger.setSetting(PAUSED_WORK_KEY, undefined);
    try {
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}
