import { writeFileSync } from "node:fs";
import { DEFAULT_OWNER_FILES } from "../../src/authority/owner-files.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ownerSpendFreely, ownerSpendPaced, spendFreelyText } from "../../src/actors/owner-state.js";
import { OWNER, protectedChange } from "../../src/authority/index.js";
import { OwnerWatch } from "../../src/authority/watch.js";
import Database from "../../src/db/sqlite.js";
import { runDoctor } from "../../src/setup/doctor.js";
import { realShell } from "../../src/update/update.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { projectView } from "../../src/dashboard-view.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { usagePacingCheck } from "../../src/setup/doctor.js";
import { DEFAULT_USAGE, readingBudget, usageBudget, type Budget, type UsageConfig } from "../../src/streams/usage.js";
import { holdReason, modeBadge, slotsReason, usageLines } from "../../src/streams/usage-hold.js";
import { spendFreely } from "../../src/streams/usage-free.js";
import { git, tempRepo, testLedger, testProject, testEnv } from "../helpers.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 11, 8, 12);
const week = (used: number, left: number, status = "allowed") => ({ status, utilization: used, window: "seven_day", resetsAt: now + left });
const usage = (over: Partial<UsageConfig> = {}): UsageConfig => ({ ...DEFAULT_USAGE, ...over, pace: { ...DEFAULT_USAGE.pace } });
const config = (over: Partial<UsageConfig> = {}, maxStreams = 4): OrchidConfig => ({ ...DEFAULT_CONFIG, maxStreams, usage: usage(over) });
const OWNER_ID = "owner-1";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repoWith(cfg: Record<string, unknown>) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(cfg));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  return repo;
}

describe('usage.mode "off" (#232)', () => {
  it("throttles nothing but the hard limit", () => {
    const off = usage({ mode: "off" });
    // Far ahead of pace (the #107 pilot: 87% with 4.2 days left) runs everything.
    expect(readingBudget(week(0.87, 4.2 * DAY), off, 4, now)).toBeUndefined();
    // Claude Code's own warning, with or without a figure, does not slow it either.
    expect(readingBudget({ status: "allowed_warning", window: "seven_day" }, off, 4, now)).toBeUndefined();
    expect(readingBudget(week(0.85, 4 * DAY, "allowed_warning"), off, 4, now)).toBeUndefined();
    // The hard limit and a refusal still stop new streams.
    expect(readingBudget(week(0.9, 4 * DAY), off, 4, now)).toMatchObject({ level: "hard", cap: 0, hold: { kind: "hard" } });
    expect(readingBudget(week(0.5, 4 * DAY, "rejected"), off, 4, now)).toMatchObject({ level: "hard", hold: { kind: "refused" } });
    // Near a reset with much unused, off does not boost: boosting is pacing.
    expect(readingBudget(week(0.2, 12 * HOUR), { ...off, pace: { ...off.pace, boostStreams: 2 } }, 4, now)).toBeUndefined();
  });

  it("keeps pace and fixed as they were", () => {
    expect(readingBudget(week(0.87, 4.2 * DAY), usage(), 4, now)).toMatchObject({ level: "soft", cap: 1, fixOnly: true, hold: { kind: "pace" } });
    expect(readingBudget(week(0.8, 6 * HOUR), usage({ mode: "fixed" }), 4, now)).toMatchObject({ level: "soft", cap: 2, hold: { kind: "soft" } });
    expect(readingBudget(week(0.7, 4 * DAY), usage({ mode: "fixed" }), 4, now)).toBeUndefined();
  });

  it("is validated in the config with plain errors", () => {
    const load = (u: Record<string, unknown>) => loadConfig(repoWith({ usage: u }));
    expect(load({ mode: "off" }).usage.mode).toBe("off");
    expect(() => load({ mode: "never" })).toThrow('usage.mode must be "pace", "fixed" or "off" (it is "never")');
    expect(() => load({ mode: "off", softLimit: 0.8 })).toThrow('usage.softLimit does nothing when usage.mode is "off"');
  });
});

