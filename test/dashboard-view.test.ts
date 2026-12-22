import { describe, expect, it } from "vitest";
import { enterIdle, leaveIdle, ROADMAP_DONE, setPaused } from "../src/actors/index.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.js";
import { DEFAULT_MODELS } from "../src/models/config.js";
import { recordSelection } from "../src/models/record.js";
import { renderRegions } from "../src/dashboard-page.js";
import { buildView, healthBadges, projectView, queueLine, type HealthInput, type SupervisorLike } from "../src/dashboard-view.js";
import type { JobRow } from "../src/jobs/queue.js";
import { raiseWarning } from "../src/ledger/warnings.js";
import { noteBuilt } from "../src/streams/local-land.js";
import type { RunningProject } from "../src/daemon.js";
import { tempRepo, testProject } from "./helpers.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const ledgerFor = () => testProject(tempRepo()).ledger;
const base: HealthInput = { slots: 2, cap: 4, maxStreams: 4, windows: [], softLimit: 0.75, hardLimit: 0.9 };
const sup = (state = "running", context = 0.1): SupervisorLike => ({ state, status: () => ({ context: { fraction: context }, limit: null }) });

describe("dashboard health badges", () => {
  it("shows context, slots and each usage window the account has", () => {
    const b = healthBadges({ ...base, context: 0.1, windows: [{ window: "seven_day", used: 0.4 }, { window: "five_hour", used: 0.78 }] });
    expect(b.map((x) => [x.text, x.tone])).toEqual([
      ["Context 10%", "plain"],
      ["Open streams 2 of 4", "plain"],
      ["5-hour limit 78%", "warn"],
      ["Weekly limit 40%", "plain"],
    ]);
  });

  it("shows no limit badge for an account without readings, and no context without an orchestrator", () => {
    expect(healthBadges(base).map((x) => x.text)).toEqual(["Open streams 2 of 4"]);
  });

  it("shows an API user's budget instead, amber while none is set (#142)", () => {
    expect(healthBadges({ ...base, api: {} }).at(-1)).toMatchObject({ text: "API budget not set", tone: "warn" });
    expect(healthBadges({ ...base, api: { budget: 20, spent: 3.2 } }).at(-1)).toMatchObject({ text: "API $3.20 of $20", tone: "plain" });
    expect(healthBadges({ ...base, api: { budget: 20, spent: 21 } }).at(-1)!.tone).toBe("crit");
    expect(healthBadges({ ...base, api: { budget: 20, spent: Number.NaN } }).at(-1)).toMatchObject({ text: "API spend unreadable", tone: "crit" });
  });

  it("marks a lowered cap and a usage limit", () => {
    const b = healthBadges({ ...base, cap: 2, capReason: "Usage is ahead of pace.", limitResetAt: Date.parse("2026-12-07T14:00:00Z") });
    expect(b[0]).toMatchObject({ text: "Usage limit, resumes 14:00 UTC", tone: "crit" });
    expect(b[1]).toMatchObject({ text: "Open streams 2 of 2", tone: "warn", title: "Your usual limit is 4. Usage is ahead of pace." });
  });
});

