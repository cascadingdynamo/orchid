import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  actorRuns,
  enterIdle,
  HOURS,
  HOURS_OVERRIDE_KEY,
  idleConfig,
  idleState,
  idleStatus,
  isPaused,
  leaveIdleOf,
  ownerLeaveIdle,
  ownerResume,
  ROADMAP_DONE,
  setPaused,
  workingHours,
  type HoursSource,
} from "../../src/actors/index.js";
import { hoursAt, hoursConfig, whenText } from "../../src/actors/hours.js";
import { OwnerWatch } from "../../src/authority/watch.js";
import Database from "../../src/db/sqlite.js";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { canOpen } from "../../src/streams/next.js";
import { usageBudget } from "../../src/streams/usage.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo } from "../helpers.js";

const F = "orchid.config.json";
const H = 3_600_000;
/** Monday 2026-12-07, at `h` o'clock UTC, `day` days later. */
const mon = (h: number, day = 0, m = 0) => Date.UTC(2026, 11, 7 + day, h, m);
const hours = (...windows: string[]) => hoursConfig(windows, F)!;
const cfg = (windows: string[], over: Partial<HoursSource> = {}): HoursSource => ({ idle: { hours: hours(...windows) }, timeZone: "UTC", ...over });
const WEEKDAYS = cfg(["weekdays 09:00-18:00"]);

describe("idle.hours: reading the windows", () => {
  it("reads day sets, lists and the object form with landing", () => {
    expect(hoursConfig(["weekdays 09:00-18:00"], F)).toEqual({ windows: [{ text: "weekdays 09:00-18:00", days: [1, 2, 3, 4, 5], start: 540, end: 1080 }], landing: false });
    expect(hours("weekends 10:00-13:00").windows[0]!.days).toEqual([0, 6]);
    expect(hours("daily 08:00-20:00").windows[0]!.days).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(hours("mon,wed 9:00 - 17:30").windows[0]).toMatchObject({ days: [1, 3], start: 540, end: 1050 });
    expect(hours("sat sun 10:00-12:00").windows[0]!.days).toEqual([0, 6]);
    expect(hours("friday 22:00-02:00").windows[0]).toMatchObject({ days: [5], start: 1320, end: 120 });
    expect(hoursConfig({ windows: ["weekdays 09:00-18:00"], landing: true }, F)!.landing).toBe(true);
    expect(hoursConfig(undefined, F)).toBeUndefined();
    expect(idleConfig({ after: "v1.0.0", hours: ["sat 10:00-13:00"] }, F).hours!.windows).toHaveLength(1);
  });

  it("refuses a bad entry with a plain error naming it", () => {
    expect(() => hoursConfig(["weekdays 09:00-18:00", "fri 25:00-02:00"], F)).toThrow(`${F}: idle.hours entry "fri 25:00-02:00" has "25:00", which is not a time from 00:00 to 23:59.`);
    expect(() => hoursConfig(["funday 09:00-17:00"], F)).toThrow(`idle.hours entry "funday 09:00-17:00" has "funday", which is not a set of days.`);
    expect(() => hoursConfig(["weekdays"], F)).toThrow(`idle.hours entry "weekdays" has no start-end time.`);
    expect(() => hoursConfig(["weekdays 9-17"], F)).toThrow(/entry "weekdays 9-17" has "9", which is not a time/);
    expect(() => hoursConfig([9], F)).toThrow(`idle.hours entry 9 is not text.`);
    expect(() => hoursConfig([], F)).toThrow(/idle.hours has no windows, so Orchid would never work/);
    expect(() => hoursConfig("weekdays 09:00-18:00", F)).toThrow(/idle.hours must be a list of windows/);
    expect(() => hoursConfig({ windows: ["daily 09:00-10:00"], landing: "yes" }, F)).toThrow("idle.hours.landing must be true or false.");
    expect(() => hoursConfig({ windows: ["daily 09:00-10:00"], land: true }, F)).toThrow("idle.hours.land is not a setting.");
  });

  it("loadConfig refuses a bad entry and a bad timeZone, naming them", () => {
    const repo = tempRepo();
    const write = (c: object) => writeFileSync(path.join(repo, F), JSON.stringify(c));
    write({ idle: { hours: ["weekdays 9:00-18:61"] } });
    expect(() => loadConfig(repo)).toThrow(/idle\.hours entry "weekdays 9:00-18:61"/);
    write({ timeZone: "Mars/Olympus" });
    expect(() => loadConfig(repo)).toThrow(`${F}: timeZone "Mars/Olympus" is not a time zone.`);
    write({ timeZone: "Europe/Berlin", idle: { hours: ["weekdays 09:00-18:00"] } });
    expect(loadConfig(repo)).toMatchObject({ timeZone: "Europe/Berlin", idle: { hours: { landing: false } } });
  });
});

