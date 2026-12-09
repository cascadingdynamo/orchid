import path from "node:path";
import { OWNER } from "../../src/authority/index.js";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FakeSessionRunner, type FakeScript } from "../../src/supervisor/fake.js";
import { toUsageLimit } from "../../src/supervisor/sdk.js";
import type { UsageLimitInfo } from "../../src/supervisor/session.js";
import { RESUME_NOW } from "../../src/supervisor/supervisor.js";
import { setPaused } from "../../src/actors/index.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { accountFromEnv } from "../../src/streams/account.js";
import { onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const T0 = Date.parse("2026-12-04T19:00:00Z");
const HOUR = 3_600_000;

function setup(script: FakeScript = () => {}, repo = tempRepo(), terminal = false) {
  const project = testProject(repo);
  const runner = new FakeSessionRunner(script);
  const clock = { now: T0 };
  const supervisor = testSupervisor({
    project,
    config: DEFAULT_CONFIG,
    runner,
    checkpointTimeoutMs: 500,
    restartDelayMs: 5,
    limitCheckMs: 5,
    idleCheckMs: 5,
    now: () => clock.now,
    terminal,
  });
  const alerts: string[] = [];
  supervisor.on({ alert: (t) => !t.startsWith("Context window:") && alerts.push(t) });
  return { repo, project, runner, supervisor, alerts, clock, ledger: project.ledger };
}

/** An orchestrator that hits the limit on its first turn, mid-way through task T1. */
function hitsLimit(limit: UsageLimitInfo): FakeScript {
  let first = true;
  return (_message, session) => {
    if (!first) return;
    first = false;
    session.emit({ type: "text", text: "Working on T1." });
    session.emit({ type: "rate_limit", limit });
    session.endTurn(false, "usage limit reached");
  };
}

describe("usage limit", () => {
  it("pauses running work, ends the session, and resumes with the paused tasks first after the reset", async () => {
    const resetsAt = T0 + 2 * HOUR;
    const t = setup(hitsLimit({ status: "rejected", resetsAt, window: "five_hour" }));
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    t.ledger.addTask({ id: "T2", title: "Docs" });
    await t.supervisor.start();
    const first = t.runner.current!;
    const agent = t.ledger.registerAgent({ role: "worker", task_id: "T1", status: "running" });

    await waitFor(() => t.supervisor.state === "limited", "limited");
    expect(first.closed).toBe(true);
    expect(t.ledger.getSession(first.options.sessionId)!.end_reason).toBe("limit");
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(t.ledger.getTask("T2")!.status).toBe("ready");
    expect(t.ledger.getAgent(agent.id)!.status).toBe("paused");
    const cp = t.ledger.latestCheckpoint()!;
    expect(cp.source).toBe("auto");
    expect(cp.note).toContain("Usage limit reached (5-hour)");
    expect(cp.next_steps.join()).toContain("T1");
    expect(t.alerts.filter((a) => a.startsWith("Usage limit reached"))).toHaveLength(1);
    expect(t.alerts.at(-1)).toContain(`<t:${Math.round((resetsAt + 120_000) / 1000)}:f>`);
    expect(t.supervisor.status().limit).toMatchObject({ window: "five_hour", pausedTasks: ["T1"] });
    expect(t.ledger.listEvents({ kind: "usage.limited" })).toHaveLength(1);

    // Before the reset (plus the two-minute margin) nothing happens.
    t.clock.now = resetsAt + 60_000;
    await new Promise((r) => setTimeout(r, 30));
    expect(t.runner.sessions).toHaveLength(1);

    t.clock.now = resetsAt + 121_000;
    await waitFor(() => t.supervisor.state === "running" && t.runner.sessions.length === 2, "resumed");
    const second = t.runner.current!;
    expect(second.options.firstMessage).toContain("come first: T1");
    expect(t.ledger.getSession(second.options.sessionId)!.source).toBe("limit");
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
    expect(t.ledger.getAgent(agent.id)!.status).toBe("abandoned");
    expect(t.ledger.getSetting("usage.limit")).toBeUndefined();
    expect(t.alerts.at(-1)).toContain("Resumed after the usage limit: 1 paused task(s) first.");
    await t.supervisor.stop();
  });

  it("backs off 15 minutes when Claude Code gives no reset time", async () => {
    const t = setup(hitsLimit({ status: "rejected" }));
    await t.supervisor.start();
    await waitFor(() => t.supervisor.state === "limited", "limited");
    expect(t.supervisor.status().limit!.resumeAt).toBe(new Date(T0 + 15 * 60_000).toISOString());
    expect(t.alerts.at(-1)).toContain("gave no reset time");
    await t.supervisor.stop();
  });

  it("treats a turn the SDK marks rate-limited as a limit even without a rate_limit event", async () => {
    let first = true;
    const t = setup((_m, s) => {
      if (!first) return;
      first = false;
      s.emit({ type: "turn_end", ok: false, error: "usage limit reached", rateLimited: true });
      (s as unknown as { turnEnded: boolean }).turnEnded = true;
    });
    await t.supervisor.start();
    await waitFor(() => t.supervisor.state === "limited", "limited");
    expect(t.alerts.some((a) => a.startsWith("Orchestrator turn failed"))).toBe(false);
    await t.supervisor.stop();
  });

  it("asks before a weekly limit and resumes at once when told to", async () => {
    const t = setup(hitsLimit({ status: "rejected", resetsAt: T0 + 72 * HOUR, window: "seven_day" }));
    await t.supervisor.start();
    await waitFor(() => t.supervisor.state === "limited", "limited");
    const q = t.ledger.listQuestions("open")[0]!;
    expect(q.text).toContain("weekly usage limit");
    expect(q.options).toEqual(["Wait for the reset", RESUME_NOW]);
    expect(q.options.join(" ")).not.toMatch(/API key/i);

    t.ledger.answerQuestion(q.id, RESUME_NOW, OWNER);
    await waitFor(() => t.runner.sessions.length === 2, "resumed now");
    expect(t.alerts.at(-1)).toContain("asked to resume now");
    await t.supervisor.stop();
  });

  it("keeps waiting across an Orchid restart, and /resume tries at once", async () => {
    const a = setup(hitsLimit({ status: "rejected", resetsAt: T0 + HOUR, window: "five_hour" }));
    await a.supervisor.start();
    await waitFor(() => a.supervisor.state === "limited", "limited");
    await a.supervisor.stop();

    const b = setup(() => {}, a.repo);
    await b.supervisor.start();
    expect(b.supervisor.state).toBe("limited");
    expect(b.runner.sessions).toHaveLength(0);
    expect(b.alerts[0]).toContain("waiting for the usage limit to reset");

    await b.supervisor.resume();
    expect(b.supervisor.state).toBe("running");
    expect(b.runner.sessions).toHaveLength(1);
    expect(b.ledger.listEvents({ kind: "usage.resumed" })[0]!.payload).toMatchObject({ why: "manual" });
    await b.supervisor.stop();
  });

  it("claims resumed after a limit only when the orchestrator runs; a halt says why, once (#111)", async () => {
    const resetsAt = T0 + HOUR;
    const a = setup(hitsLimit({ status: "rejected", resetsAt, window: "five_hour" }));
    await a.supervisor.start();
    await waitFor(() => a.supervisor.state === "limited", "limited");
    a.runner.support = { supported: false, missing: [], reason: "the sandbox needs bwrap, which is not installed" };
    // The owner's resume: the halt is the answer, not an alert.
    const before = a.alerts.length;
    await a.supervisor.resume();
    expect(a.supervisor.state).toBe("halted");
    expect(a.supervisor.haltReason).toContain("Not starting agents: the sandbox needs bwrap");
    expect(a.alerts.slice(before)).toEqual([]);
    await a.supervisor.stop();

    // The reset: one alert with the reason, and no "Resumed".
    const b = setup(hitsLimit({ status: "rejected", resetsAt, window: "five_hour" }));
    await b.supervisor.start();
    await waitFor(() => b.supervisor.state === "limited", "limited");
    b.runner.support = { supported: false, missing: [], reason: "the sandbox needs bwrap, which is not installed" };
    b.clock.now = resetsAt + 121_000;
    await waitFor(() => b.supervisor.state === "halted", "halted");
    await new Promise((r) => setTimeout(r, 30));
    expect(b.alerts.filter((x) => x.startsWith("Not starting agents"))).toHaveLength(1);
    expect(b.alerts.join("\n")).not.toContain("Resumed after the usage limit");
    await b.supervisor.stop();
  });

  it("gives advice that works on the surface: no /orchid resume without Discord for a limit, and a pause says Discord lifts it (#111)", async () => {
    const a = setup(hitsLimit({ status: "rejected", resetsAt: T0 + HOUR, window: "five_hour" }), tempRepo(), true);
    await a.supervisor.start();
    await waitFor(() => a.supervisor.state === "limited", "limited");
    expect(a.alerts.join("\n")).toContain("Usage limit reached");
    expect(a.alerts.join("\n")).not.toContain("/orchid resume");
    await a.supervisor.stop();

    const b = setup(() => {}, a.repo, true);
    await b.supervisor.start();
    expect(b.alerts[0]).toContain("waiting for the usage limit to reset");
    expect(b.alerts[0]).not.toContain("/orchid resume");
    await b.supervisor.stop();

    const c = setup(() => {}, tempRepo(), true);
    c.ledger.setSetting("paused", "1");
    await c.supervisor.start();
    expect(c.supervisor.state).toBe("paused");
    expect(c.alerts[0]).toBe("Orchid is paused from a previous run: nothing runs until you resume. Stop Orchid, run `orchid resume`, and start it again.");
    await c.supervisor.stop();

    const d = setup(() => {}, tempRepo());
    d.ledger.setSetting("paused", "1");
    await d.supervisor.start();
    expect(d.alerts[0]).toBe("Orchid is paused from a previous run. Send /orchid resume to start the orchestrator.");
    await d.supervisor.stop();
  });

  it("a pause during a usage limit keeps the limit across a restart; lifting it before the reset waits for the reset (#120)", async () => {
    const resetsAt = T0 + 2 * HOUR;
    const a = setup(hitsLimit({ status: "rejected", resetsAt, window: "five_hour" }));
    a.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    await a.supervisor.start();
    await waitFor(() => a.supervisor.state === "limited", "limited");
    await a.supervisor.pause();
    expect(a.supervisor.state).toBe("paused");
    await a.supervisor.stop();

    const b = setup(() => {}, a.repo);
    await b.supervisor.start();
    expect(b.supervisor.state).toBe("paused");
    // The limit is kept under the pause, but paused wins on every surface.
    expect(JSON.parse(b.ledger.getSetting("usage.limit")!)).toMatchObject({ pausedTasks: ["T1"] });
    expect(b.supervisor.status().limit).toBeNull();
    // Paused: the limit's timer is off, so the reset passing starts nothing.
    b.clock.now = resetsAt + HOUR;
    await new Promise((r) => setTimeout(r, 30));
    expect(b.runner.sessions).toHaveLength(0);
    b.clock.now = T0;

    // Lifted before the reset: back to waiting, said once; no session burns into the limit.
    await b.supervisor.resume();
    expect(b.supervisor.state).toBe("limited");
    expect(b.runner.sessions).toHaveLength(0);
    expect(b.alerts.filter((x) => x.startsWith("Pause lifted. The usage limit still holds"))).toHaveLength(1);
    // After the reset, the limit's own resume picks the interrupted task up first.
    b.clock.now = resetsAt + 121_000;
    await waitFor(() => b.supervisor.state === "running" && b.runner.sessions.length === 1, "resumed");
    expect(b.runner.current!.options.firstMessage).toContain("come first: T1");
    expect(b.ledger.getTask("T1")!.status).toBe("ready");
    expect(b.ledger.getSetting("usage.limit")).toBeUndefined();
    await b.supervisor.stop();
  });

  it("Discord shows paused over a held usage limit, and lifting the pause before the reset only acks: the alert is the notice (#120)", async () => {
    const resetsAt = T0 + 2 * HOUR;
    const t = setup(hitsLimit({ status: "rejected", resetsAt, window: "five_hour" }));
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" });
    const bot = new ControlBot(client, { ownerId: "owner-1", project: t.project, supervisor: t.supervisor, pollMs: 0 });
    await bot.start();
    await t.supervisor.start();
    await waitFor(() => t.supervisor.state === "limited", "limited");
    await client.command("pause", "owner-1");
    const [status] = await client.command("status", "owner-1");
    expect(status).toMatch(/Orchestrator: \*\*paused\*\*/);
    expect(status).not.toContain("waiting for the usage limit");
    expect(bot.summaryLine()).not.toContain("waiting for the usage limit");

    const before = client.replies.length;
    await client.command("resume", "owner-1");
    expect(client.replies.slice(before)).toEqual([{ text: "✅ Pause lifted", ephemeral: true }]);
    expect(t.supervisor.state).toBe("limited");
    expect(t.alerts.filter((x) => x.startsWith("Pause lifted. The usage limit still holds"))).toHaveLength(1);
    await bot.stop();
    await t.supervisor.stop();
  });

  it("a terminal pause the timer has not seen wins over Resume now on the weekly limit (#120)", async () => {
    const t = setup(hitsLimit({ status: "rejected", resetsAt: T0 + 48 * HOUR, window: "seven_day" }));
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    await t.supervisor.start();
    await waitFor(() => t.supervisor.state === "limited", "limited");
    const q = t.ledger.listQuestions("open")[0]!;
    setPaused(t.ledger, true);
    t.ledger.answerQuestion(q.id, RESUME_NOW, OWNER);
    await waitFor(() => t.supervisor.state === "paused", "paused");
    expect(t.runner.sessions).toHaveLength(1);
    expect(t.alerts.join("\n")).not.toContain("Resumed after the usage limit");
    expect(t.alerts.at(-1)).toBe("The usage limit is over, but Orchid is paused: nothing runs until you resume, and the interrupted tasks come first then.");
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(JSON.parse(t.ledger.getSetting("paused.work")!)).toMatchObject({ pausedTasks: ["T1"] });
    expect(t.ledger.getSetting("usage.limit")).toBeUndefined();

    await t.supervisor.resume();
    expect(t.runner.sessions).toHaveLength(2);
    expect(t.runner.current!.options.firstMessage).toContain("come first: T1");
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
    await t.supervisor.stop();
  });

  it("warns once per window when usage is close to the limit", async () => {
    const t = setup((_m, s) => {
      const week = T0 + 6 * 24 * 3_600_000;
      // Claude Code warns, but 20% used with 6 of 7 days left is too early to slow down: no alert.
      s.emit({ type: "rate_limit", limit: { status: "allowed_warning", utilization: 0.2, window: "seven_day", resetsAt: week } });
      const soon = T0 + 4 * 3_600_000;
      s.emit({ type: "rate_limit", limit: { status: "allowed_warning", utilization: 0.8, window: "five_hour", resetsAt: soon } });
      s.emit({ type: "rate_limit", limit: { status: "allowed_warning", utilization: 0.9, window: "five_hour", resetsAt: soon } });
    });
    await t.supervisor.start();
    await waitFor(() => t.alerts.length > 0, "warning");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.alerts).toHaveLength(1);
    expect(t.alerts[0]).toMatch(/^Usage is close to the 5-hour limit: 80% used with 4\.0 hours left of the five-hour window, ahead of an even pace \(25% of it\): 1 stream, fix lane only\. Resets <t:/);
    expect(t.supervisor.state).toBe("running");
    await t.supervisor.stop();
  });
});