describe("the hard limit's bounds (#232)", () => {
  it("allows up to 0.98 and refuses anything above with the reason", () => {
    const load = (hardLimit: unknown) => loadConfig(repoWith({ usage: { hardLimit } }));
    expect(load(0.98).usage.hardLimit).toBe(0.98);
    expect(load(0.95).usage.hardLimit).toBe(0.95);
    for (const bad of [0.99, 1, 0, -0.1, "0.9"]) expect(() => load(bad)).toThrow("usage.hardLimit must be a number above 0 and at most 0.98");
    expect(() => load(1)).toThrow("At 1, sessions run into your account's usage limit and wait for the reset");
  });

  it("doctor shows the mode and says what happens at 100%", () => {
    const check = usagePacingCheck(config({ mode: "off", hardLimit: 0.98 }));
    expect(check).toMatchObject({ name: "Usage pacing", level: "ok" });
    expect(check.detail).toBe(
      'usage.mode "off": no pacing; only usage.hardLimit 0.98 stops new streams at 98% of any limit. At 100% of a limit, your account\'s usage limit stops every session, the orchestrator\'s too, until that limit resets',
    );
    expect(usagePacingCheck(config()).detail).toMatch(/^usage.mode "pace": streams slow when usage runs ahead of an even pace; usage.hardLimit 0.9/);
  });
});

