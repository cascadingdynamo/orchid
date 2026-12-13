import { idleStatus, isPaused } from "../actors/index.js";
import { LINE_BREAK } from "../text/lines.js";
import { waitingOnOwner } from "./waiting.js";
export const STATE_LABEL = { working: "Working", waiting: "Waiting on you", idle: "Idle", paused: "Paused", blocked: "Blocked" };
const firstLine = (s) => s.split(LINE_BREAK)[0].trim();
const utc = (iso) => `${iso.slice(11, 16)} UTC`;
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const quoted = (s) => `"${s.length > 80 ? `${s.slice(0, 79)}…` : s}"`;
/** One thing that waits, named the way the owner finds it: a question by number, a task by id. */
export function waitingName(e) {
    switch (e.kind) {
        case "question":
        case "approval":
            return `question #${e.question.id} ${quoted(e.title)}`;
        case "merge":
            return `stream ${e.stream.name} waits for your merge`;
        case "blocked":
            return `task ${e.task.id} is blocked (${quoted(e.task.title)})`;
        case "halted":
            return `the orchestrator halted: ${e.title}`;
        case "proposal":
            return `proposed task ${e.task.id} ${quoted(e.task.title)}`;
    }
}
/** "question #7 "Ship it?"", or the first one and how many more. */
function waitingList(waiting) {
    const first = waitingName(waiting[0]);
    return waiting.length > 1 ? `${first}, and ${waiting.length - 1} more` : first;
}
/**
 * The owner's state and its line. Precedence: paused, then blocked (halted, a usage or budget
 * stop), then working (a turn or a worker runs), then waiting (nothing runs and something needs
 * the owner), then idle. While paused, blocked or working, the line still says how many things wait
 * on the owner (a halt is the state's own reason, not counted again).
 */
export function ownerStateOf(i) {
    const sup = i.supervisor;
    const waiting = i.waiting.filter((e) => e.kind !== "halted");
    const n = waiting.length;
    const also = n ? ` ${count(n, "thing waits", "things wait")} on you: ${waitingList(waiting)}.` : "";
    const say = (state, reason) => ({ state, line: `${STATE_LABEL[state]}: ${reason}${/[.?!]$/.test(reason) ? "" : "."}${also}` });
    if (i.paused || sup?.state === "paused")
        return say("paused", "the owner paused Orchid, so nothing new starts.");
    if (sup?.state === "halted")
        return say("blocked", firstLine(sup.haltReason ?? "the orchestrator halted."));
    if (sup?.state === "limited" || sup?.limit) {
        if (sup.limit?.kind === "budget")
            return say("blocked", "stopped at the API budget: raise apiBudget.monthlyUsd or wait for the next month.");
        return say("blocked", sup.limit?.resumeAt ? `usage limit reached; work resumes at ${utc(sup.limit.resumeAt)}.` : "usage limit reached; work resumes when it resets.");
    }
    if (i.turnActive || i.agentsRunning > 0) {
        return say("working", [i.turnActive ? "the orchestrator is mid-turn" : "", i.agentsRunning ? count(i.agentsRunning, "worker runs", "workers run") : ""].filter(Boolean).join("; "));
    }
    if (n)
        return { state: "waiting", line: `${STATE_LABEL.waiting} (${n}): ${waitingList(waiting)}.` };
    if (!i.running)
        return say("idle", "Orchid is not running here; `orchid supervise` starts it.");
    if (!sup)
        return say("idle", "watching only; no orchestrator runs here.");
    if (i.idle?.maintenance)
        return say("idle", "the roadmap is done (Maintenance). Orchid fixes reproduced bugs and security issues, and starts no new features.");
    if (i.idle)
        return say("idle", i.idle.reason?.replace(/^Idle /, "") ?? "no new development starts.");
    return say("idle", "nothing is running and nothing needs you.");
}
/**
 * The one builder of the owner's state: what waits on the owner (waitingOnOwner, as the dashboard
 * lists it: proposed work is not counted yet) and the state's line.
 */
export function ownerState(src, now = Date.now()) {
    const { ledger, config, supervisor } = src;
    const running = src.running ?? true;
    const waiting = waitingOnOwner({ ledger, root: src.root, config, supervisor }, now).filter((e) => e.kind !== "proposal");
    const st = idleStatus(ledger, config, now);
    const status = supervisor?.status();
    const { state, line } = ownerStateOf({
        paused: isPaused(ledger),
        idle: st.state === "working" ? null : { maintenance: st.state === "maintenance", reason: st.line ?? null },
        supervisor: supervisor ? { state: supervisor.state, haltReason: supervisor.haltReason, limit: status?.limit } : undefined,
        running,
        turnActive: !!status?.turnActive,
        // A worker marked running by an Orchid that is not running has stopped (workerStatuses).
        agentsRunning: running ? ledger.listAgents({ active: true }).filter((a) => a.role === "worker" && a.status === "running").length : 0,
        waiting,
    });
    return { state, line, waiting };
}
/** The daemon's last line, for `orchid status` while it runs: only its process knows the turn, a halt or a limit. */
export const OWNER_STATE_SETTING = "owner.state";
