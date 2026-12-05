import { DEFAULT_RATIO, translate } from "../streams/ratio.js";
import { AHEAD_CHOICES, getOcc, isBuiltin, listSchedules, nextFor, scheduleTag, setOcc, SIZE_SHARE } from "./schedule.js";
/** Share of a window burnt per ms so far in it. */
function burnRate(w, now) {
    const elapsed = w.length - (w.resetsAt - now);
    return elapsed > 0 ? w.used / elapsed : 0;
}
/** Jobs at risk of not fitting before a window resets, worst window per job. */
export function forecast(ledger, now, windows, hardLimit, timeZone, ratio = DEFAULT_RATIO) {
    const jobs = listSchedules(ledger)
        .filter((s) => !s.paused && !isBuiltin(s))
        .flatMap((s) => {
        try {
            const occ = getOcc(ledger, s.id);
            // Already moved after a reset, or reserved: nothing to warn about.
            if (occ?.deferUntil || occ?.reserved)
                return [];
            return [{ s, due: nextFor(ledger, s, now, timeZone) }];
        }
        catch {
            return [];
        }
    })
        .sort((a, b) => a.due - b.due);
    const worst = new Map();
    for (const w of windows) {
        if (w.resetsAt <= now)
            continue;
        const rate = burnRate(w, now);
        let before = 0;
        for (const j of jobs) {
            if (j.due >= w.resetsAt)
                break;
            // Sizes are in weekly terms; a 5-hour window feels a job about 1/ratio times as much.
            const own = translate(SIZE_SHARE[j.s.size ?? "medium"], "seven_day", w.window, ratio);
            const projected = w.used + rate * Math.max(0, j.due - now) + before + own;
            before += own;
            if (projected < hardLimit)
                continue;
            const had = worst.get(j.s.id);
            if (!had || projected > had.projected)
                worst.set(j.s.id, { schedule: j.s, due: j.due, window: w.window, resetsAt: w.resetsAt, projected });
        }
    }
    return [...worst.values()];
}
const WINDOW_NAME = { five_hour: "5-hour", seven_day: "weekly", seven_day_opus: "weekly Opus", seven_day_sonnet: "weekly Sonnet" };
const pct = (x) => `${Math.round(x * 100)}%`;
/** How bad, in steps, so a warning repeats only when it gets worse. */
const severity = (projected) => (projected >= 1.2 ? 3 : projected >= 1 ? 2 : 1);
/**
 * Warn about the jobs at risk: once per job per reset of the binding window, again only when it
 * gets worse. Returns the questions asked.
 */
export function warnAhead(ledger, now, windows, hardLimit, timeZone, ratio = DEFAULT_RATIO) {
    const out = [];
    const when = (t) => new Date(t).toLocaleString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    for (const r of forecast(ledger, now, windows, hardLimit, timeZone, ratio)) {
        const occ = getOcc(ledger, r.schedule.id);
        const asked = occ?.question !== undefined ? ledger.getQuestion(occ.question) : undefined;
        if (occ && occ.due === r.due && occ.resetsAt === r.resetsAt && severity(r.projected) <= severity(occ.risk ?? 0))
            continue;
        if (asked?.status === "open")
            ledger.cancelQuestion(asked.id);
        const w = windows.find((x) => x.window === r.window);
        const name = WINDOW_NAME[r.window] ?? r.window.replace(/_/g, " ");
        const q = ledger.askQuestion({
            agent_id: scheduleTag(r.schedule.id),
            kind: "choose",
            options: [...AHEAD_CHOICES],
            recommend: r.projected >= 1 ? "Move it after the reset" : "Reserve usage for it",
            why: r.projected >= 1
                ? "At this pace the limit runs out before it is due; after the reset it has the whole window."
                : "It should fit if streams slow down to leave room for it.",
            text: `The scheduled job "${r.schedule.id}" (${r.schedule.what.slice(0, 100)}, ${r.schedule.size ?? "medium"}) is due ${when(r.due)}, and may not have the usage to run: ` +
                `the ${name} limit is ${pct(w.used)} used and at this pace, with the jobs due before it, would be about ${pct(Math.min(r.projected, 1.5))} by then. It resets ${when(r.resetsAt)}.\n` +
                `Run anyway, reserve usage for it (streams slow down to leave room), move it after the reset, or skip this time?`,
        });
        setOcc(ledger, r.schedule.id, { due: r.due, question: q.id, resetsAt: r.resetsAt, risk: r.projected });
        ledger.logEvent("schedule.at_risk", { id: r.schedule.id, window: r.window, projected: r.projected, due: new Date(r.due).toISOString(), question: q.id }, "schedule");
        out.push({ risk: r, question: q.id });
    }
    return out;
}