describe("spend freely until the reset (#232)", () => {
  const withWeek = (used = 0.87, left = 4.2 * DAY) => {
    const ledger = new Ledger(":memory:");
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ ...week(used, left), at: new Date(now - 60_000).toISOString(), from: "app" }));
    return ledger;
  };

  it("turns pacing off until the next weekly reset, then ends by itself", () => {
    const ledger = withWeek();
    expect(usageBudget(ledger, config(), now, undefined)).toMatchObject({ level: "soft", cap: 1, fixOnly: true });
    const on = ownerSpendFreely(ledger, OWNER, now, undefined);
    expect(on).toMatchObject({ kind: "on", state: { until: now + 4.2 * DAY, by: "owner" } });
    // Stored with its end time.
    expect(JSON.parse(ledger.getSetting("usage.free")!)).toMatchObject({ until: now + 4.2 * DAY });
    expect(usageBudget(ledger, config(), now, undefined)).toMatchObject({ level: "ok", cap: 4, mode: "off", freeUntil: now + 4.2 * DAY });
    expect(ownerSpendFreely(ledger, OWNER, now + HOUR, undefined).kind).toBe("already");
    // The hard limit still holds while spending freely.
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ ...week(0.93, 4 * DAY), at: new Date(now - 60_000).toISOString() }));
    const hard = usageBudget(ledger, config(), now, undefined);
    expect(hard).toMatchObject({ level: "hard", cap: 0 });
    expect(holdReason(hard, config().usage)).toContain("(spending freely lifts pacing, not the hard limit)");
    // At the reset it is over: pacing applies again with nobody undoing it.
    const after = now + 4.2 * DAY;
    expect(spendFreely(ledger, after)).toBeUndefined();
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.8, window: "seven_day", resetsAt: after + 4 * DAY, at: new Date(after).toISOString() }));
    expect(usageBudget(ledger, config(), after, undefined)).toMatchObject({ level: "soft", fixOnly: true });
    expect(usageBudget(ledger, config(), after, undefined).freeUntil).toBeUndefined();
  });

  it("ends sooner when the owner goes back to paced", () => {
    const ledger = withWeek();
    ownerSpendFreely(ledger, OWNER, now, undefined);
    expect(ownerSpendPaced(ledger, OWNER, now + HOUR)).toBe(true);
    expect(spendFreely(ledger, now + HOUR)).toBeUndefined();
    expect(ownerSpendPaced(ledger, OWNER, now + HOUR)).toBe(false);
  });

  it("needs a known reset to end at", () => {
    const ledger = new Ledger(":memory:");
    const o = ownerSpendFreely(ledger, OWNER, now, undefined);
    expect(o).toEqual({ kind: "no-reset" });
    expect(spendFreelyText(o)).toMatch(/^Not turned on: Orchid doesn't know when your weekly limit resets yet/);
    expect(spendFreely(ledger, now)).toBeUndefined();
  });

  it("refuses agents in either role", () => {
    const ledger = withWeek();
    for (const who of [{ kind: "orchestrator", id: "orchestrator" }, { kind: "worker", id: "w1" }] as const) {
      expect(() => ownerSpendFreely(ledger, who, now, undefined)).toThrow("Only the owner turns spending freely on or off");
      expect(() => ownerSpendPaced(ledger, who, now)).toThrow("Only the owner turns spending freely on or off");
    }
    expect(spendFreely(ledger, now)).toBeUndefined();
  });

  it("from the CLI: the owner turns it on and off, agents are refused, status shows it while on", async () => {
    const repo = repoWith({});
    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const resetsAt = Date.now() + 3 * DAY;
    l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.87, window: "seven_day", resetsAt, at: new Date().toISOString() }));
    l.close();
    for (const env of [{ ORCHID_ROLE: "orchestrator" }, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "w" }]) {
      const refused = await orchid(repo, ["usage", "free-until-reset"], env);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("Only the owner turns spending freely on or off");
    }
    const held = await orchid(repo, ["status", "--no-reconcile"]);
    expect(held.out).toContain('Held by usage.mode "pace": 87% of the weekly limit is used');
    const on = await orchid(repo, ["usage", "free-until-reset"]);
    expect(on.out).toMatch(/^Spending freely until \d{4}-\d\d-\d\d \d\d:\d\d UTC, the next weekly reset/);
    const status = await orchid(repo, ["status", "--no-reconcile"]);
    expect(status.out).toMatch(/Spending freely until .* UTC \(the next weekly reset\): pacing is off and only usage.hardLimit stops new streams/);
    expect(status.out).not.toContain("Held by");
    expect((await orchid(repo, ["usage"])).out).toMatch(/^Usage: spending freely until .* UTC, then usage.mode "pace"/);
    expect((await orchid(repo, ["usage", "paced"])).out).toBe("Paced again: usage pacing applies as orchid.config.json sets it.");
    expect((await orchid(repo, ["status", "--no-reconcile"])).out).not.toContain("Spending freely");
  });

  it("from Discord: /orchid usage set:free and set:paced, the owner only", async () => {
    const t = testProject(tempRepo());
    t.ledger.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.87, window: "seven_day", resetsAt: Date.now() + 3 * DAY, at: new Date().toISOString() }));
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER_ID, project: t, pollMs: 0 });
    await bot.start();
    expect(bot.boardText()).toContain('Held by usage.mode "pace"');
    expect(await client.command("usage", "someone-else", { set: "free" })).toEqual(["Orchid only takes commands from its owner."]);
    expect(spendFreely(t.ledger)).toBeUndefined();
    const [on] = await client.command("usage", OWNER_ID, { set: "free" });
    expect(on).toMatch(/^Spending freely until .* UTC, the next weekly reset/);
    expect(JSON.parse(t.ledger.getSetting("usage.free")!).by).toBe("owner (Discord)");
    // A lasting line on the board while it is on, not a one-off notice.
    expect(bot.boardText()).toMatch(/Spending freely until .* UTC \(the next weekly reset\)/);
    expect(bot.boardText()).not.toContain("Held by");
    expect(await client.command("usage", OWNER_ID, { set: "paced" })).toEqual(["Paced again: usage pacing applies as orchid.config.json sets it."]);
    expect(bot.boardText()).not.toContain("Spending freely");
    expect(await client.command("usage", OWNER_ID, { set: "later" })).toEqual(['"later" is not a choice: use set:free or set:paced.']);
    await bot.stop();
  });
});

