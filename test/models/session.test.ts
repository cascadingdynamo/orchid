import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { modelLabel } from "../../src/models/label.js";
import { orchestratorModel, streamModel } from "../../src/models/record.js";
import { sessionModel } from "../../src/models/session.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempRepo, testProject } from "../helpers.js";

function setup(models?: unknown, extra: Record<string, unknown> = {}) {
  const repo = tempRepo();
  if (models !== undefined || Object.keys(extra).length) writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ ...(models !== undefined ? { models } : {}), ...extra }));
  const project = testProject(repo);
  const config: OrchidConfig = loadConfig(repo);
  return { repo, project, config, ledger: project.ledger };
}

/** A stream with a running implementer on a task, as `orchid agent register` leaves it. */
function worker(ledger: ReturnType<typeof setup>["ledger"], opts: { task?: string; risk?: "low" | "medium" | "high"; id?: string; kind?: string } = {}) {
  if (!ledger.getStream("s1")) ledger.addStream({ id: "s1", display_name: "Stream one", status: "open" });
  const task = opts.task ?? "T1";
  if (!ledger.getTask(task)) ledger.addTask({ id: task, title: "Do it", status: "running", stream_id: "s1", ...(opts.risk ? { risk: opts.risk } : {}) });
  return ledger.registerAgent({ role: "worker", id: opts.id ?? "w1", task_id: task, stream_id: "s1", status: "running", kind: opts.kind ?? "implementer" });
}

const start = (runner: FakeSessionRunner, model: ReturnType<typeof sessionModel>, id: string) =>
  runner.start({ cwd: "/r", sessionId: id, systemPromptAppend: "", firstMessage: "go", env: {}, ...model });

