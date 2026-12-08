import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ownerResume } from "../../src/actors/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import type { Project } from "../../src/ledger/project.js";
import { Account, accountFromEnv } from "../../src/streams/account.js";
import { FakeSessionRunner, type FakeScript } from "../../src/supervisor/fake.js";
import type { LoginKind } from "../../src/supervisor/auth.js";
import { onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const T0 = Date.parse("2026-12-08T10:00:00Z");
const NEXT_MONTH = Date.parse("2027-01-01T00:00:00Z");

/** Each turn adds `step` dollars to the process's running total, as the SDK's total_cost_usd does. */
const spends =
  (step: number): FakeScript =>
  (_m, s) => {
    s.cost = (s.cost ?? 0) + step;
  };

interface Setup {
  project?: Project;
  billing?: LoginKind;
  budget?: OrchidConfig["apiBudget"];
  script?: FakeScript;
  env?: Record<string, string | undefined>;
  clock?: { now: number };
}

function setup(o: Setup = {}) {
  const project = o.project ?? testProject(tempRepo());
  const runner = new FakeSessionRunner(o.script ?? spends(6));
  const clock = o.clock ?? { now: T0 };
  const apiBudget = o.budget ?? { monthlyUsd: 10 };
  // On disk too: a manual resume reads the budget again from there.
  writeFileSync(path.join(project.paths.root, "orchid.config.json"), JSON.stringify({ allowApiBilling: true, apiBudget }));
  const config: OrchidConfig = { ...DEFAULT_CONFIG, allowApiBilling: true, apiBudget };
  const supervisor = testSupervisor({ project, config, runner, billing: o.billing ?? "api", checkpointTimeoutMs: 500, restartDelayMs: 5, limitCheckMs: 5, idleCheckMs: 5, now: () => clock.now, env: o.env });
  /** Alerts chat would post: an alert marked told was posted in an earlier run. */
  const alerts: string[] = [];
  supervisor.on({ alert: (t, opt) => !t.startsWith("Context window:") && !opt?.told && alerts.push(t) });
  return { project, runner, supervisor, alerts, clock, ledger: project.ledger };
}

/** Run turns until the supervisor stops or `turns` turns have ended. */
async function turns(t: ReturnType<typeof setup>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (t.supervisor.state !== "running") return;
    await t.supervisor.sendFromHuman("go").done;
  }
}

/** Wait until the stop is saved and told (enterBudget saves, then alerts, after closing the session). */
async function stopped(t: ReturnType<typeof setup>): Promise<void> {
  await waitFor(() => t.supervisor.state === "limited" && t.ledger.getSetting("usage.limit") !== undefined, "the budget stop");
}