describe("dashboard project view", () => {
  it("names work, keeps agent ids internal and explains what each command does (#571)", () => {
    const ledger = ledgerFor();
    ledger.addStream({ id: "art", display_name: "Cover art", lane: "feature" });
    ledger.addTask({ id: "T1", title: "Pick the cover", stream_id: "art" });
    ledger.addTask({ id: "T2", title: "Design the jacket", status: "blocked" });
    ledger.registerAgent({ id: "a2", role: "worker", task_id: "T1", stream_id: "art" });
    ledger.askQuestion({ text: "Which name?", kind: "text", agent_id: "a1" });
    ledger.askQuestion({ text: "Which colour?", kind: "text", agent_id: "a2" });
    const config = { ...DEFAULT_CONFIG, models: { ...DEFAULT_MODELS, allowTop: true } };
    const p = projectView({ name: "app", ledger, config, login: "subscription", env: {} }, NOW);
    const html = renderRegions({ projects: [p], waitingCount: 3, title: "app", builtAt: NOW, queue: null }).projects[0]!;
    expect(html.waiting).toContain("from Orchid");
    expect(html.waiting).toContain("from Cover art");
    expect(html.waiting).not.toMatch(/from a\d/);
    expect(html.waiting).toContain('title="Inspect the blocked task in your terminal.">orchid task show T2');
    expect(html.waiting).toContain("Review the question");
    expect(html.health).toContain("Open streams");
    expect(html.health).toContain("90% of any usage limit");
    expect(html.health).not.toMatch(/(?:usage|models|apiBudget)\.[a-z]+/i);
  });

  it("lists open questions, merges and blocked tasks as waiting, critical first", () => {
    const ledger = ledgerFor();
    ledger.addStream({ id: "release", display_name: "Release flow", lane: "fix" });
    ledger.addTask({ id: "T3", title: "Tag check fails on macOS", severity: "critical", stream_id: "release" });
    ledger.updateTask("T3", { status: "blocked" });
    const q = ledger.askQuestion({ text: "Tag v0.1.0 now?\nMore detail.", recommend: "approve", why: "CI is green." });
    const v = projectView({ name: "orchid", ledger, config: DEFAULT_CONFIG, supervisor: sup() }, NOW);
    expect(v.waiting.map((w) => [w.kind, w.critical, w.title, w.from, w.command])).toEqual([
      ["blocked", true, "T3 Tag check fails on macOS", "Release flow", "orchid task show T3"],
      ["question", false, "Tag v0.1.0 now?", "Orchid", `orchid question answer ${q.id} Approved`],
    ]);
  });

  it("reading a row with an unreadable list writes nothing, so the dashboard stays read-only", () => {
    const ledger = ledgerFor();
    ledger.addTask({ id: "T1", title: "bad deps" });
    ledger.db.prepare("UPDATE tasks SET depends_on = '[' WHERE id = 'T1'").run();
    const before = ledger.db.prepare("SELECT COUNT(*) AS n FROM events").get();
    projectView({ name: "orchid", ledger, config: DEFAULT_CONFIG, supervisor: sup() }, NOW);
    expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before);
  });

  it("lists a blocked task once: its own open question stands for it (#285 F6)", () => {
    const ledger = ledgerFor();
    ledger.addTask({ id: "T4", title: "Parser", status: "blocked" });
    ledger.addTask({ id: "T5", title: "Lexer", status: "blocked" });
    const q = ledger.askQuestion({ text: "T4 failed 3 times. What next?", agent_id: "heal:T4", subject: "heal:T4", options: ["Re-plan the task", "Drop it"], recommend: "Re-plan the task", why: "Test reason." });
    const v = projectView({ name: "orchid", ledger, config: DEFAULT_CONFIG, supervisor: sup() }, NOW);
    expect(v.waiting.map((w) => w.key).sort()).toEqual([`q:${q.id}`, "t:T5"]);
  });

  it("drops Merge X? where Orchid lands the stream itself, and keeps it where the owner merges (#285 F6)", () => {
    const ledger = ledgerFor();
    ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
    ledger.addTask({ id: "W1", title: "Page", stream_id: "web", status: "done" });
    noteBuilt(ledger, "web", "1111111111111111111111111111111111111111", "W1");
    const merges = (requirePr: boolean) =>
      projectView({ name: "orchid", root: tempRepo(), ledger, config: { ...DEFAULT_CONFIG, merge: { ...DEFAULT_CONFIG.merge, requirePr } }, supervisor: sup() }, NOW).waiting.filter((w) => w.key.startsWith("merge:"));
    expect(merges(false).map((w) => w.title)).toEqual(["Merge Web?"]);
    expect(merges(true)).toEqual([]);
  });

  it("puts a halted orchestrator in Waiting on you with its reason", () => {
    const halted: SupervisorLike = { state: "halted", haltReason: "Claude Code has no sandbox here.\nFix it.", status: () => ({ context: null, limit: null }) };
    const v = projectView({ name: "app", ledger: ledgerFor(), config: DEFAULT_CONFIG, supervisor: halted }, NOW);
    expect(v.waiting[0]).toMatchObject({ kind: "blocked", critical: true, title: "Claude Code has no sandbox here.", from: "Orchid" });
  });

  it("gives a stream the model its editor runs on, and none while nothing works in it (#256)", () => {
    const ledger = ledgerFor();
    ledger.addStream({ id: "brand", display_name: "Dashboard brand", lane: "ui" });
    ledger.addTask({ id: "T1", title: "Favicon", stream_id: "brand", status: "running" });
    expect(projectView({ name: "app", ledger, config: DEFAULT_CONFIG }, NOW).streams[0]!.model).toBeNull();
    ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "brand", status: "running" });
    recordSelection(ledger, { session: "s1", role: "implementer", agent: "w1", task: "T1", stream: "brand" }, { model: "claude-sonnet-5", tier: "standard", reason: "role default (implementer: standard)", why: "the implementer default" });
    expect(projectView({ name: "app", ledger, config: DEFAULT_CONFIG }, NOW).streams[0]!.model).toEqual({ text: "Sonnet 5", why: "the implementer default" });
  });

  it("says when the top tier is on, and nothing while it is off (#256)", () => {
    const ledger = ledgerFor();
    const texts = (allowTop: boolean) => projectView({ name: "app", ledger, config: { ...DEFAULT_CONFIG, models: { ...DEFAULT_MODELS, allowTop } }, login: "subscription", env: {} }, NOW).health.map((b) => b.text);
    expect(texts(true)).toContain("Fable on");
    expect(texts(false).some((t) => /Fable/.test(t))).toBe(false);
  });

  it("gives each stream its current task and that task's stage", () => {
    const ledger = ledgerFor();
    ledger.addStream({ id: "brand", display_name: "Dashboard brand", lane: "ui" });
    ledger.addTask({ id: "T1", title: "Favicon", stream_id: "brand" });
    ledger.addTask({ id: "T2", title: "Palette", stream_id: "brand" });
    ledger.updateTask("T1", { status: "running" });
    const [row] = projectView({ name: "app", ledger, config: DEFAULT_CONFIG }, NOW).streams;
    expect(row).toMatchObject({ key: "brand", name: "Dashboard brand", lane: "ui", task: { id: "T1", title: "Favicon" }, stage: 1, stageLabel: "running" });
    expect(row!.stages.map((s) => [s.label, s.tasks.map((t) => t.id)])).toEqual([
      ["ready", ["T2"]],
      ["running", ["T1"]],
      ["in review", []],
      ["built", []],
      ["landed", []],
      ["verified", []],
    ]);
  });

  it("shows the state button only with an orchestrator, paused over idle over active", () => {
    const ledger = ledgerFor();
    const view = (s?: SupervisorLike) => projectView({ name: "app", ledger, config: DEFAULT_CONFIG, supervisor: s }, NOW).control;
    expect(view()).toBeNull();
    expect(view(sup())).toBe("active");
    enterIdle(ledger, "owner");
    expect(view(sup())).toBe("idle");
    setPaused(ledger, true);
    expect(view(sup())).toBe("paused");
  });

  it("shows a subscription login only its usage limits, even with API billing allowed", () => {
    const ledger = ledgerFor();
    ledger.setSetting("usage.window.five_hour", JSON.stringify({ window: "five_hour", utilization: 0.5, resetsAt: NOW + 3_600_000, at: new Date(NOW - 60_000).toISOString() }));
    const texts = (allowApiBilling: boolean) => projectView({ name: "app", ledger, config: { ...DEFAULT_CONFIG, allowApiBilling }, login: "subscription", env: {} }, NOW).health.map((b) => b.text);
    expect(texts(false)).toEqual(["Open streams 0 of 4", "5-hour limit 50%", "Automatic pacing"]);
    expect(texts(true)).toEqual(["Open streams 0 of 4", "5-hour limit 50%", "Automatic pacing"]);
  });

  it("shows an API login only its budget badge, never the subscription's limits", () => {
    const ledger = ledgerFor();
    ledger.setSetting("usage.window.five_hour", JSON.stringify({ window: "five_hour", utilization: 0.5, resetsAt: NOW + 3_600_000, at: new Date(NOW - 60_000).toISOString() }));
    const texts = projectView({ name: "app", ledger, config: { ...DEFAULT_CONFIG, allowApiBilling: true }, login: "api", env: {} }, NOW).health.map((b) => b.text);
    expect(texts).toEqual(["Open streams 0 of 4", "API budget not set"]);
  });

  it("shows no budget badge when the login is unknown", () => {
    const texts = projectView({ name: "app", ledger: ledgerFor(), config: { ...DEFAULT_CONFIG, allowApiBilling: true }, env: {} }, NOW).health.map((b) => b.text);
    expect(texts).not.toContain("API budget not set");
  });

  it("shows API billing its spend this month against its budget (#142)", () => {
    const ledger = ledgerFor();
    ledger.addApiSpent(new Date(NOW).toISOString().slice(0, 7), 3.2);
    const config = { ...DEFAULT_CONFIG, allowApiBilling: true, apiBudget: { monthlyUsd: 20 } };
    expect(projectView({ name: "app", ledger, config, login: "api", env: {} }, NOW).health.map((b) => b.text)).toEqual(["Open streams 0 of 4", "API $3.20 of $20"]);
    // An API key variable in the environment bills the API even when the login is a subscription.
    expect(projectView({ name: "app", ledger, config, login: "subscription", env: { ANTHROPIC_API_KEY: "x" } }, NOW).health.map((b) => b.text)).toContain("API $3.20 of $20");
  });

  it("never shows a subscription the API badge, whatever the environment holds (#142)", () => {
    const ledger = ledgerFor();
    const texts = projectView({ name: "app", ledger, config: DEFAULT_CONFIG, login: "api", env: { ANTHROPIC_API_KEY: "x" } }, NOW).health.map((b) => b.text);
    expect(texts.some((t) => t.startsWith("API"))).toBe(false);
  });

  it("shows a budget stop as the API badge, not as a usage limit (#142)", () => {
    const ledger = ledgerFor();
    ledger.addApiSpent(new Date(NOW).toISOString().slice(0, 7), 12);
    const config = { ...DEFAULT_CONFIG, allowApiBilling: true, apiBudget: { monthlyUsd: 10 } };
    const supervisor: SupervisorLike = { state: "limited", status: () => ({ context: null, limit: { resumeAt: "2027-01-01T00:00:00.000Z", kind: "budget" } }) };
    const health = projectView({ name: "app", ledger, config, supervisor, login: "api", env: {} }, NOW).health;
    expect(health.map((b) => b.text)).toEqual(["Open streams 0 of 4", "API $12.00 of $10"]);
    expect(health.at(-1)!.tone).toBe("crit");
  });

  it("keeps gate warning counts, precision, recommendations and rework off the page (they stay in orchid status)", () => {
    const ledger = ledgerFor();
    ledger.addTask({ id: "T1", title: "Work" });
    raiseWarning(ledger, { rule: "comments", task: "T1", message: "Says what, not why.", fix: "Say why." });
    const v = projectView({ name: "app", ledger, config: DEFAULT_CONFIG }, NOW);
    const all = JSON.stringify(v);
    expect(all).not.toMatch(/Warnings:|precision|Recommendations|rework/i);
    expect(v.waiting).toEqual([]);
  });
});