describe("saved usage readings", () => {
  it("record when they were taken and which project reported them", async () => {
    const t = setup((_m, s) => s.emit({ type: "rate_limit", limit: { status: "allowed", utilization: 0.3, window: "five_hour", resetsAt: T0 + HOUR } }));
    await t.supervisor.start();
    await waitFor(() => t.ledger.getSetting("usage.window.five_hour") !== undefined, "reading");
    expect(JSON.parse(t.ledger.getSetting("usage.window.five_hour")!)).toMatchObject({ at: "2026-12-04T19:00:00.000Z", from: path.basename(t.repo) });
    await t.supervisor.stop();
  });

  it("reach the account Orchid runs with when the supervisor has its own extra environment (#216)", async () => {
    // `orchid supervise` names the account in its own environment; the daemon adds only its socket.
    const file = path.join(tempDir(), "account.db");
    const was = process.env.ORCHID_ACCOUNT_DB;
    process.env.ORCHID_ACCOUNT_DB = file;
    onCleanup(() => {
      if (was === undefined) delete process.env.ORCHID_ACCOUNT_DB;
      else process.env.ORCHID_ACCOUNT_DB = was;
    });
    const resetsAt = T0 + 2 * HOUR;
    const project = testProject(tempRepo());
    const runner = new FakeSessionRunner(hitsLimit({ status: "rejected", resetsAt, window: "five_hour", utilization: 1 }));
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, limitCheckMs: 60_000, now: () => T0, env: { ORCHID_DAEMON_SOCKET: path.join(tempDir(), "agents.sock") } });
    await supervisor.start();
    await waitFor(() => supervisor.state === "limited", "limited");
    await supervisor.stop();
    const account = accountFromEnv()!;
    onCleanup(() => account.close());
    expect(account.readings().find((r) => r.window === "five_hour")).toMatchObject({ status: "rejected", from: path.basename(project.paths.root) });
    expect(account.limitedUntil(T0)).toBeDefined();
  });
});