describe("API budget (#142)", () => {
  it("stops a project over its monthly budget through the usage-limit path, with one alert and no question", async () => {
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    await t.supervisor.start();
    await waitFor(() => t.ledger.apiSpent("2026-12") === 6, "first turn's spend");
    expect(t.supervisor.state).toBe("running");
    await turns(t, 1);
    await stopped(t);
    expect(t.runner.current!.closed).toBe(true);
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(t.ledger.listQuestions("open")).toHaveLength(0);
    const budgetAlerts = t.alerts.filter((a) => a.includes("API budget"));
    expect(budgetAlerts).toEqual([expect.stringContaining("API budget reached: $12.00 of $10 this month")]);
    expect(budgetAlerts[0]).toContain("apiBudget.monthlyUsd");
    const [event] = t.ledger.listEvents({ kind: "usage.limited" });
    expect(event!.payload).toMatchObject({ kind: "budget", scope: "project", spent: 12, budget: 10, period: "2026-12" });
    expect(t.supervisor.status().limit).toMatchObject({ kind: "budget", resumeAt: new Date(NEXT_MONTH).toISOString() });
    expect(t.ledger.getSession(t.runner.current!.options.sessionId)!.cost_usd).toBe(12);
  });

  it("adds two projects' spend in the account and stops the one that takes it over accountMonthlyUsd", async () => {
    const env = { ORCHID_ACCOUNT_DB: path.join(tempDir(), "account.db") };
    // The supervisors share the account database through ORCHID_ACCOUNT_DB; close it after the test.
    onCleanup(() => accountFromEnv(env)?.close());
    const budget = { monthlyUsd: 100, accountMonthlyUsd: 10 };
    const a = setup({ env, budget });
    await a.supervisor.start();
    await waitFor(() => a.ledger.apiSpent("2026-12") === 6, "a's spend");
    const b = setup({ env, budget });
    await b.supervisor.start();
    await stopped(b);
    expect(a.supervisor.state).toBe("running");
    const account = new Account(env.ORCHID_ACCOUNT_DB);
    onCleanup(() => account.close());
    expect(account.spent("2026-12")).toBe(12);
    expect(b.alerts.filter((x) => x.includes("API budget"))).toEqual([expect.stringContaining("The account's API budget is reached: $12.00 of $10 this month")]);
    expect(b.ledger.listEvents({ kind: "usage.limited" })[0]!.payload).toMatchObject({ kind: "budget", scope: "account" });
  });

  it("with API billing and a budget of 0, refuses to launch, with one message", async () => {
    const t = setup({ budget: { monthlyUsd: 0 } });
    await t.supervisor.start();
    expect(t.supervisor.state).toBe("limited");
    expect(t.runner.sessions).toHaveLength(0);
    expect(t.alerts).toEqual(["API billing is on and no budget is set, so Orchid spends nothing. Set apiBudget.monthlyUsd in orchid.config.json, then send /orchid resume."]);
    // Resuming without a budget says the same once, as the reply, and starts nothing.
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("over-budget");
    expect(t.supervisor.budgetReason).toContain("no budget is set");
    expect(t.runner.sessions).toHaveLength(0);
    expect(t.alerts).toHaveLength(1);
  });

  it("resumes when the month rolls over (UTC)", async () => {
    const t = setup();
    await t.supervisor.start();
    await turns(t, 2);
    await stopped(t);
    t.clock.now = NEXT_MONTH - 1000;
    await new Promise((r) => setTimeout(r, 30));
    expect(t.runner.sessions).toHaveLength(1);
    t.clock.now = NEXT_MONTH + 1000;
    await waitFor(() => t.supervisor.state === "running" && t.runner.sessions.length === 2, "resumed");
    expect(t.alerts.at(-1)).toContain("Resumed after the API budget stop (a new month)");
    expect(t.ledger.getSetting("usage.limit")).toBeUndefined();
  });

  it("a manual resume answers once while still over, and resumes once the budget is raised", async () => {
    const t = setup();
    await t.supervisor.start();
    await turns(t, 2);
    await stopped(t);
    const alerts = t.alerts.length;
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("over-budget");
    expect(t.supervisor.budgetReason).toBe("Still $12.00 of $10 this month. Raise apiBudget.monthlyUsd in orchid.config.json, then send /orchid resume.");
    expect(t.runner.sessions).toHaveLength(1);
    expect(t.alerts).toHaveLength(alerts);

    writeFileSync(path.join(t.project.paths.root, "orchid.config.json"), JSON.stringify({ allowApiBilling: true, apiBudget: { monthlyUsd: 20 } }));
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("resumed");
    expect(t.supervisor.state).toBe("running");
    expect(t.runner.sessions).toHaveLength(2);
    expect(t.alerts.at(-1)).toContain("Resumed after the API budget stop (budget raised)");
  });

  it("records spend on a subscription but never stops for a budget", async () => {
    const t = setup({ billing: "subscription", budget: { monthlyUsd: 0 } });
    await t.supervisor.start();
    await turns(t, 3);
    expect(t.supervisor.state).toBe("running");
    // Recorded apart from API spend, so it never counts toward an API budget.
    expect(t.ledger.apiSpent("2026-12")).toBe(0);
    expect(t.ledger.spent("2026-12", "subscription")).toBe(24);
    expect(t.alerts.filter((a) => a.includes("API"))).toEqual([]);
  });

  it("keeps the stop across a restart without a second alert", async () => {
    const a = setup();
    await a.supervisor.start();
    await turns(a, 2);
    await stopped(a);
    await a.supervisor.stop();
    expect(a.alerts.filter((x) => x.includes("API budget"))).toHaveLength(1);

    const b = setup({ project: a.project, clock: a.clock });
    await b.supervisor.start();
    expect(b.supervisor.state).toBe("limited");
    expect(b.runner.sessions).toHaveLength(0);
    expect(b.alerts).toEqual([]);
  });

  it("stops, with one alert naming the key, when this month's spend cannot be read", async () => {
    const t = setup();
    t.ledger.setSetting("api.spent.2026-12", "oops");
    await t.supervisor.start();
    await stopped(t);
    expect(t.runner.sessions).toHaveLength(0);
    expect(t.alerts).toEqual([expect.stringContaining("api.spent.2026-12")]);
    expect(t.supervisor.budgetReason).toContain("api.spent.2026-12");
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("over-budget");
    expect(t.alerts).toHaveLength(1);
  });

  it("still checks the budget, and alerts once, when the account total cannot be written", async () => {
    const env = { ORCHID_ACCOUNT_DB: path.join(tempDir(), "account.db") };
    const t = setup({ env });
    // The supervisor's own handle (the shared one) is closed under it: every write fails.
    accountFromEnv(env)!.close();
    await t.supervisor.start();
    await turns(t, 1);
    await stopped(t);
    const failed = t.alerts.filter((a) => a.includes("account total"));
    expect(failed).toHaveLength(1);
    expect(t.alerts.some((a) => a.startsWith("API budget reached: $12.00 of $10"))).toBe(true);
  });

  it("stops API work, with one alert, when the account database cannot be opened; a subscription goes on", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "not-a-folder"), "");
    const env = { ORCHID_ACCOUNT_DB: path.join(dir, "not-a-folder", "account.db") };
    const t = setup({ env });
    await t.supervisor.start();
    await stopped(t);
    expect(t.runner.sessions).toHaveLength(0);
    expect(t.alerts).toEqual([expect.stringContaining("the account database could not be opened")]);
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("over-budget");

    const sub = setup({ env, billing: "subscription" });
    await sub.supervisor.start();
    expect(sub.supervisor.state).toBe("running");
    expect(sub.alerts.filter((a) => a.includes("account database"))).toHaveLength(1);
  });

  it("stops API work when ending a turn throws, records nothing twice, and resumes once it is fixed", async () => {
    const t = setup();
    const failing = vi.spyOn(t.ledger, "setSessionCost").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    await t.supervisor.start();
    await stopped(t);
    expect(t.runner.sessions[0]!.closed).toBe(true);
    expect(t.alerts).toEqual([expect.stringContaining("disk I/O error")]);
    expect(t.supervisor.budgetReason).toContain("disk I/O error");
    failing.mockRestore();
    expect(await ownerResume(t.ledger, t.supervisor, "owner")).toBe("resumed");
    expect(t.supervisor.state).toBe("running");
  });

  it("refuses to start a turn once the month's spend is over the budget, whoever added it", async () => {
    const t = setup();
    await t.supervisor.start();
    await waitFor(() => t.ledger.apiSpent("2026-12") === 6 && !t.supervisor.status().turnActive, "the first turn");
    // Spend added outside this session's turns (another session of this project, say).
    t.ledger.addApiSpent("2026-12", 5);
    t.supervisor.sendFromHuman("go");
    await stopped(t);
    expect(t.runner.sessions[0]!.received).not.toContain("go");
    expect(t.alerts.filter((a) => a.includes("API budget"))).toEqual([expect.stringContaining("API budget reached: $11.00 of $10")]);
  });

  it("counts only API-billed spend: a project that moves from the subscription mid-month starts at its API spend", async () => {
    const env = { ORCHID_ACCOUNT_DB: path.join(tempDir(), "account.db") };
    onCleanup(() => accountFromEnv(env)?.close());
    const sub = setup({ env, billing: "subscription", budget: { monthlyUsd: 10, accountMonthlyUsd: 10 } });
    await sub.supervisor.start();
    await turns(sub, 2);
    expect(sub.ledger.spent("2026-12", "subscription")).toBe(18);
    await sub.supervisor.stop();
    const api = setup({ project: sub.project, env, budget: { monthlyUsd: 10, accountMonthlyUsd: 10 } });
    await api.supervisor.start();
    await waitFor(() => api.ledger.apiSpent("2026-12") === 6, "the first API turn");
    expect(api.supervisor.state).toBe("running");
  });

  it("counts a lower running total as a new count, never a negative spend", async () => {
    const totals = [5, 2, 4];
    const t = setup({ script: (_m, s) => void (s.cost = totals.shift()) });
    await t.supervisor.start();
    await turns(t, 2);
    // 5, then a new count of 2, then 2 more: 9 of 10.
    expect(t.ledger.apiSpent("2026-12")).toBe(9);
    expect(t.supervisor.state).toBe("running");
  });
});
