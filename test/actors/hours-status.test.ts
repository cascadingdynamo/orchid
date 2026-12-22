import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enterIdle, HOURS, HOURS_OVERRIDE_KEY, idleRefusalNow, idleStatus, maintenanceWork, ROADMAP_DONE, workerStartRefusal, workingHours, type HoursSource } from "../../src/actors/index.js";
import { hoursConfig } from "../../src/actors/hours.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { PAGE_SCRIPT, renderPage, renderRegions } from "../../src/dashboard-page.js";
import { projectView, type ProjectView, type SupervisorLike } from "../../src/dashboard-view.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { idleNotice } from "../../src/discord/idle-notice.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { nextWork } from "../../src/streams/next.js";
import { roadmapDoneLine } from "../../src/streams/roadmap-done.js";
import { recordReproduction } from "../../src/streams/verify.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

const F = "orchid.config.json";
const mon = (h: number, day = 0) => Date.UTC(2026, 11, 7 + day, h);
const WEEKDAYS: HoursSource = { idle: { hours: hoursConfig(["weekdays 09:00-18:00"], F)! }, timeZone: "UTC" };
/** A config whose working hours are never now: one hour, three days from today (UTC). */
function neverNow(): { config: OrchidConfig; raw: object } {
  const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][(new Date().getUTCDay() + 3) % 7]!;
  const raw = { timeZone: "UTC", idle: { hours: [`${day} 09:00-10:00`] } };
  return { raw, config: { ...DEFAULT_CONFIG, timeZone: "UTC", idle: { hours: hoursConfig(raw.idle.hours, F)! } } };
}
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("Timed out waiting for the orchestrator's notice");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const NEXT = /(Sun|Mon|Tue|Wed|Thu|Fri|Sat) 09:00/;

describe("one formatter: the reason and the next change", () => {
  it("words each state the working hours and Maintenance add", () => {
    const l = new Ledger(":memory:");
    expect(idleStatus(l, {}, mon(10))).toEqual({ state: "working" });
    expect(idleStatus(l, WEEKDAYS, mon(10))).toMatchObject({ state: "working", until: mon(18), line: "Working; working hours end 18:00." });
    workingHours(l, WEEKDAYS, new Date(mon(19)));
    expect(idleStatus(l, WEEKDAYS, mon(19))).toMatchObject({ state: "idle", until: mon(9, 1), untilText: "Tue 09:00", line: "Idle outside working hours; work starts again Tue 09:00." });
    l.setSetting("idle", undefined);
    l.setSetting(HOURS_OVERRIDE_KEY, new Date(mon(9, 1)).toISOString());
    expect(idleStatus(l, WEEKDAYS, mon(20)).line).toBe("Working outside working hours because you resumed, until Tue 09:00.");
    enterIdle(l, ROADMAP_DONE);
    expect(idleStatus(l, WEEKDAYS, mon(20))).toMatchObject({ state: "maintenance", line: "Maintenance: the roadmap is done. Orchid fixes reproduced bugs and security issues, and starts no new features." });
    l.setSetting("idle", undefined);
    enterIdle(l, "owner");
    expect(idleStatus(l, WEEKDAYS, mon(10)).line).toBeUndefined();
  });

  it("refusals say when work starts again, and Maintenance by its name", () => {
    const { config } = neverNow();
    const l = new Ledger(":memory:");
    enterIdle(l, HOURS);
    expect(idleRefusalNow(l, "starting T1", config)).toMatch(new RegExp(`^Refused: Orchid is idle outside working hours, so starting T1 waits until working hours start at ${NEXT.source}, or the owner lifts Idle with \`orchid idle off\` \\(or /orchid resume on Discord\\)\\.`));
    l.setSetting("idle", undefined);
    enterIdle(l, ROADMAP_DONE);
    expect(idleRefusalNow(l, "starting T1", config)).toMatch(/^Refused: Orchid is in Maintenance \(the roadmap is done\), so starting T1 waits\. Only reproduced bug and security fixes run/);
    expect(roadmapDoneLine()).toMatch(/so Orchid is in Maintenance\. Reproduced bug and security fixes still run/);
  });
});