describe("idle.hours: windows in time", () => {
  it("knows inside from outside, and the next edge", () => {
    const h = hours("weekdays 09:00-18:00");
    expect(hoursAt(h, mon(10), "UTC")).toEqual({ inside: true, next: mon(18) });
    expect(hoursAt(h, mon(18), "UTC")).toEqual({ inside: false, next: mon(9, 1) });
    // Friday evening: the next window is Monday.
    expect(hoursAt(h, mon(19, 4), "UTC")).toEqual({ inside: false, next: mon(9, 7) });
  });

  it("runs an overnight window into the next day, named by the day it starts", () => {
    const h = hours("fri 22:00-02:00");
    expect(hoursAt(h, mon(23, 4), "UTC")).toEqual({ inside: true, next: mon(2, 5) });
    expect(hoursAt(h, mon(1, 5), "UTC")).toEqual({ inside: true, next: mon(2, 5) });
    expect(hoursAt(h, mon(3, 5), "UTC").inside).toBe(false);
    // Thursday night is not Friday's window.
    expect(hoursAt(h, mon(23, 3), "UTC")).toEqual({ inside: false, next: mon(22, 4) });
  });

  it("merges overlapping and touching windows into one period", () => {
    const h = hours("mon 09:00-12:00", "mon 12:00-15:00", "mon 11:00-13:00");
    expect(hoursAt(h, mon(10), "UTC")).toEqual({ inside: true, next: mon(15) });
    // An end at its own start is a full day, and every day of them never ends.
    expect(hoursAt(hours("daily 00:00-00:00"), mon(10), "UTC")).toEqual({ inside: true, next: undefined });
  });

  it("reads times in timeZone, across daylight saving", () => {
    // New York in December is UTC-5: 09:00 there is 14:00 UTC.
    expect(hoursAt(hours("daily 09:00-17:00"), mon(13), "America/New_York")).toEqual({ inside: false, next: mon(14) });
    // Berlin springs forward on Sunday 2026-03-29: 09:00 is 08:00 UTC on Saturday, 07:00 UTC from Sunday.
    const berlin = hours("daily 09:00-17:00");
    expect(hoursAt(berlin, Date.UTC(2026, 2, 28, 20), "Europe/Berlin").next).toBe(Date.UTC(2026, 2, 29, 7));
    expect(hoursAt(berlin, Date.UTC(2026, 2, 28, 7, 30), "Europe/Berlin").next).toBe(Date.UTC(2026, 2, 28, 8));
    // A window across the change: Saturday 22:00 CET (21:00 UTC) to Sunday 04:00 CEST (02:00 UTC).
    expect(hoursAt(hours("sat 22:00-04:00"), Date.UTC(2026, 2, 29, 1, 30), "Europe/Berlin")).toEqual({ inside: true, next: Date.UTC(2026, 2, 29, 2) });
    // Falling back on Sunday 2026-10-25: 09:00 is 07:00 UTC before, 08:00 UTC after.
    expect(hoursAt(berlin, Date.UTC(2026, 9, 24, 20), "Europe/Berlin").next).toBe(Date.UTC(2026, 9, 25, 8));
  });

  it("shows a time later today as 18:00 and another day as Mon 09:00, in timeZone", () => {
    expect(whenText(mon(18), mon(10), "UTC")).toBe("18:00");
    expect(whenText(mon(9, 7), mon(19, 4), "UTC")).toBe("Mon 09:00");
    expect(whenText(mon(14), mon(10), "America/New_York")).toBe("09:00");
  });

  it("names the date, not a weekday, a week or more away", () => {
    expect(whenText(mon(18, -7, 18), mon(10), "UTC")).toBe("Nov 30 18:18");
    expect(whenText(mon(10, -7), mon(10), "UTC")).toBe("Nov 30 10:00");
    expect(whenText(mon(9, 5), mon(10), "UTC")).toBe("Sat 09:00");
  });
});

const ledger = () => new Ledger(":memory:");
const at = (ms: number) => new Date(ms);