describe("naming what holds work back (#232, #241)", () => {
  const b = (over: Partial<Budget>): Budget => ({ cap: 0, level: "hard", ...over });
  const u = usage();

  it("names the setting, the reading and what to change, for each case", () => {
    const pace = readingBudget(week(0.87, 4.2 * DAY), u, 4, now)!;
    expect(holdReason(pace, u)).toBe(
      'Held by usage.mode "pace": 87% of the weekly limit is used with 4.2 days left before it resets, ahead of an even pace, so 1 stream, fix lane only. To use more before the reset, run `orchid usage free-until-reset` or set usage.mode to "off".',
    );
    expect(holdReason(pace, u, { lane: "feature" })).toContain("so 1 stream, fix lane only (the feature lane waits).");

    const soft = readingBudget(week(0.8, 2 * DAY), usage({ softLimit: 0.75 }), 4, now)!;
    expect(holdReason(soft, usage({ softLimit: 0.75 }))).toBe(
      'Held by usage.softLimit 0.75: 80% of the weekly limit is used with 2.0 days left before it resets, so 2 streams, fix lane only. Raise usage.softLimit, or set usage.mode to "off", or run `orchid usage free-until-reset`.',
    );
    const fixed = readingBudget(week(0.8, 2 * DAY), usage({ mode: "fixed" }), 4, now)!;
    expect(holdReason(fixed, usage({ mode: "fixed" }))).toMatch(/^Held by usage.mode "fixed" \(it slows streams at 75% when usage.softLimit is not set\): 80% of the weekly limit is used.*Raise usage.softLimit, or set usage.mode to "off"\.$/);

    const warning = readingBudget({ status: "allowed_warning", window: "five_hour" }, u, 4, now)!;
    expect(holdReason(warning, u)).toBe('Held by usage.mode "pace": Claude Code warns the 5-hour limit is close and gave no figure, so 2 streams, fix lane only. To ignore the warning, run `orchid usage free-until-reset` or set usage.mode to "off".');

    const hard = readingBudget(week(0.91, DAY), u, 4, now)!;
    expect(holdReason(hard, u)).toBe("Held by usage.hardLimit 0.9: 91% of the weekly limit is used with 1.0 days left before it resets, so no new streams. To use more before the reset, raise usage.hardLimit (at most 0.98).");
    const top = usage({ hardLimit: 0.98 });
    expect(holdReason(readingBudget(week(0.98, DAY), top, 4, now)!, top)).toContain("usage.hardLimit is at its highest (0.98), so new streams wait for the reset.");

    expect(holdReason(b({ hold: { kind: "refused", window: "seven_day", resetsAt: Date.UTC(2026, 11, 10, 14) } }), u)).toBe(
      "Held by Claude Code: it refused a session for the weekly limit, which resets 2026-12-10 14:00 UTC, so no new streams. No Orchid setting changes this.",
    );
    expect(holdReason(b({ hold: { kind: "refused" }, reason: "Claude Code refused a session and gave no reset time: no new streams for 12 minutes" }), u)).toBe(
      "Held by Claude Code: Claude Code refused a session and gave no reset time: no new streams for 12 minutes. No Orchid setting changes this.",
    );
    expect(holdReason(b({ level: "limited", hold: { kind: "limited", resetsAt: Date.UTC(2026, 11, 10, 14) } }), u)).toBe(
      "Held by your account's usage limit: it was reached, and Orchid resumes 2026-12-10 14:00 UTC, so no new streams. No Orchid setting changes this.",
    );
    expect(holdReason(b({ level: "limited", hold: { kind: "limited", apiBudget: true } }), u)).toMatch(/^Held by apiBudget.monthlyUsd/);
    // Nothing holds: nothing to say.
    expect(holdReason({ cap: 4, level: "ok" }, u)).toBeUndefined();
  });

  it("names the reading's age and source when they are known", () => {
    const ledger = new Ledger(":memory:");
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ ...week(0.87, 4.2 * DAY), at: new Date(now - 3 * 60_000).toISOString(), from: "app" }));
    expect(holdReason(usageBudget(ledger, config(), now, undefined), u)).toContain("4.2 days left before it resets (reading 3 minutes old, from app), ahead of an even pace");
  });

  it("names maxStreams when every slot is simply taken", () => {
    expect(slotsReason(4, { cap: 4, level: "ok" }, 4, u, "feature")).toBe("4 of 4 stream slots in use (maxStreams is 4): new work waits for a stream to finish, or raise maxStreams");
    const pace = readingBudget(week(0.87, 4.2 * DAY), u, 4, now)!;
    expect(slotsReason(1, pace, 4, u, "fix")).toMatch(/^1 of 1 stream slots in use\. Held by usage.mode "pace"/);
  });

  it("shows the mode as a badge that is always there", () => {
    expect(modeBadge({ cap: 4, level: "ok" }, u)).toMatchObject({ text: "Automatic pacing", free: false });
    expect(modeBadge({ cap: 4, level: "ok" }, usage({ mode: "off" }))).toMatchObject({ text: "Pacing off", title: expect.stringContaining("90%") });
    expect(modeBadge({ cap: 4, level: "ok" }, usage({ mode: "fixed" })).text).toBe("Fixed pacing");
    expect(modeBadge({ cap: 4, level: "ok", freeUntil: Date.UTC(2026, 11, 10, 14) }, u)).toMatchObject({ text: "Spending freely", free: true });
    expect(usageLines({ cap: 4, level: "ok", freeUntil: Date.UTC(2026, 11, 10, 14) }, u)[0]).toMatch(/^Spending freely until 2026-12-10 14:00 UTC/);
  });

  it("explains every dashboard mode and slowdown without requiring the configuration file (#571)", () => {
    for (const mode of ["pace", "fixed", "off"] as const) {
      for (const freeUntil of [undefined, now + HOUR]) {
        const m = modeBadge({ cap: 4, level: "ok", freeUntil }, usage({ mode, hardLimit: 0.95, softLimit: 0.7 }));
        expect(m.title).toContain("95%");
        expect(m.title).not.toContain("usage.");
      }
    }
    for (const kind of ["pace", "soft", "warning", "hard", "limited", "refused"] as const) {
      const reason = holdReason(b({ hold: { kind, used: 0.96, window: "seven_day", apiBudget: true } }), u, { plain: true });
      expect(reason, kind).toBeTruthy();
      expect(reason, kind).not.toMatch(/(usage|apiBudget)\.[a-z]+/i);
    }
  });

  it("the dashboard uses the shared reason and shows the mode badge", () => {
    const ledger = new Ledger(":memory:");
    const t = Date.now();
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.87, window: "seven_day", resetsAt: t + 4.2 * DAY, at: new Date(t).toISOString() }));
    const view = projectView({ name: "app", ledger, config: config(), login: "subscription", env: {} }, t);
    const slots = view.health.find((x) => x.text.startsWith("Open streams"))!;
    expect(slots.title).toMatch(/^Your usual limit is 4\. Usage is ahead of pace\. 87% of the weekly limit is used/);
    expect(view.health.at(-1)).toMatchObject({ text: "Automatic pacing", tone: "plain" });
    ownerSpendFreely(ledger, OWNER, t, undefined);
    expect(projectView({ name: "app", ledger, config: config(), login: "subscription", env: {} }, t).health.at(-1)).toMatchObject({ text: "Spending freely", tone: "warn" });
  });

  it("orchid next, which the orchestrator reads, says what holds a lane", async () => {
    const repo = repoWith({ maxStreams: 4, lanes: { fix: { min: 0 }, feature: { min: 0 } } });
    await orchid(repo, ["task", "add", "F1", "Feature"]);
    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.87, window: "seven_day", resetsAt: Date.now() + 4.2 * DAY, at: new Date().toISOString() }));
    l.close();
    await orchid(repo, ["task", "ready", "F1", "--force"]);
    const next = (await orchid(repo, ["next"])).out;
    expect(next).toContain('feature: Held by usage.mode "pace": 87% of the weekly limit is used');
    expect(next).toContain("fix lane only (the feature lane waits). To use more before the reset, run `orchid usage free-until-reset`");
  });
});