async function orchid(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: {}, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => (err.push(e.message), 1));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("each display shows the reason and the next change", () => {
  it("orchid idle status", async () => {
    const repo = tempRepo();
    const { raw } = neverNow();
    writeFileSync(path.join(repo, F), JSON.stringify(raw));
    const p = testProject(repo);
    enterIdle(p.ledger, HOURS);
    expect((await orchid(repo, "idle", "status")).out).toMatch(new RegExp(`^Idle outside working hours; work starts again ${NEXT.source}\\. \`orchid idle off\` starts work now\\.$`));
    p.ledger.setSetting("idle", undefined);
    enterIdle(p.ledger, ROADMAP_DONE);
    expect((await orchid(repo, "idle", "status")).out).toMatch(/^Maintenance since .*: the roadmap is done\. Orchid fixes reproduced bugs and security issues, and starts no new features\. `orchid idle off` starts development again\.$/);
  });

  it("orchid idle off outside working hours keeps Orchid working until the next window", async () => {
    const repo = tempRepo();
    const { raw } = neverNow();
    writeFileSync(path.join(repo, F), JSON.stringify(raw));
    const p = testProject(repo);
    enterIdle(p.ledger, HOURS);
    expect((await orchid(repo, "idle", "off")).out).toBe("Idle is off; development continues.");
    expect(p.ledger.getSetting(HOURS_OVERRIDE_KEY)).toBeDefined();
    expect((await orchid(repo, "idle", "status")).out).toMatch(new RegExp(`^Working outside working hours because you resumed, until ${NEXT.source}\\.$`));
  });

  it("Discord: the status line and /orchid status, with no notice for the schedule's Idle; Maintenance by name", async () => {
    const repo = tempRepo();
    const { raw } = neverNow();
    writeFileSync(path.join(repo, F), JSON.stringify(raw));
    const project = testProject(repo);
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: "owner-1", project, pollMs: 0 });
    await bot.start();
    try {
      enterIdle(project.ledger, HOURS);
      await bot.sync();
      expect(client.statuses.at(-1)).toMatch(new RegExp(`^Idle until ${NEXT.source}$`));
      expect((await client.command("status", "owner-1"))[0]).toMatch(new RegExp(`\\*\\*Idle\\*\\* outside working hours; work starts again ${NEXT.source}\\. /orchid resume starts work now\\.`));
      expect(client.inChannel("alerts").filter((m) => m.content.includes("Idle"))).toEqual([]);
      // The owner's Resume ends it quietly too: no notice began that period.
      expect(await client.command("resume", "owner-1")).toBeDefined();
      await bot.sync();
      expect(client.inChannel("alerts").filter((m) => /Idle|resumed/i.test(m.content))).toEqual([]);
      expect(project.ledger.getSetting(HOURS_OVERRIDE_KEY)).toBeDefined();
      enterIdle(project.ledger, ROADMAP_DONE);
      await bot.sync();
      expect(client.statuses.at(-1)).toBe("Maintenance");
      expect((await client.command("status", "owner-1"))[0]).toMatch(/\*\*Maintenance\*\* since <t:\d+:f>: the roadmap is done\. Orchid fixes reproduced bugs and security issues/);
      expect(client.inChannel("alerts").filter((m) => m.content.startsWith("**Maintenance**"))).toHaveLength(1);
    } finally {
      await bot.stop();
    }
  });

  it("the Idle notice stays quiet for the schedule's Idle and posts for the owner's Idle that replaces it", async () => {
    const l = new Ledger(":memory:");
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    await client.connect();
    const ev = (kind: string, payload: object) => ({ id: 1, ts: new Date(mon(19)).toISOString(), actor: "x", kind, payload }) as never;
    await idleNotice(client, l, "a", ev("idle.entered", { by: HOURS }));
    await idleNotice(client, l, "a", ev("idle.left", { by: HOURS, was: HOURS }));
    await idleNotice(client, l, "a", ev("idle.left", { by: "owner (Discord)", was: HOURS }));
    expect(client.inChannel("alerts")).toEqual([]);
    await idleNotice(client, l, "a", ev("idle.entered", { by: "owner", replaced: HOURS }));
    expect(client.inChannel("alerts")).toHaveLength(1);
  });

  it("the dashboard: maintenance as a state, the reason in the button's label, the next change as the last health badge", () => {
    const ledger = testProject(tempRepo()).ledger;
    const sup: SupervisorLike = { state: "running", status: () => ({ context: { fraction: 0.1 }, limit: null }) };
    const config: OrchidConfig = { ...DEFAULT_CONFIG, ...WEEKDAYS, idle: WEEKDAYS.idle! };
    const view = (now: number) => projectView({ name: "app", ledger, config, supervisor: sup }, now);
    const page = (v: ProjectView, access: "act" | "read-only") => renderPage({ projects: [v], queue: null, title: "app" } as never, { access, canStop: false });
    // Working inside the hours.
    expect(view(mon(10)).health.at(-1)).toEqual({ text: "Hours end 18:00", tone: "plain", kind: "hours" });
    enterIdle(ledger, HOURS);
    const v = view(mon(19));
    expect(v).toMatchObject({ control: "idle", reason: "Idle outside working hours; work starts again Tue 09:00.", until: mon(9, 1) });
    expect(v.health.at(-1)).toEqual({ text: "Work starts Tue 09:00", tone: "plain", kind: "hours" });
    const html = page(v, "act");
    expect(html).toContain('data-state="idle" aria-label="Idle: switch to Active. Idle outside working hours; work starts again Tue 09:00."><span');
    // Visible, not hover-only: no tooltip on the button; the badge is the last one in the health row.
    expect(html).not.toMatch(/class="state"[^>]*title=/);
    expect(html).toMatch(/<div class="health" data-region="health">.*<span class="b plain hours">Work starts Tue 09:00<\/span><\/div>/);
    // Read-only pages show it and swap it on every update, like the rest of the health row.
    expect(page(v, "read-only")).toContain('<span class="b plain hours">Work starts Tue 09:00</span></div>');
    expect(renderRegions({ projects: [v], queue: null, title: "app" } as never).projects[0]!.health).toContain("Work starts Tue 09:00");
    expect(PAGE_SCRIPT).toContain("swap(sec.querySelector('[data-region=health]'),p.health)");
    expect(PAGE_SCRIPT.slice(PAGE_SCRIPT.indexOf("function apply"), PAGE_SCRIPT.indexOf("swap(sec.querySelector('[data-region=health]')"))).not.toContain("disabled");
    // After a Resume outside the hours.
    ledger.setSetting("idle", undefined);
    ledger.setSetting(HOURS_OVERRIDE_KEY, new Date(mon(9, 1)).toISOString());
    expect(view(mon(20)).health.at(-1)!.text).toBe("Resumed until Tue 09:00");
    // None for Maintenance or the plain Idle.
    ledger.setSetting(HOURS_OVERRIDE_KEY, undefined);
    enterIdle(ledger, ROADMAP_DONE);
    const m = view(mon(19));
    expect(m.control).toBe("maintenance");
    expect(m.health.map((b) => b.text).join()).not.toMatch(/Work starts|Hours end|Resumed/);
    expect(page(m, "act")).toMatch(/data-state="maintenance"[^>]*><span class="lamp"><\/span><span class="lbl">Maintenance<\/span>/);
    ledger.setSetting("idle", undefined);
    enterIdle(ledger, "owner");
    expect(view(mon(19)).health.map((b) => b.text).join()).not.toMatch(/Work starts|Hours end|Resumed/);
    // One fixed width for every state, so a longer word moves nothing.
    expect(html).toContain(".sb .state{width:136px}");
    // The badge too: its text changing cannot change how the health row wraps.
    expect(html).toContain(".b.hours{min-width:13em;justify-content:center}");
  });

  it("the orchestrator: its notice per variant, its prompt and orchid next", async () => {
    const repo = tempRepo();
    const { raw, config } = neverNow();
    writeFileSync(path.join(repo, F), JSON.stringify(raw));
    const project = testProject(repo);
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config, runner, idleCheckMs: 10 });
    await supervisor.start();
    try {
      const session = runner.current!;
      enterIdle(project.ledger, HOURS);
      supervisor.noticeIdle();
      const told = (re: RegExp) => waitFor(() => session.received.some((m) => re.test(m)));
      await told(new RegExp(`^Orchid: Idle is on outside working hours, until working hours start at ${NEXT.source}, or the owner sends /orchid resume\\.`));
      workingHours(project.ledger, WEEKDAYS, new Date(mon(9, 1)));
      supervisor.noticeIdle();
      supervisor.noticeIdle();
      await told(/^Orchid: Idle is off.*\nReassess current work against the roadmap, its Done when criteria and required release scope/);
      expect(session.received.filter((m) => m.includes("Reassess current work"))).toHaveLength(1);
      enterIdle(project.ledger, HOURS);
      supervisor.noticeIdle();
      // The owner's Idle replacing it is a change the orchestrator hears of.
      enterIdle(project.ledger, "owner");
      supervisor.noticeIdle();
      await told(/^Orchid: Idle is on \(turned on by owner\)/);
      project.ledger.setSetting("idle", undefined);
      enterIdle(project.ledger, HOURS);
      expect(buildOrchestratorPrompt(project, config, { discord: true })).toMatch(new RegExp(`## Orchid is idle outside working hours\\n\\nSince .*, until working hours start at ${NEXT.source}, or the owner sends /orchid resume\\.`));
      const next = nextWork(project.ledger, config, project.paths.dir, repo);
      expect(next).toMatchObject({ action: "wait" });
      expect((next as { reason: string }).reason).toMatch(new RegExp(`^Orchid is idle outside working hours, so no new development starts until working hours start at ${NEXT.source}, or the owner lifts Idle with \`orchid idle off\` \\(or /orchid resume on Discord\\)\\.`));
      project.ledger.setSetting("idle", undefined);
      enterIdle(project.ledger, ROADMAP_DONE);
      expect(buildOrchestratorPrompt(project, config, { discord: true })).toContain("## Orchid is in Maintenance: the roadmap is done");
    } finally {
      await supervisor.stop();
    }
  });
});