describe("the working-hours trigger never leaves an Idle it did not enter (#415)", () => {
  it("enters outside working hours and leaves inside them, once each", () => {
    const l = ledger();
    expect(workingHours(l, WEEKDAYS, at(mon(19)))).toBe("entered");
    expect(idleState(l)?.by).toBe(HOURS);
    expect(workingHours(l, WEEKDAYS, at(mon(20)))).toBeUndefined();
    expect(workingHours(l, WEEKDAYS, at(mon(9, 1)))).toBe("left");
    expect(idleState(l)).toBeUndefined();
    expect(workingHours(l, WEEKDAYS, at(mon(10, 1)))).toBeUndefined();
    expect(l.listEvents({ kind: "idle.left" })[0]!.payload).toMatchObject({ by: HOURS, was: HOURS });
  });

  for (const [name, by] of [
    ["the owner's Idle", "owner"],
    ["the owner's Idle from Discord", "owner (Discord)"],
    ["idle.after", "idle.after (v1.0.0)"],
    ["roadmap done (Maintenance)", ROADMAP_DONE],
    ["a forgery's Idle", "Orchid, after your answer about the purpose was written outside Orchid's own process"],
  ] as const) {
    it(`leaves ${name} alone, inside and outside working hours`, () => {
      const l = ledger();
      enterIdle(l, by, at(mon(8)));
      expect(workingHours(l, WEEKDAYS, at(mon(10)))).toBeUndefined();
      expect(idleState(l)?.by).toBe(by);
      expect(workingHours(l, WEEKDAYS, at(mon(19)))).toBeUndefined();
      expect(idleState(l)?.by).toBe(by);
      expect(workingHours(l, WEEKDAYS, at(mon(9, 1)))).toBeUndefined();
      expect(idleState(l)?.by).toBe(by);
    });
  }

  it("the owner's Idle chosen during a scheduled Idle becomes theirs, and the start of hours leaves it", () => {
    const l = ledger();
    workingHours(l, WEEKDAYS, at(mon(19)));
    expect(enterIdle(l, "owner", at(mon(20)))).toBe(true);
    expect(idleState(l)?.by).toBe("owner");
    expect(l.listEvents({ kind: "idle.entered" }).at(-1)!.payload).toEqual({ by: "owner", replaced: HOURS });
    expect(workingHours(l, WEEKDAYS, at(mon(9, 1)))).toBeUndefined();
    expect(idleState(l)?.by).toBe("owner");
  });

  it("never replaces another Idle with its own, and leaveIdleOf clears only its own variant", () => {
    const l = ledger();
    enterIdle(l, "owner");
    expect(enterIdle(l, HOURS)).toBe(false);
    expect(leaveIdleOf(l, HOURS, HOURS)).toBe(false);
    expect(idleState(l)?.by).toBe("owner");
    expect(leaveIdleOf(l, "owner", "owner")).toBe(true);
  });

  it("touches only Idle: a pause stays as it is, inside and outside hours, and Orchid stays paused", () => {
    const l = ledger();
    setPaused(l, true);
    workingHours(l, WEEKDAYS, at(mon(19)));
    expect(isPaused(l)).toBe(true);
    workingHours(l, WEEKDAYS, at(mon(10, 1)));
    expect(isPaused(l)).toBe(true);
    expect(idleState(l)).toBeUndefined();
  });

  it("with no hours set (or removed) Orchid works all day, and its own Idle ends", () => {
    const l = ledger();
    expect(workingHours(l, {}, at(mon(3)))).toBeUndefined();
    expect(idleState(l)).toBeUndefined();
    workingHours(l, WEEKDAYS, at(mon(3)));
    expect(workingHours(l, { idle: {} }, at(mon(3)))).toBe("left");
  });

  it("the schedule's code never ends an Idle by any other way than its own variant", () => {
    const src = readFileSync(path.resolve("src/actors/idle.ts"), "utf8");
    const body = src.slice(src.indexOf("export function workingHours("), src.indexOf("\n}\n", src.indexOf("export function workingHours(")));
    expect(body).toContain("leaveIdleOf(ledger, HOURS, HOURS)");
    expect(body).not.toMatch(/\bleaveIdle\(|setSetting\(KEY/);
  });
});

describe("the owner's Resume outside working hours lasts until the next window starts", () => {
  it("holds through the off-period, then the schedule takes over again", () => {
    const l = ledger();
    workingHours(l, WEEKDAYS, at(mon(19)));
    expect(ownerLeaveIdle(l, "owner", WEEKDAYS, at(mon(20)))).toBe(true);
    expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBe(new Date(mon(9, 1)).toISOString());
    expect(workingHours(l, WEEKDAYS, at(mon(23)))).toBeUndefined();
    expect(workingHours(l, WEEKDAYS, at(mon(8, 1)))).toBeUndefined();
    expect(idleState(l)).toBeUndefined();
    // The window starts: the override is spent.
    workingHours(l, WEEKDAYS, at(mon(9, 1)));
    expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBeUndefined();
    // The window ends: Idle again.
    expect(workingHours(l, WEEKDAYS, at(mon(18, 1)))).toBe("entered");
  });

  it("goes for every owner Resume: Discord's, the dashboard's, and from the owner's own Idle", async () => {
    const l = ledger();
    enterIdle(l, "owner", at(mon(19)));
    const sup = { state: "running", resume: async () => {} };
    // ownerResume (Discord, the dashboard) passes the config through; outside hours it records the override.
    expect(await ownerResume(l, sup, "owner (Discord)", { ...WEEKDAYS }, at(mon(20)))).toBe("left-idle");
    expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBe(new Date(mon(9, 1)).toISOString());
  });

  // #516: the Resume path judges the time it is given, never the wall clock. Run with the system
  // clock inside working hours and outside them: the outcome must be the same both ways.
  for (const wall of [{ name: "inside", ms: mon(10, 3) }, { name: "outside", ms: mon(3, 5) }]) {
    it(`a Resume's outcome is the same with the wall clock ${wall.name} working hours`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(wall.ms);
      try {
        const out = ledger();
        enterIdle(out, "owner", at(mon(19)));
        expect(await ownerResume(out, { state: "running", resume: async () => {} }, "owner", WEEKDAYS, at(mon(20)))).toBe("left-idle");
        expect(out.getSetting(HOURS_OVERRIDE_KEY)).toBe(new Date(mon(9, 1)).toISOString());
        const inside = ledger();
        enterIdle(inside, "owner", at(mon(10)));
        expect(ownerLeaveIdle(inside, "owner", WEEKDAYS, at(mon(11)))).toBe(true);
        expect(inside.getSetting(HOURS_OVERRIDE_KEY)).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("inside working hours a Resume records nothing", () => {
    const l = ledger();
    enterIdle(l, "owner", at(mon(10)));
    ownerLeaveIdle(l, "owner", WEEKDAYS, at(mon(11)));
    expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBeUndefined();
  });

  it("an override already past, outside hours (the hours changed), is cleared and Idle enters", () => {
    const l = ledger();
    l.setSetting(HOURS_OVERRIDE_KEY, new Date(mon(18)).toISOString());
    expect(workingHours(l, WEEKDAYS, at(mon(19)))).toBe("entered");
    expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBeUndefined();
  });
});

describe("roadmap done replaces a scheduled Idle; working hours never clear Maintenance", () => {
  it("enterIdle(roadmap done) replaces the working-hours Idle, and the start of hours leaves it", () => {
    const l = ledger();
    workingHours(l, WEEKDAYS, at(mon(19)));
    expect(enterIdle(l, ROADMAP_DONE, at(mon(20)))).toBe(true);
    expect(workingHours(l, WEEKDAYS, at(mon(10, 1)))).toBeUndefined();
    expect(idleState(l)?.by).toBe(ROADMAP_DONE);
    expect(idleStatus(l, WEEKDAYS, mon(10, 1)).state).toBe("maintenance");
  });
});

describe("a failed change is reported, the routine ones are not", () => {
  it("throws when Idle is still on after leaving it, so the daemon can report it", () => {
    const l = ledger();
    workingHours(l, WEEKDAYS, at(mon(19)));
    const set = l.setSetting.bind(l);
    // The daemon's write is refused: the idle setting does not change.
    l.setSetting = (k: string, v: string | undefined) => (k === "idle" ? undefined : set(k, v));
    expect(() => workingHours(l, WEEKDAYS, at(mon(9, 1)))).toThrow("Idle was still on after Orchid left it");
  });

  it("the daemon says a failed resume once in #alerts, says nothing for routine changes, and tries again", async () => {
    const repo = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const lines: string[] = [];
    // The owner's working hours, set before Orchid starts: while it runs, `idle` is the watch's baseline.
    writeFileSync(path.join(repo, F), JSON.stringify({ timeZone: "UTC", idle: { hours: ["weekdays 09:00-18:00"] } }));
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner-1" }, pollMs: 0, watchMs: 0, log: (t) => lines.push(t) });
    try {
      const l = daemon.projects[0]!.project.ledger;
      await new Promise((r) => setTimeout(r, 20));
      const before = client.inChannel("alerts").map((m) => m.content);
      daemon.workingHours(at(mon(19)));
      daemon.workingHours(at(mon(9, 1)));
      daemon.workingHours(at(mon(19, 1)));
      await new Promise((r) => setTimeout(r, 20));
      // Routine: Idle came and went, and Discord heard nothing of it.
      expect(l.listEvents({ kind: "idle.entered" })).toHaveLength(2);
      expect(client.inChannel("alerts").map((m) => m.content)).toEqual(before);
      const set = l.setSetting.bind(l);
      l.setSetting = (k: string, v: string | undefined) => (k === "idle" ? undefined : set(k, v));
      daemon.workingHours(at(mon(9, 2)));
      daemon.workingHours(at(mon(9, 2, 1)));
      await new Promise((r) => setTimeout(r, 20));
      const alerts = client.inChannel("alerts").filter((m) => m.content.startsWith("Orchid stayed idle when working hours started: Idle was still on after Orchid left it."));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.content).toContain("To work now, send /orchid resume.");
      expect(alerts[0]!.content).not.toContain("orchid idle off");
      l.setSetting = set;
      daemon.workingHours(at(mon(9, 2, 2)));
      expect(idleState(l)).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });
});

describe("idle.hours.landing lets only the existing landing path run", () => {
  it("off: the working-hours Idle holds auto-land as the owner's Idle does; on: auto-land alone runs", () => {
    const l = ledger();
    const config = (landing: boolean): Pick<OrchidConfig, "actors" | "idle"> => ({ actors: {}, idle: { hours: hoursConfig({ windows: ["weekdays 09:00-18:00"], landing }, F) } });
    workingHours(l, WEEKDAYS, at(mon(19)));
    expect(actorRuns(l, config(false), "autoLand")).toBe(false);
    expect(actorRuns(l, config(true), "autoLand")).toBe(true);
    for (const other of ["releases", "healthSweep", "schedules"] as const) expect(actorRuns(l, config(true), other)).toBe(false);
    // The option belongs to the working-hours Idle: the owner's Idle still holds landing.
    enterIdle(l, "owner");
    expect(actorRuns(l, config(true), "autoLand")).toBe(false);
  });
});

describe("usage, pacing and account claims are unchanged", () => {
  it("inside working hours, a start over the hard limit is still refused, the same as without hours", () => {
    const l = ledger();
    const base: OrchidConfig = { ...DEFAULT_CONFIG, timeZone: "UTC" };
    const withHours: OrchidConfig = { ...base, idle: { hours: hours("daily 00:00-00:00") } };
    const now = Date.now();
    l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.97, window: "seven_day", resetsAt: now + 24 * H }));
    workingHours(l, withHours, new Date(now));
    expect(idleState(l)).toBeUndefined();
    expect(usageBudget(l, withHours, now)).toEqual(usageBudget(l, base, now));
    const gist = (c: ReturnType<typeof canOpen>) => ({ ok: c.ok, reason: c.reason, level: c.budget.level, cap: c.budget.cap });
    const refused = canOpen(l, withHours, "feature");
    expect(refused.ok).toBe(false);
    expect(gist(refused)).toEqual(gist(canOpen(l, base, "feature")));
  });
});

describe("forgery: a working-hours write from outside the daemon", () => {
  it("is caught and put back like any owner setting: the Idle and the Resume override", () => {
    const repo = tempRepo();
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      // A program an agent runs writes the database file directly, claiming the schedule's Idle and a Resume.
      const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("idle", JSON.stringify({ since: "2026-12-07T19:00:00.000Z", by: HOURS }));
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(HOURS_OVERRIDE_KEY, "2099-01-01T00:00:00.000Z");
      db.close();
      expect(watch.check().map((f) => f.what).sort()).toEqual(["setting idle", `setting ${HOURS_OVERRIDE_KEY}`]);
      expect(l.getSetting("idle")).toBeUndefined();
      expect(l.getSetting(HOURS_OVERRIDE_KEY)).toBeUndefined();
    } finally {
      watch.stop();
      l.close();
    }
  });
});

describe("after a Stop: the next start judges once, and still never ends another Idle", () => {
  it("a fresh daemon enters the schedule's Idle outside hours, and leaves the owner's Idle as it is", async () => {
    // Working hours that are never now: one hour, three days from today (UTC).
    const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][(new Date().getUTCDay() + 3) % 7]!;
    const raw = JSON.stringify({ timeZone: "UTC", idle: { hours: [`${day} 09:00-10:00`] } });
    for (const before of [undefined, "owner"] as const) {
      const repo = tempRepo();
      writeFileSync(path.join(repo, F), raw);
      if (before) {
        const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
        enterIdle(l, before);
        l.close();
      }
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} });
      try {
        expect(idleState(daemon.projects[0]!.project.ledger)?.by).toBe(before ?? HOURS);
      } finally {
        await daemon.stop();
      }
    }
  });
});