describe("sessionModel: choosing and recording (#256)", () => {
  it("unset config: today's model, recorded with its reason and what Claude Code ran", () => {
    const { project, ledger } = setup();
    const m = sessionModel(project, DEFAULT_CONFIG, { session: "o1", role: "orchestrator" });
    expect(m.model).toBeUndefined();
    expect(m.fallbackModel).toBeUndefined();
    start(new FakeSessionRunner(), m, "o1").close();
    expect(ledger.getSession("o1")).toMatchObject({ model: "claude-default-1", model_reason: "Claude Code's default", role: "orchestrator" });
    const ev = ledger.listEvents({ kind: "model.selected" }).at(-1)!;
    expect(ev.payload).toMatchObject({ session: "o1", role: "orchestrator", model: null, tier: null, reason: "Claude Code's default" });
  });

  it("unset config with a model setting asks for exactly that model", () => {
    const { project } = setup();
    expect(sessionModel(project, { ...DEFAULT_CONFIG, model: "claude-opus-5" }, { session: "o1", role: "orchestrator" }).model).toBe("claude-opus-5");
  });

  it("records a worker's role, agent and task on its session, and the model on the task row", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "small" } });
    worker(ledger);
    const m = sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" });
    expect(m.model).toBe("haiku");
    start(new FakeSessionRunner(), m, "w-s1").close();
    expect(ledger.getSession("w-s1")).toMatchObject({ model: "haiku", model_reason: "owner override (implementer: small)", role: "implementer", agent_id: "w1", task_id: "T1" });
    expect(ledger.getTask("T1")).toMatchObject({ model: "haiku", model_reason: "owner override (implementer: small)" });
    expect(ledger.listEvents({ kind: "model.selected" }).at(-1)!.payload).toMatchObject({ role: "implementer", agent: "w1", task: "T1", stream: "s1", tier: "small" });
  });

  it("reads a worker's role from its type", () => {
    const { project, config, ledger } = setup({});
    worker(ledger, { id: "r1", kind: "reviewer" });
    sessionModel(project, config, { session: "r-s", agent: "r1", workerType: "orchid:verifier" });
    expect(ledger.getSession("r-s")!.role).toBe("verifier");
    sessionModel(project, config, { session: "r-s2", agent: "r1", workerType: "orchid:something-else" });
    expect(ledger.getSession("r-s2")!.role).toBe("reviewer");
  });

  it("enforces the floor on high-risk work even when the role asks for less", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "small" } });
    worker(ledger, { risk: "high" });
    const m = sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" });
    expect(m.model).toBe("opus");
    expect(ledger.getSession("w-s1")!.model_reason).toBe("owner override (implementer: small); raised to the floor for high-risk work (strong)");
  });

  it("enforces the floor on work in a critical area, by the files the plan names", () => {
    const { repo, project, ledger } = setup();
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs/doc-map.json"), JSON.stringify({ areas: [{ name: "release", code: ["src/release/**"], docs: [], review: "before-merge" }, { name: "sandbox", code: ["src/sandbox/**"], docs: [] }] }));
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: { roles: { implementer: "small" }, criticalAreas: ["sandbox"] } }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "map");
    // The map is read at the base Orchid last verified with the forge (#294).
    ledger.setSetting("base.verified", git(repo, "rev-parse", "HEAD"));
    const config = loadConfig(repo);
    worker(ledger);
    mkdirSync(path.join(project.paths.dir, "plans"), { recursive: true });
    writeFileSync(path.join(project.paths.dir, "plans", "T1.md"), "## Files\n- `src/release/tag.ts`\n");
    expect(sessionModel(project, config, { session: "a", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    expect(ledger.getSession("a")!.model_reason).toMatch(/floor for release work/);
    writeFileSync(path.join(project.paths.dir, "plans", "T1.md"), "## Files\n- `src/sandbox/run.ts`\n");
    sessionModel(project, config, { session: "b", agent: "w1", workerType: "orchid:implementer" });
    expect(ledger.getSession("b")!.model_reason).toMatch(/floor for sandbox work/);
    writeFileSync(path.join(project.paths.dir, "plans", "T1.md"), "## Files\n- `src/other.ts`\n");
    expect(sessionModel(project, config, { session: "c", agent: "w1", workerType: "orchid:implementer" }).model).toBe("haiku");
  });

  it("enforces the floor by what the stream's branch already changed", () => {
    const { repo, project, ledger } = setup();
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs/doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/**"], docs: [], review: "before-merge" }] }));
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: { roles: { implementer: "standard" } } }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "map");
    git(repo, "checkout", "-qb", "feat/s1");
    mkdirSync(path.join(repo, "src/authority"), { recursive: true });
    writeFileSync(path.join(repo, "src/authority/x.ts"), "export {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "x");
    git(repo, "checkout", "-q", "main");
    ledger.setSetting("base.verified", git(repo, "rev-parse", "main"));
    const config = loadConfig(repo);
    worker(ledger);
    ledger.updateStream("s1", { branch: "feat/s1" });
    expect(sessionModel(project, config, { session: "a", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    expect(ledger.getSession("a")!.model_reason).toMatch(/floor for authority work/);
  });

  it("reads the doc map at the verified base, so an edit to the working tree's map can't lower a worker's model (#294)", () => {
    const { repo, project, ledger } = setup();
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs/doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/**"], docs: [], review: "before-merge" }] }));
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: { roles: { implementer: "small" } } }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "map");
    ledger.setSetting("base.verified", git(repo, "rev-parse", "HEAD"));
    const config = loadConfig(repo);
    worker(ledger);
    mkdirSync(path.join(project.paths.dir, "plans"), { recursive: true });
    writeFileSync(path.join(project.paths.dir, "plans", "T1.md"), "## Files\n- `src/authority/x.ts`\n");
    // The orchestrator drops the area's review, or the area, from the main checkout's map.
    writeFileSync(path.join(repo, "docs/doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/**"], docs: [] }] }));
    expect(sessionModel(project, config, { session: "a", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    expect(ledger.getSession("a")!.model_reason).toMatch(/floor for authority work/);
    writeFileSync(path.join(repo, "docs/doc-map.json"), "{ not json");
    expect(sessionModel(project, config, { session: "b", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    expect(ledger.getSession("b")!.model_reason).toMatch(/floor for authority work/);
  });

  it("work that names files, with no base verified yet, starts at the floor: its areas are unknown (#294)", () => {
    const { repo, project, ledger } = setup();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: { roles: { implementer: "small" } } }));
    const config = loadConfig(repo);
    worker(ledger);
    mkdirSync(path.join(project.paths.dir, "plans"), { recursive: true });
    writeFileSync(path.join(project.paths.dir, "plans", "T1.md"), "## Files\n- `src/other.ts`\n");
    expect(sessionModel(project, config, { session: "a", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    expect(ledger.getSession("a")!.model_reason).toMatch(/critical areas unknown/);
  });

  it("a blind reviewer always gets the floor", () => {
    const { project, config, ledger } = setup({ roles: { "blind-reviewer": "small" } });
    worker(ledger, { id: "b1", kind: "reviewer" });
    expect(sessionModel(project, config, { session: "b", agent: "b1", workerType: "orchid:blind-reviewer" }).model).toBe("opus");
  });
});

describe("the optional top tier falls back with the work's state kept (#256)", () => {
  it("asks for the top tier with the next tier as Claude Code's fallback", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "top" }, allowTop: true });
    worker(ledger);
    const m = sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" });
    expect(m).toMatchObject({ model: "fable", fallbackModel: "opus" });
  });

  it("a decline keeps the same session, agent, task and stream; the work goes on and later starts on the next tier", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "top" }, allowTop: true });
    worker(ledger);
    const runner = new FakeSessionRunner();
    const s = start(runner, sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" }), "w-s1");
    s.decline("fable", "claude-opus-4-8", "cyber");
    // Same session row, same work: only its model moved.
    expect(ledger.getSession("w-s1")).toMatchObject({ model: "claude-opus-4-8", role: "implementer", agent_id: "w1", task_id: "T1" });
    expect(ledger.getSession("w-s1")!.model_reason).toBe("owner override (implementer: top); fable declined (cyber); continued on claude-opus-4-8");
    expect(ledger.getAgent("w1")).toMatchObject({ status: "running", task_id: "T1", stream_id: "s1" });
    expect(ledger.getTask("T1")).toMatchObject({ status: "running", model: "claude-opus-4-8" });
    expect(ledger.listEvents({ kind: "model.fallback" }).map((e) => e.payload)).toEqual([{ session: "w-s1", role: "implementer", agent: "w1", task: "T1", stream: "s1", from: "fable", to: "claude-opus-4-8", category: "cyber", tier: "top", next: "opus" }]);
    s.close();
    // The next session for the task starts on the next tier, without a retry or a question.
    const next = sessionModel(project, config, { session: "w-s2", agent: "w1", workerType: "orchid:implementer" });
    expect(next).toMatchObject({ model: "opus" });
    expect(next.fallbackModel).toBeUndefined();
    expect(ledger.getSession("w-s2")!.model_reason).toMatch(/top tier declined this work before, so strong/);
    expect(ledger.listQuestions("open")).toEqual([]);
  });

  it("a decline that ended the turn records it, and the next start goes to the next tier", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "top" }, allowTop: true });
    worker(ledger);
    const s = start(new FakeSessionRunner(), sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" }), "w-s1");
    s.decline("fable");
    expect(ledger.getSession("w-s1")!.model).toBe("fable");
    expect(ledger.listEvents({ kind: "model.fallback" }).at(-1)!.payload).toMatchObject({ from: "fable", to: null });
    s.close();
    expect(sessionModel(project, config, { session: "w-s2", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
  });

  it("a decline is remembered for 7 days, then the work tries the top tier again", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "top" }, allowTop: true });
    worker(ledger);
    const s = start(new FakeSessionRunner(), sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" }), "w-s1");
    s.decline("fable", "claude-opus-4-8");
    s.close();
    expect(sessionModel(project, config, { session: "w-s2", agent: "w1", workerType: "orchid:implementer" }).model).toBe("opus");
    ledger.setSetting("models.declined:T1", new Date(Date.now() - 8 * 24 * 3600_000).toISOString());
    expect(sessionModel(project, config, { session: "w-s3", agent: "w1", workerType: "orchid:implementer" }).model).toBe("fable");
  });

  it("a decline on a tier below the top marks nothing for later", () => {
    const { project, config, ledger } = setup({ allowTop: true });
    worker(ledger);
    const s = start(new FakeSessionRunner(), sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" }), "w-s1");
    s.decline("sonnet", "claude-sonnet-5");
    s.close();
    expect(ledger.getSetting("models.declined:T1")).toBeUndefined();
  });
});

describe("the model shown per stream, and a change noted once (#256)", () => {
  it("shows the editor's session model; a subagent editor shows none, so rows don't repeat the orchestrator's", () => {
    const { project, config, ledger } = setup({});
    start(new FakeSessionRunner(), sessionModel(project, config, { session: "o1", role: "orchestrator" }), "o1").close();
    expect(orchestratorModel(ledger)).toEqual({ model: "opus", reason: "role default (orchestrator: strong)", why: "the orchestrator default" });
    worker(ledger);
    expect(streamModel(ledger, "s1")).toBeUndefined();
    start(new FakeSessionRunner(), sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" }), "w-s1").close();
    expect(streamModel(ledger, "s1")).toEqual({ model: "sonnet", reason: "role default (implementer: standard)", why: "the implementer default" });
    ledger.updateAgent("w1", { status: "done" });
    expect(streamModel(ledger, "s1")).toBeUndefined();
  });

  it("notes a stream's change of model once, and never its first model or a repeat", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "standard" } });
    worker(ledger, { task: "T1", id: "w1" });
    const runner = new FakeSessionRunner();
    start(runner, sessionModel(project, config, { session: "a", agent: "w1", workerType: "orchid:implementer" }), "a").close();
    ledger.updateAgent("w1", { status: "done" });
    worker(ledger, { task: "T2", id: "w2" });
    start(runner, sessionModel(project, config, { session: "b", agent: "w2", workerType: "orchid:implementer" }), "b").close();
    expect(ledger.listEvents({ kind: "model.changed" })).toEqual([]);
    ledger.updateAgent("w2", { status: "done" });
    worker(ledger, { task: "T3", id: "w3", risk: "high" });
    start(runner, sessionModel(project, config, { session: "c", agent: "w3", workerType: "orchid:implementer" }), "c").close();
    const changed = ledger.listEvents({ kind: "model.changed" });
    expect(changed.map((e) => e.payload)).toEqual([{ stream: "s1", from: "sonnet", to: "opus", reason: "owner override (implementer: standard); raised to the floor for high-risk work (strong)", why: "raised for high-risk work", session: "c" }]);
  });

  it("notes only the implementer's changes: other roles' sessions in the stream are not the board's model", () => {
    const { project, config, ledger } = setup({ roles: { implementer: "standard", verifier: "small" } });
    worker(ledger, { task: "T1", id: "w1" });
    worker(ledger, { task: "T1", id: "v1", kind: "reviewer" });
    const runner = new FakeSessionRunner();
    const run = (id: string, agent: string, type: string) => start(runner, sessionModel(project, config, { session: id, agent, workerType: type }), id).close();
    run("i1", "w1", "orchid:implementer");
    run("v1", "v1", "orchid:verifier");
    run("i2", "w1", "orchid:implementer");
    run("v2", "v1", "orchid:verifier");
    expect(ledger.listEvents({ kind: "model.changed" })).toEqual([]);
    expect(streamModel(ledger, "s1")!.model).toBe("sonnet");
    // The implementer's own change is still noted, once.
    ledger.updateTask("T1", { risk: "high" });
    run("i3", "w1", "orchid:implementer");
    run("v3", "v1", "orchid:verifier");
    expect(ledger.listEvents({ kind: "model.changed" }).map((e) => e.payload)).toMatchObject([{ from: "sonnet", to: "opus", why: "raised for high-risk work" }]);
  });
});

describe("modelLabel", () => {
  it("names models briefly for a badge", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-sonnet-5")).toBe("Sonnet 5");
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelLabel("us.anthropic.claude-opus-4-8-v1:0")).toBe("Opus 4.8");
    expect(modelLabel("claude-opus-4-8[1m]")).toBe("Opus 4.8");
    expect(modelLabel("opus")).toBe("Opus");
    expect(modelLabel("fable")).toBe("Fable");
    expect(modelLabel("some-very-long-local-model-name")).toBe("some-very-long-lo…");
  });
});

describe("worker session rows are not the orchestrator's (#256 review)", () => {
  it("openSessions lists only orchestrator sessions, so a /clear or a restart never ends a worker's", () => {
    const { project, config, ledger } = setup({});
    ledger.startSession("o1", "startup");
    worker(ledger);
    sessionModel(project, config, { session: "w-s1", agent: "w1", workerType: "orchid:implementer" });
    ledger.startSession("w-s1", "startup");
    sessionModel(project, config, { session: "o2", role: "orchestrator" });
    ledger.startSession("o2", "startup");
    expect(ledger.openSessions().map((s) => s.id).sort()).toEqual(["o1", "o2"]);
  });
});