describe("Maintenance lets through reproduced bugs and security issues, nothing wider (#415)", () => {
  it("one rule: a reproduction, an evidenced bug, or a forge bug or security issue awaiting its verifier", () => {
    const l = testProject(tempRepo()).ledger;
    const t = (id: string, over: object) => l.addTask({ id, title: id, status: "ready", ...over });
    // Fix-lane wording with no issue and no proof: unreproduced, it waits.
    expect(maintenanceWork(l, t("FIX-1", { lane: "fix" }))).toBe(false);
    // Critical alone is not a bug.
    expect(maintenanceWork(l, t("F-1", { severity: "critical" }))).toBe(false);
    // Reproduced: goes.
    const r = t("FIX-2", { lane: "fix" });
    recordReproduction(l, r, { command: "npm test", output: "crash", actor: "verifier" }, { id: "owner", kind: "owner" });
    expect(maintenanceWork(l, l.getTask("FIX-2")!)).toBe(true);
    // A bug or security issue from the forge: its repro gate holds work until a verifier reproduces it.
    expect(maintenanceWork(l, t("SEC-1", { lane: "fix", issue: 12 }))).toBe(true);
    // A feature issue does not.
    expect(maintenanceWork(l, t("F-2", { issue: 13 }))).toBe(false);
  });

  it("orchid next and a worker's start ask that rule in Maintenance", () => {
    const repo = tempRepo();
    const p = testProject(repo);
    p.ledger.addTask({ id: "FIX-1", title: "Fix the crash on save", lane: "fix", status: "ready" });
    p.ledger.registerAgent({ id: "w1", role: "worker", task_id: "FIX-1" });
    enterIdle(p.ledger, ROADMAP_DONE);
    expect(nextWork(p.ledger, DEFAULT_CONFIG, p.paths.dir, repo).action).toBe("wait");
    expect(workerStartRefusal(p.ledger, "FIX-1", DEFAULT_CONFIG, false)).toMatch(/Orchid is in Maintenance/);
    recordReproduction(p.ledger, p.ledger.getTask("FIX-1")!, { command: "npm test", output: "crash", actor: "verifier" }, { id: "owner", kind: "owner" });
    expect(workerStartRefusal(p.ledger, "FIX-1", DEFAULT_CONFIG, false)).toBeUndefined();
    expect(nextWork(p.ledger, DEFAULT_CONFIG, p.paths.dir, repo)).toMatchObject({ action: "open", task: { id: "FIX-1" } });
  });
});