describe("only the owner changes what Orchid may spend (#232 review)", () => {
  it("refuses an agent's change to usage, maxStreams, lanes, allowApiBilling or apiBudget in orchid.config.json", () => {
    const before = JSON.stringify({ maxStreams: 4, usage: { mode: "pace", hardLimit: 0.9 } });
    for (const after of [
      { maxStreams: 4, usage: { mode: "off", hardLimit: 0.9 } },
      { maxStreams: 4, usage: { mode: "pace", hardLimit: 0.98 } },
      { maxStreams: 8, usage: { mode: "pace", hardLimit: 0.9 } },
      { maxStreams: 4, usage: { mode: "pace", hardLimit: 0.9 }, lanes: { feature: { min: 4 } } },
      { maxStreams: 4, usage: { mode: "pace", hardLimit: 0.9 }, allowApiBilling: true },
      { maxStreams: 4, usage: { mode: "pace", hardLimit: 0.9 }, apiBudget: { monthlyUsd: 500 } },
    ]) {
      expect(protectedChange("orchid.config.json", before, JSON.stringify(after), DEFAULT_OWNER_FILES)).toMatch(/maxStreams, lanes, usage, allowApiBilling or apiBudget/);
    }
    // Other keys stay the agent's to change.
    expect(protectedChange("orchid.config.json", before, JSON.stringify({ maxStreams: 4, usage: { mode: "pace", hardLimit: 0.9 }, stallMinutes: 30 }), DEFAULT_OWNER_FILES)).toBeUndefined();
  });

  it("the daemon's watch puts back spending freely and the pause when something else wrote them", () => {
    const repo = tempRepo();
    const file = path.join(repo, ".orchid", "orchid.db");
    const l = testLedger(file);
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      // An agent's own process writes the ledger directly, past the CLI's check.
      const db = new Database(file, { busyTimeoutMs: 5000 });
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("usage.free", JSON.stringify({ until: Date.now() + DAY, since: "", by: "owner" }));
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("paused", "1");
      db.close();
      const found = watch.check().map((f) => f.what);
      expect(found).toEqual(expect.arrayContaining(["setting usage.free", "setting paused"]));
      expect(l.getSetting("usage.free")).toBeUndefined();
      expect(l.getSetting("paused")).toBeUndefined();
      expect(watch.check()).toEqual([]);
      // The owner's own action in the daemon's process is not a forgery.
      l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.5, window: "seven_day", resetsAt: Date.now() + DAY, at: new Date().toISOString() }));
      expect(ownerSpendFreely(l, OWNER, Date.now(), undefined).kind).toBe("on");
      expect(watch.check()).toEqual([]);
      expect(spendFreely(l)).toBeDefined();
    } finally {
      watch.stop();
    }
  });

  it("names the forged owner action's effects that cannot be put back", async () => {
    const { OWNER_ONLY } = await import("../../src/authority/index.js");
    expect(OWNER_ONLY["usage.free"]).toBe("Only the owner turns spending freely on or off. If your work needs it, ask with `orchid question ask`.");
  });

  it("never lets spending freely last past a week, whatever a reading says", () => {
    const ledger = new Ledger(":memory:");
    ledger.setSetting("usage.window.seven_day", JSON.stringify({ ...week(0.5, 30 * DAY), at: new Date(now).toISOString() }));
    const o = ownerSpendFreely(ledger, OWNER, now, undefined);
    expect(o).toMatchObject({ kind: "on", state: { until: now + 7 * DAY } });
  });
});