describe("the browser tab's title (#432)", () => {
  /** A project as the page's server holds it, with an orchestrator. */
  const running = (name: string) => {
    const project = testProject(tempRepo());
    return { entry: { name }, project, supervisor: sup() } as unknown as RunningProject;
  };
  const title = (...projects: RunningProject[]) => buildView(projects, undefined, NOW).title;

  it("names Idle and Maintenance while they hold, beside the waiting count, and nothing while Orchid works", () => {
    const app = running("app");
    const { ledger } = app.project;
    expect(title(app)).toBe("app");
    enterIdle(ledger, "owner");
    expect(title(app)).toBe("app (Idle)");
    ledger.askQuestion({ text: "Which name?", options: ["a", "b"], recommend: "a", why: "x" });
    expect(title(app)).toBe("(1) app (Idle)");
    leaveIdle(ledger, "owner");
    enterIdle(ledger, ROADMAP_DONE);
    expect(title(app)).toBe("(1) app (Maintenance)");
    leaveIdle(ledger, "owner");
    expect(title(app)).toBe("(1) app");
  });

  it("with several projects, names a state only when all of them are in it", () => {
    const [one, two] = [running("one"), running("two")];
    enterIdle(one.project.ledger, "owner");
    expect(title(one, two)).toBe("orchid");
    enterIdle(two.project.ledger, "owner");
    expect(title(one, two)).toBe("orchid (Idle)");
    // One with no orchestrator here has no state of its own.
    expect(title(one, { ...running("watched"), supervisor: undefined })).toBe("orchid (Idle)");
  });

  it("says a config does not load, and offers no merge it can't tell is the owner's (#432)", () => {
    const app = running("app");
    const { ledger, paths } = app.project;
    const page = (config: object) => {
      writeFileSync(path.join(paths.root, "orchid.config.json"), JSON.stringify(config));
      const { projects, title: tab } = buildView([app], undefined, NOW);
      const { health, waiting, owner } = projects[0]!;
      return { tab, first: health[0]!, waiting: waiting.map((w) => w.title), owner };
    };
    ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
    ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
    // Its PRs land the work, so nothing waits on the owner, whether the config loads or not.
    const github = { github: { repo: "o/r" }, maxStreams: 8 };
    expect(page(github)).toMatchObject({ tab: "app", waiting: [], first: { text: "Context 10%" } });
    const broken = page({ ...github, contextThreshold: 5 });
    expect(broken).toMatchObject({ tab: "app", waiting: [], owner: page(github).owner });
    expect(broken.first).toEqual({ text: "Config does not load", tone: "crit", title: "orchid.config.json: contextThreshold must be between 0 and 1, got 5. Until it loads, this page shows default limits and billing, and lists no merges." });
    // The owner lands this one's streams, so a config that loads lists the merge.
    expect(page({})).toMatchObject({ tab: "(1) app", waiting: ["Merge Web?"], first: { text: "Context 10%" } });
  });
});

describe("dashboard queue line", () => {
  const job = (state: "running" | "waiting", task_id: string | null, wait_reason: string | null = null) => ({ state, task_id, wait_reason }) as JobRow;
  it("says what runs and how many wait", () => {
    expect(queueLine([])).toBe("Test queue: nothing running");
    expect(queueLine([job("running", "T9"), job("waiting", null)])).toBe("Test queue: 1 running (T9), 1 waiting");
    expect(queueLine([job("running", "T9"), job("waiting", null, "waiting for 1.8 GB free")])).toBe("Test queue: 1 running (T9), 1 waiting for 1.8 GB free");
    expect(queueLine([job("waiting", null, "waiting for 1.8 GB free"), job("waiting", null)])).toBe("Test queue: 0 running, 2 waiting");
  });
});
