import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { addSchedule, CHOICES, relabel, formatSchedules, recordJobUsage, tick, usageConcern, usageHint, type Schedule } from "../../src/schedule/schedule.js";
import { workSummary } from "../../src/schedule/summary.js";
import { describeWhen, nextRun, parseWhen } from "../../src/schedule/when.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const at = (iso: string) => Date.parse(iso);
const project = () => new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());

describe("plain-English times", () => {
  it("reads the common ways of saying when", () => {
    expect(describeWhen(parseWhen("every night"))).toBe("every day at 02:00");
    expect(describeWhen(parseWhen("every Friday at 5pm"))).toBe("Fridays at 17:00");
    expect(describeWhen(parseWhen("weekdays at 9:30"))).toBe("weekdays at 09:30");
    expect(describeWhen(parseWhen("every monday and thursday at 8am"))).toBe("Mondays and Thursdays at 08:00");
    expect(describeWhen(parseWhen("every 6 hours"))).toBe("every 6 hours");
    expect(describeWhen(parseWhen("hourly"))).toBe("every hour");
    expect(describeWhen(parseWhen("daily at noon"))).toBe("every day at 12:00");
    expect(() => parseWhen("whenever you feel like it")).toThrow(/could not read.*every friday at 5pm/);
    expect(() => parseWhen("every 1 minute")).toThrow(/too often/);
  });

  it("finds the next time in a time zone, across days", () => {
    const fri = parseWhen("every friday at 5pm");
    // Wednesday 2026-12-02 12:00 UTC -> Friday 2026-12-04 17:00 in Berlin (16:00 UTC).
    expect(new Date(nextRun(fri, at("2026-12-02T12:00:00Z"), { timeZone: "Europe/Berlin" })).toISOString()).toBe("2026-12-04T16:00:00.000Z");
    expect(new Date(nextRun(fri, at("2026-12-04T16:00:00Z"), { timeZone: "Europe/Berlin" })).toISOString()).toBe("2026-12-11T16:00:00.000Z");
    expect(new Date(nextRun(parseWhen("every night"), at("2026-12-04T01:00:00Z"), { timeZone: "UTC" })).toISOString()).toBe("2026-12-04T02:00:00.000Z");
  });
});