describe("review follow-ups (#232)", () => {
  it("an old hard limit fails with the fix named, in the error and doctor's fix line", () => {
    for (const bad of [1, "0.9"]) {
      const repo = repoWith({ usage: { hardLimit: bad } });
      expect(() => loadConfig(repo)).toThrow("Set usage.hardLimit in orchid.config.json to 0.98 or lower, as a number without quotes (such as 0.9).");
      const check = runDoctor({ root: repo, env: testEnv(), shell: realShell }).find((c) => c.name === "Config")!;
      expect(check.detail).toMatch(/^orchid.config.json: usage.hardLimit must be a number above 0 and at most 0.98/);
      expect(check.fix).toBe("Set usage.hardLimit in orchid.config.json to 0.98 or lower, as a number without quotes (such as 0.9) (`orchid doctor` again to check).");
    }
  });

  it("names the API budget's key, the scope and when it resumes", () => {
    const u = usage();
    const limited = (hold: Budget["hold"]): Budget => ({ cap: 0, level: "limited", hold });
    const next = Date.UTC(2027, 0, 1);
    expect(holdReason(limited({ kind: "limited", apiBudget: true, scope: "project", resetsAt: next }), u)).toBe(
      "Held by apiBudget.monthlyUsd: this month's API spend reached it, so no new streams. Orchid resumes 2027-01-01 00:00 UTC, at the start of next month, or raise apiBudget.monthlyUsd and run `orchid resume`.",
    );
    expect(holdReason(limited({ kind: "limited", apiBudget: true, scope: "account", resetsAt: next }), u, { cmd: "orc" })).toMatch(
      /^Held by apiBudget.accountMonthlyUsd: this month's API spend across all projects reached it.*raise apiBudget.accountMonthlyUsd and run `orc resume`\.$/,
    );
    expect(holdReason(limited({ kind: "limited", apiBudget: true, cause: "the pending spend file x cannot be read" }), u)).toBe(
      "Held by the API budget: Orchid can't count this month's API spend (the pending spend file x cannot be read), so it starts nothing rather than spend without a count. Fix that, then `orchid resume`.",
    );
    // From the supervisor's stored stop, as it saves it.
    const ledger = new Ledger(":memory:");
    ledger.setSetting("usage.limit", JSON.stringify({ resumeAt: next, kind: "budget", scope: "account", spent: 30, budget: 25, attempts: 0, pausedTasks: [], pausedAgents: [] }));
    expect(holdReason(usageBudget(ledger, config(), now, undefined), u)).toMatch(/^Held by apiBudget.accountMonthlyUsd/);
  });

  it("uses the project's hookCommand in every command it names", () => {
    const u = usage();
    const pace = readingBudget(week(0.87, 4.2 * DAY), u, 4, now)!;
    expect(holdReason(pace, u, { cmd: "npx orchid" })).toContain("run `npx orchid usage free-until-reset`");
    const freeB: Budget = { cap: 4, level: "ok", freeUntil: Date.UTC(2026, 11, 10, 14) };
    expect(usageLines(freeB, u, "npx orchid")[0]).toContain("`npx orchid usage paced` ends it sooner");
    expect(modeBadge(freeB, u, "npx orchid").title).toContain("`npx orchid usage paced`");
  });

  it("the board keeps the plain reason where there is no hold to name", () => {
    const b: Budget = { cap: 1, level: "soft", reason: "something older slowed streams" };
    expect(usageLines(b, usage())).toEqual(["Usage: something older slowed streams."]);
  });

  it("draws the mode badge at a fixed width", async () => {
    const { renderRegions } = await import("../../src/dashboard-page.js");
    const ledger = new Ledger(":memory:");
    const view = projectView({ name: "app", ledger, config: config(), login: "subscription", env: {} }, Date.now());
    const html = JSON.stringify(renderRegions({ projects: [view], queue: null, waitingCount: 0, title: "app", builtAt: Date.now() }));
    expect(html).toContain('class=\\"b plain mode\\"');
  });
});