describe("open question reminder", () => {
  it("reminds once when the orchestrator has been idle on a question for 30 minutes", async () => {
    const t = setup();
    t.clock.now = Date.now();
    const q = t.ledger.askQuestion({ text: "Remove worktrees wt-t1 to wt-t7?", unblocks: "the disk space the next streams need", recommend: "approve", why: "Test reason." });
    // Non-urgent: a poll, and an update offer that holds no work (#285 F5). They stay in Waiting on you, unpinged.
    t.ledger.askQuestion({ text: "Which weekday suits the weekly review?", kind: "poll", options: ["Monday", "Friday"], recommend: "Friday", why: "Test reason." });
    t.ledger.askQuestion({ text: "Orchid 9.9.9 is out. Update now?", agent_id: "orchid-update:v9.9.9", recommend: "approve", why: "Test reason." });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "idle");
    await new Promise((r) => setTimeout(r, 20));
    const reminders = () => t.ledger.listEvents({ kind: "question.reminded" });
    expect(reminders()).toEqual([]);
    t.clock.now += 31 * 60_000;
    await waitFor(() => reminders().length > 0, "reminder");
    await new Promise((r) => setTimeout(r, 40));
    // One event, once; Discord turns it into an edit of Waiting on you and one ping. No alert.
    expect(reminders().map((e) => e.payload)).toEqual([{ id: q.id, minutes: 30 }]);
    expect(t.alerts.filter((a) => a.startsWith("Question"))).toEqual([]);
    await t.supervisor.stop();
  });

  it("a quiet question that later holds urgent work still pings once (#295 review)", async () => {
    const t = setup();
    t.clock.now = Date.now();
    t.ledger.addTask({ id: "T1", title: "Tidy", status: "blocked", severity: "minor" });
    const q = t.ledger.askQuestion({ text: "T1 failed 3 times. What next?", agent_id: "heal:T1", options: ["Re-plan the task", "Drop it"], recommend: "Re-plan the task", why: "Test reason." });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "idle");
    const reminders = () => t.ledger.listEvents({ kind: "question.reminded" });
    t.clock.now += 31 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(reminders()).toEqual([]);
    t.ledger.updateTask("T1", { severity: "critical" });
    await waitFor(() => reminders().length > 0, "reminder");
    await new Promise((r) => setTimeout(r, 40));
    expect(reminders().map((e) => e.payload)).toEqual([{ id: q.id, minutes: 30 }]);
    await t.supervisor.stop();
  });
});

describe("toUsageLimit", () => {
  it("converts the SDK's reset time from seconds and utilization from percent", () => {
    expect(toUsageLimit({ status: "rejected", resetsAt: 1_796_000_000, rateLimitType: "five_hour", utilization: 100 })).toEqual({
      status: "rejected",
      resetsAt: 1_796_000_000_000,
      window: "five_hour",
      utilization: 1,
    });
    expect(toUsageLimit({ status: "allowed", resetsAt: 1_796_000_000_000, utilization: 0.5 })).toEqual({
      status: "allowed",
      resetsAt: 1_796_000_000_000,
      utilization: 0.5,
    });
  });
});
