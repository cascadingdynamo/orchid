import { requireOwner } from "../authority/index.js";
import { weeklyReset } from "../streams/usage.js";
import { clearSpendFreely, setSpendFreely, spendFreely } from "../streams/usage-free.js";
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
export function ownerSpendFreely(ledger, who, now = Date.now(), account) {
    requireOwner(who, "usage.free");
    const running = spendFreely(ledger, now);
    if (running)
        return { kind: "already", state: running };
    const until = weeklyReset(ledger, now, account);
    if (!until)
        return { kind: "no-reset" };
    return { kind: "on", state: setSpendFreely(ledger, until, who.id, now) };
}
/** Back to paced before the reset. False when spending freely was not on. */
export function ownerSpendPaced(ledger, who, now = Date.now()) {
    requireOwner(who, "usage.free");
    return clearSpendFreely(ledger, who.id, now);
}
/** The reply for an outcome, the same words from the CLI and Discord. */
export function spendFreelyText(o, cmd = "orchid") {
    const at = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    if (o.kind === "no-reset")
        return "Not turned on: Orchid doesn't know when your weekly limit resets yet. Claude Code reports it with the first usage reading, so try again once a session has run.";
    if (o.kind === "already")
        return `Already spending freely until ${at(o.state.until)}.`;
    return `Spending freely until ${at(o.state.until)}, the next weekly reset: pacing is off, and usage.hardLimit still stops new streams. \`${cmd} usage paced\` ends it sooner.`;
}