describe("scheduled jobs", () => {
  it("runs a due job once, even after a long gap, and the summary job uses no Claude", () => {
    const p = project();
    const now = new Date("2026-12-04T10:00:00Z");
    addSchedule(p.ledger, { when: "every night", what: "summary", by: "owner", now });
    const ok = () => ({ level: "ok" as const });
    expect(tick(p.ledger, at("2026-12-04T20:00:00Z"), ok, "UTC").run).toEqual([]);
    // Two nights later: once, not twice.
    expect(tick(p.ledger, at("2026-12-06T03:00:00Z"), ok, "UTC").run.map((s) => s.what)).toEqual(["summary"]);
    expect(tick(p.ledger, at("2026-12-06T03:01:00Z"), ok, "UTC").run).toEqual([]);
    // At the usage limit, the built-in summary still runs: it never asks.
    expect(tick(p.ledger, at("2026-12-07T02:00:00Z"), () => ({ level: "hard" }), "UTC").run).toHaveLength(1);
    expect(formatSchedules(p.ledger, at("2026-12-07T03:00:00Z"), "UTC")).toMatch(/every day at 02:00.*-> summary/);
    p.close();
  });

  it("asks an hour ahead when usage is tight, and does what the owner chose", () => {
    const p = project();
    addSchedule(p.ledger, { when: "every friday at 5pm", what: "review the open PRs", by: "owner", id: "prs", now: new Date("2026-12-01T00:00:00Z") });
    const tight = () => ({ level: "soft" as const, reason: "usage is ahead of pace", resetsAt: at("2026-12-04T20:00:00Z") });
    // Not due yet: nothing at due-time (the forecast warns ahead).
    expect(tick(p.ledger, at("2026-12-04T16:10:00Z"), tight, "UTC").asked).toEqual([]);
    // Due with usage tight: one question, and the run is held.
    const due = tick(p.ledger, at("2026-12-04T17:00:00Z"), tight, "UTC");
    expect(due.asked).toHaveLength(1);
    const q = p.ledger.getQuestion(due.asked[0]!.question)!;
    expect(q.options).toEqual([...CHOICES]);
    expect(q.text).toMatch(/"prs".*usage is ahead of pace/);
    expect(tick(p.ledger, at("2026-12-04T17:01:00Z"), tight, "UTC")).toMatchObject({ run: [], asked: [] });
    // "Move it after the reset": runs after it.
    p.ledger.answerQuestion(q.id, "Move it after the reset", OWNER);
    expect(tick(p.ledger, at("2026-12-04T17:05:00Z"), tight, "UTC").deferred).toHaveLength(1);
    expect(tick(p.ledger, at("2026-12-04T19:00:00Z"), tight, "UTC").run).toEqual([]);
    expect(tick(p.ledger, at("2026-12-04T20:01:00Z"), tight, "UTC").run.map((s) => s.id)).toEqual(["prs"]);

    // Next week: skip.
    const next = tick(p.ledger, at("2026-12-11T17:00:00Z"), tight, "UTC");
    p.ledger.answerQuestion(next.asked[0]!.question, "Skip this time", OWNER);
    expect(tick(p.ledger, at("2026-12-11T17:01:00Z"), tight, "UTC").skipped.map((s) => s.id)).toEqual(["prs"]);
    expect(workSummary(p.ledger, at("2026-12-01T00:00:00Z"), Date.now() + 86_400_000) /* events carry the real clock, so the window must reach now */).toMatch(/held for usage: prs waited for the usage reset, prs skipped/);
    p.close();
  });

  it("the summary's window is not crowded out by one row per Discord post (#295 review)", () => {
    const p = project();
    p.ledger.addTask({ id: "T1", title: "Parse" });
    p.ledger.transaction(() => {
      for (let i = 0; i < 20_001; i++) p.ledger.logEvent("discord.posted", { via: "send" }, "discord");
    });
    const now = Date.now() + 60_000;
    expect(workSummary(p.ledger, now - 86_400_000, now)).toMatch(/New tasks: 1\./);
    p.close();
  });

  it("weighs priority and size against usage", () => {
    const job = (priority?: Schedule["priority"], size?: Schedule["size"]): Schedule => ({ id: "j", when: "hourly", what: "x", created_at: "", by: "o", priority, size });
    expect(usageConcern(job("high"), { level: "soft" })).toBeUndefined();
    expect(usageConcern(job("high"), { level: "hard" })).toBeDefined();
    expect(usageConcern(job(), { level: "soft" })).toBeDefined();
    expect(usageConcern(job("normal", "small"), { level: "soft" })).toBeUndefined();
    expect(usageConcern(job("normal", "large"), { level: "ok", used: 0.7 })).toMatch(/70%/);
    expect(usageConcern(job(), { level: "ok", used: 0.7 })).toBeUndefined();
    expect(usageConcern(job("normal", "extra-large"), { level: "ok", used: 0.45 })).toMatch(/45%/);
    expect(usageConcern(job("high", "extra-large"), { level: "soft" })).toBeDefined();
  });

  it("relabels a job up after one big run, and down only after five small ones, whoever set it", () => {
    const share = (...xs: number[]) => xs.map((x) => ({ share: x }));
    expect(relabel("small", share(0.12))).toBe("large");
    expect(relabel("large", share(0.3))).toBe("extra-large");
    expect(relabel("large", share(0.01, 0.01, 0.01, 0.01))).toBeUndefined();
    expect(relabel("large", share(0.01, 0.02, 0.05, 0.01, 0.01))).toBe("medium");
    expect(relabel("large", share(0.01, 0.02, 0.15, 0.01, 0.01))).toBeUndefined();
    // Share of the plan first; tokens only when there is no share to go by.
    expect(relabel("small", [{ share: 0.01, tokens: 5_000_000 }])).toBeUndefined();
    expect(relabel("small", [{ tokens: 1_500_000 }])).toBe("large");

    const p = project();
    addSchedule(p.ledger, { when: "every 6 hours", what: "review the open PRs", by: "owner", id: "prs", size: "small", now: new Date("2026-12-01T00:00:00Z") });
    let t = at("2026-12-01T00:00:00Z");
    const run = (rise: number) => {
      p.ledger.setSetting("tokens.total", String(Number(p.ledger.getSetting("tokens.total") ?? 0) + 1000));
      t += 6 * 3_600_000;
      const week = (used: number) => [{ window: "seven_day", used, resetsAt: at("2026-12-31T00:00:00Z"), length: 168 * 3_600_000 }];
      tick(p.ledger, t, () => ({ level: "ok", used: 0.2, windows: week(0.2) }), "UTC");
      return recordJobUsage(p.ledger, t + 3_600_000, week(0.2 + rise)).map((x) => `${x.from}->${x.to}`);
    };
    expect(run(0.12)).toEqual(["small->large"]);
    expect(usageHint(p.ledger, "prs")).toBe("sized large by Orchid from its runs (1 so far)");
    expect([run(0.01), run(0.01), run(0.01), run(0.01)].flat()).toEqual([]);
    expect(run(0.01)).toEqual(["large->small"]);
    expect(formatSchedules(p.ledger, t, "UTC")).not.toMatch(/%/);
    expect(p.ledger.listEvents({ kind: "schedule.relabelled" })).toHaveLength(2);
    p.close();
  });
});

describe("held jobs", () => {
  it("a held job stays due and runs once when the hold ends", () => {
    const p = project();
    addSchedule(p.ledger, { when: "every night", what: "sweep", by: "owner", now: new Date("2026-12-04T10:00:00Z") });
    const ok = () => ({ level: "ok" as const });
    expect(tick(p.ledger, at("2026-12-05T03:00:00Z"), ok, "UTC", () => true).run).toEqual([]);
    expect(tick(p.ledger, at("2026-12-05T04:00:00Z"), ok, "UTC").run.map((s) => s.what)).toEqual(["sweep"]);
    expect(tick(p.ledger, at("2026-12-05T04:01:00Z"), ok, "UTC").run).toEqual([]);
    p.close();
  });
});
