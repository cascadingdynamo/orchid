import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { forecast, warnAhead } from "../../src/schedule/forecast.js";
import { addSchedule, AHEAD_CHOICES, tick, type WindowReading } from "../../src/schedule/schedule.js";
import { usageBudget } from "../../src/streams/usage.js";
import { learnRatio, translate, weekPerSession } from "../../src/streams/ratio.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const at = (iso: string) => Date.parse(iso);
const H = 3_600_000;
const project = () => new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
// Friday 2026-12-04 12:00 UTC; the week resets Sunday 2026-12-06 00:00.
const NOW = at("2026-12-04T12:00:00Z");
const week = (used: number): WindowReading => ({ window: "seven_day", used, resetsAt: at("2026-12-06T00:00:00Z"), length: 168 * H });

describe("usage forecast for scheduled jobs", () => {
  it("warns days ahead when a job may not fit before the weekly reset, and not when it will", () => {
    const p = project();
    addSchedule(p.ledger, { when: "every saturday at 10am", what: "write the weekly report", by: "owner", id: "report", now: new Date("2026-12-01T00:00:00Z") });
    // 40% used five days into the week: plenty of room.
    expect(forecast(p.ledger, NOW, [week(0.4)], 0.9, "UTC")).toEqual([]);
    // 90% on Friday with the reset on Sunday: the Saturday job is at risk.
    const [risk] = forecast(p.ledger, NOW, [week(0.9)], 0.9, "UTC");
    expect(risk).toMatchObject({ window: "seven_day", due: at("2026-12-05T10:00:00Z") });
    const asked = warnAhead(p.ledger, NOW, [week(0.9)], 0.9, "UTC");
    const q = p.ledger.getQuestion(asked[0]!.question)!;
    expect(q.options).toEqual([...AHEAD_CHOICES]);
    expect(q.text).toMatch(/"report".*due Sat.*the weekly limit is 90% used.*resets Sun/);
    // Once per job per reset; again only when it gets worse.
    expect(warnAhead(p.ledger, NOW + H, [week(0.91)], 0.9, "UTC")).toEqual([]);
    expect(warnAhead(p.ledger, NOW + 2 * H, [week(1.1)], 0.9, "UTC")).toHaveLength(1);
    p.close();
  });

  it("counts the jobs due before it, and checks every window: a 5-hour one can be waited out", () => {
    const p = project();
    const created = new Date("2026-12-04T11:00:00Z");
    addSchedule(p.ledger, { when: "daily at 1pm", what: "triage the inbox", by: "owner", id: "triage", size: "large", now: created });
    addSchedule(p.ledger, { when: "daily at 2pm", what: "review the open PRs", by: "owner", id: "prs", now: created });
    // The 5-hour window, 2 of 5 hours in at 50%: the burn alone reaches about 1.0 by 14:00.
    const session: WindowReading = { window: "five_hour", used: 0.5, resetsAt: at("2026-12-04T15:00:00Z"), length: 5 * H };
    const risks = forecast(p.ledger, NOW, [week(0.3), session], 0.9, "UTC");
    expect(risks.map((r) => `${r.schedule.id} ${r.window}`).sort()).toEqual(["prs five_hour", "triage five_hour"]);
    // In the week alone, the large job before it is what pushes "prs" over.
    expect(forecast(p.ledger, NOW, [week(0.72)], 0.9, "UTC").map((r) => r.schedule.id)).toEqual(["prs"]);
    // Sizes are weekly shares; a 5-hour window feels them about seven times as much: a large job
    // (15% of the week) does not fit in a fresh session's last two hours.
    const fresh: WindowReading = { ...session, used: 0.05 };
    expect(forecast(p.ledger, NOW, [week(0.1), fresh], 0.9, "UTC").map((r) => `${r.schedule.id} ${r.window}`)).toContain("triage five_hour");

    // Moving it after the reset runs it once that window resets.
    const [a] = warnAhead(p.ledger, NOW, [week(0.3), session], 0.9, "UTC").filter((x) => x.risk.schedule.id === "prs");
    p.ledger.answerQuestion(a!.question, "Move it after the reset", OWNER);
    const ok = () => ({ level: "ok" as const });
    expect(tick(p.ledger, at("2026-12-04T14:00:00Z"), ok, "UTC").run.map((s) => s.id)).not.toContain("prs");
    expect(tick(p.ledger, at("2026-12-04T15:01:00Z"), ok, "UTC").run.map((s) => s.id)).toContain("prs");
    p.close();
  });

  it("reserving usage slows streams down until the job has run", () => {
    const p = project();
    addSchedule(p.ledger, { when: "every saturday at 10am", what: "write the weekly report", by: "owner", id: "report", size: "large", now: new Date("2026-12-01T00:00:00Z") });
    const reading = { status: "allowed", utilization: 0.8, window: "seven_day", resetsAt: at("2026-12-06T00:00:00Z"), at: new Date(NOW).toISOString() };
    p.ledger.setSetting("usage.window.seven_day", JSON.stringify(reading));
    const config = { ...DEFAULT_CONFIG };
    const before = usageBudget(p.ledger, config, NOW, undefined);
    const [a] = warnAhead(p.ledger, NOW, [week(0.8)], 0.9, "UTC");
    p.ledger.answerQuestion(a!.question, "Reserve usage for it", OWNER);
    tick(p.ledger, NOW + 60_000, () => ({ level: "ok" }), "UTC");
    const after = usageBudget(p.ledger, config, NOW + 60_000, undefined);
    expect(before.level).not.toBe("hard");
    expect(after.level).toBe("hard");
    // At due time it runs (it is not at the limit itself), and the reservation ends.
    const ran = tick(p.ledger, at("2026-12-05T10:00:00Z"), () => ({ level: "soft" }), "UTC");
    expect(ran.run.map((s) => s.id)).toEqual(["report"]);
    expect(usageBudget(p.ledger, config, at("2026-12-05T10:01:00Z"), undefined).level).not.toBe("hard");
    p.close();
  });

  it("learns how much of the week a 5-hour window is, starting from a seventh", () => {
    const p = project();
    expect(weekPerSession(p.ledger)).toEqual({ ratio: 1 / 7, samples: 0 });
    const fiveReset = at("2026-12-04T15:00:00Z");
    const weekReset = at("2026-12-06T00:00:00Z");
    learnRatio(p.ledger, { used: 0.2, resetsAt: fiveReset }, { used: 0.5, resetsAt: weekReset });
    // The 5-hour window rose 50 points while the week rose 5: a session is a tenth of the week here.
    learnRatio(p.ledger, { used: 0.7, resetsAt: fiveReset }, { used: 0.55, resetsAt: weekReset });
    const { ratio, samples } = weekPerSession(p.ledger);
    expect(samples).toBe(1);
    expect(ratio).toBeCloseTo((1 / 7 + 0.1) / 2, 5);
    // A reset in between is not a sample.
    learnRatio(p.ledger, { used: 0.1, resetsAt: fiveReset + 5 * H }, { used: 0.56, resetsAt: weekReset });
    expect(weekPerSession(p.ledger).samples).toBe(1);
    expect(translate(0.5, "five_hour", "seven_day", 0.1)).toBeCloseTo(0.05);
    expect(translate(0.05, "seven_day", "five_hour", 0.1)).toBeCloseTo(0.5);
    p.close();
  });
});
