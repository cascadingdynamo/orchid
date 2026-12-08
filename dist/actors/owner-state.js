import { enterIdle, leaveIdle } from "./idle.js";
/** Turn Idle on and tell the orchestrator. False when it already was. */
export function ownerIdle(ledger, sup, by) {
    const entered = enterIdle(ledger, by);
    sup?.noticeIdle?.();
    return entered;
}
/** Leave Idle and, unless the orchestrator is already running, resume it (#111, #120). */
export async function ownerResume(ledger, sup, by) {
    if (leaveIdle(ledger, by)) {
        sup?.noticeIdle?.();
        if (!sup || sup.state === "running")
            return "left-idle";
    }
    if (!sup)
        return "no-supervisor";
    const limited = sup.state === "limited";
    const budget = limited && sup.budgetReason !== undefined;
    await sup.resume();
    const after = sup.state;
    if (after === "halted")
        return "halted";
    if (budget)
        return after === "limited" ? "over-budget" : "resumed";
    if (!limited && after === "limited")
        return "pause-lifted";
    return limited ? "trying" : "resumed";
}
