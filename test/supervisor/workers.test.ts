import { holdWorkers } from "../../src/process/mac-worker-orphans.js";
import { stopSessionOrphans } from "../../src/process/session-orphans.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionCacheDir, worktreesRoot } from "../../src/authority/index.js";
import { tmpFits, workerTmpDir } from "../../src/authority/worker-tmp.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { callDaemon, serveAgents, SOCKET_VAR, type CallIdentity } from "../../src/daemon/rpc.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { sdkOptions } from "../../src/supervisor/sdk.js";
import { agentEnded, WorkerPool, workerType, workerTypes, type WorkerEnd } from "../../src/supervisor/workers.js";
import { failedAttempts, handoffPath } from "../../src/streams/heal.js";
import { fixDoneWhen, SYNC_DONE_WHEN } from "../../src/ledger/selfcheck.js";
import { syncMadeKey } from "../../src/ledger/task-ids.js";
import { setSkillOverride } from "../../src/skills/manage.js";
import { bindReviewer, claimReviewerSession } from "../../src/streams/blind-review.js";
import { legacyStream, onCleanup, tempRepo, testProject, writeGitFile } from "../helpers.js";

const PLUGIN = path.resolve("plugin");

function setup(config: Partial<OrchidConfig> = {}) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner();
  const place = (name: string) => {
    const dir = path.join(worktreesRoot(repo), name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const ended: WorkerEnd[] = [];
  const seen: CallIdentity[] = [];
  const pool = new WorkerPool({
    project,
    config: { ...DEFAULT_CONFIG, ...config },
    runner,
    pluginDir: () => PLUGIN,
    serve: (socket, bound) => serveAgents(socket, async (call) => (seen.push(call.identity), 0), { bound }),
    hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    ended: (e) => ended.push(e),
  });
  onCleanup(() => pool.stopAll().then(() => undefined));
  const ledger = project.ledger;
  ledger.addTask({ id: "T1", title: "one", status: "running" });
  const a = ledger.registerAgent({ id: "wa", role: "worker", task_id: "T1", worktree_path: place("a"), status: "queued" });
  const b = ledger.registerAgent({ id: "wb", role: "worker", kind: "reviewer", worktree_path: place("b"), status: "queued" });
  return { repo, project, ledger, runner, pool, ended, seen, a, b, place };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("worker types (#106)", () => {
  it("are the plugin's agents, with their brief and tool list", () => {
    const types = workerTypes(PLUGIN).map((t) => t.type);
    expect(types).toEqual(expect.arrayContaining(["orchid:implementer", "orchid:reviewer", "orchid:verifier", "orchid:blind-reviewer", "orchid:diagnoser"]));
    const reviewer = workerType(PLUGIN, "orchid:reviewer")!;
    expect(reviewer.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
    expect(reviewer.brief).toMatch(/^You review an Orchid task's change/);
    expect(workerType(PLUGIN, "orchid:implementer")!.tools).toBeUndefined();
    expect(workerType(PLUGIN, "general-purpose")).toBeUndefined();
  });
});

describe("the worker pool (#106)", () => {
  it("starts a worker in a session of its own: its place, its sandbox, its socket, its identity", async () => {
    const t = setup();
    const info = await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    const s = t.runner.current!;
    expect(s.options.cwd).toBe(t.a.worktree_path);
    expect(s.options.firstMessage).toBe("Do T1.");
    expect(info.sandbox).toBe("sandboxed");
    expect(s.options.systemPromptAppend).toContain("You are Orchid worker wa");
    expect(s.options.systemPromptAppend).toContain("You are an Orchid implementer");
    // The worker's own sandbox: its place, never the other worker's.
    const fs = s.options.sandbox!.filesystem;
    expect(fs.allowWrite).toContain(t.a.worktree_path);
    expect(fs.allowWrite).not.toContain(t.b.worktree_path);
    expect(fs.denyWrite).toContain(t.b.worktree_path);
    expect(fs.allowWrite).toContain(sessionCacheDir(t.repo, "wa"));
    expect(s.options.sandbox!.network.allowUnixSockets).toEqual([info.socket]);
    expect(s.options.env).toMatchObject({ ORCHID_ROLE: "worker", ORCHID_AGENT_ID: "wa", ORCHID_TASK_ID: "T1", ORCHID_SESSION_ID: info.session, [SOCKET_VAR]: info.socket, TMPDIR: workerTmpDir(t.repo, "wa") });
    expect(existsSync(workerTmpDir(t.repo, "wa"))).toBe(true);
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "running", session_id: info.session });
    expect(t.pool.list().map((w) => w.agent)).toEqual(["wa"]);
  });

  it("keeps the plan path and both sets of approved outcomes in the system prompt across compaction", async () => {
    const t = setup();
    // A path separator on Windows and a literal backslash elsewhere. Both need JSON quoting.
    const file = path.join(t.project.paths.dir, "plans", "draft\\T1.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "## Done when\n- rows export as CSV\n## Acceptance criteria\n- AC1: commas are quoted\n");
    t.ledger.updateTask("T1", { plan_path: file });
    fixDoneWhen(t.ledger, t.ledger.getTask("T1")!, true);
    writeFileSync(file, "## Done when\n- edited after ready\n");
    t.runner.script = () => new Promise(() => {});
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    const s = t.runner.current!;
    const prompt = s.options.systemPromptAppend;
    expect(prompt).toContain(JSON.stringify(file));
    expect(prompt).toContain("rows export as CSV");
    expect(prompt).toContain("AC1: commas are quoted");
    expect(prompt).not.toContain("edited after ready");
    s.emit({ type: "compacted", trigger: "auto", preTokens: 150_000 });
    await settle();
    expect(sdkOptions(t.runner.current!.options).systemPrompt).toMatchObject({ type: "preset", append: prompt });
    // A verifier of the same task gets an independent brief.
    t.ledger.registerAgent({ id: "wc", role: "worker", kind: "reviewer", task_id: "T1", worktree_path: t.place("c"), status: "queued" });
    await t.pool.start({ agent: "wc", type: "orchid:verifier", prompt: "Check T1." });
    expect(t.runner.current!.options.systemPromptAppend).not.toContain(JSON.stringify(file));
    expect(t.runner.current!.options.systemPromptAppend).not.toContain("AC1: commas are quoted");
  });

  it("briefs the worker on Orchid's own merge-main task with its built-in Done when line and its self-check step, beside an ordinary task with neither (#638)", async () => {
    const t = setup({ release: { ...DEFAULT_CONFIG.release, checks: ["npm test"] } });
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    expect(t.runner.current!.options.systemPromptAppend).not.toContain(SYNC_DONE_WHEN);
    await t.pool.stop("wa");
    // As Orchid makes it (src/streams/merge.ts mainFirst), with its note.
    t.ledger.addTask({ id: "s-sync-0123456789ab", title: "Merge main (0123456) into s and run its checks again", status: "running" });
    t.ledger.setSetting(syncMadeKey("s-sync-0123456789ab"), "{}");
    t.ledger.registerAgent({ id: "wc", role: "worker", task_id: "s-sync-0123456789ab", worktree_path: t.place("c"), status: "queued" });
    await t.pool.start({ agent: "wc", type: "orchid:implementer", prompt: "Merge main in." });
    const brief = t.runner.current!.options.systemPromptAppend!;
    expect(brief).toContain(`Its one Done when line is built in: "${SYNC_DONE_WHEN}"`);
    expect(brief).toContain("orchid run test --task s-sync-0123456789ab -- npm test");
    expect(brief).toContain("If you resolved a conflict or changed anything else, record the self-check yourself");
    expect(brief).toContain("orchid task selfcheck s-sync-0123456789ab --file -");
  });

  it("serves the worker's socket as that worker, whatever a call claims, and only while its session runs", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    const info = await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    for (const claimed of [{ role: "orchestrator" }, { role: "worker", agent: "wb", session: "other" }]) {
      const code = await callDaemon(info.socket!, { argv: ["status"], cwd: t.repo, identity: claimed }, { out: () => {}, err: () => {}, stdin: async () => "" });
      expect(code).toBe(0);
    }
    expect(t.seen).toEqual([
      { role: "worker", session: info.session, agent: "wa", task: "T1" },
      { role: "worker", session: info.session, agent: "wa", task: "T1" },
    ]);
    await t.pool.stop("wa");
    const after = await callDaemon(info.socket!, { argv: ["status"], cwd: t.repo, identity: { role: "orchestrator" } }, { out: () => {}, err: () => {}, stdin: async () => "" });
    expect(after).not.toBe(0);
  });

  it("starts a worker on its role's model and records why; unset keeps the model setting (#256)", async () => {
    const models = { tiers: { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" }, roles: { reviewer: "small" as const }, floor: "strong" as const, criticalAreas: [], allowTop: false };
    const t = setup({ models });
    const info = await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    const s = t.runner.current!;
    expect(s.options.model).toBe("sonnet");
    expect(t.ledger.getSession(info.session)).toMatchObject({ model: "sonnet", model_reason: "role default (implementer: standard)", role: "implementer", agent_id: "wa", task_id: "T1" });
    // Its subagents are held to its model too, through the one session environment.
    expect(s.options.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
    const r = await t.pool.start({ agent: "wb", type: "orchid:reviewer", prompt: "Review." });
    expect(t.runner.current!.options.model).toBe("haiku");
    expect(t.ledger.getSession(r.session)).toMatchObject({ role: "reviewer", model_reason: "owner override (reviewer: small)" });

    const plain = setup({ model: "claude-opus-5" });
    await plain.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    expect(plain.runner.current!.options.model).toBe("claude-opus-5");
    expect(plain.runner.current!.options.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBeUndefined();
  });

  it("gives a reviewer type only its tools", async () => {
    const t = setup();
    await t.pool.start({ agent: "wb", type: "orchid:reviewer", prompt: "Review." });
    expect(t.runner.current!.options.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
  });

  it("ends the agent with its session: done, the task to verifying, the handoff, and the result for the orchestrator", async () => {
    const t = setup();
    t.runner.script = (_m, s) => {
      // Its brief's last step: it reports itself done (#500).
      t.ledger.updateAgent("wa", { status: "done" }, "wa");
      s.emit({ type: "text", text: "T1 built on its branch; tests pass." });
    };
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    await settle();
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "done", last_summary: "T1 built on its branch; tests pass." });
    expect(t.ledger.getTask("T1")!.status).toBe("verifying");
    expect(t.ended).toHaveLength(1);
    expect(t.ended[0]).toMatchObject({ ok: true, type: "orchid:implementer", text: "T1 built on its branch; tests pass." });
    expect(t.runner.current!.closed).toBe(true);
    expect(t.pool.list()).toEqual([]);
  });

  it("a report stands when only the closing words were lost to an API error: the orchestrator hears it, and the task moves on (#605)", async () => {
    const t = setup();
    for (const [agent, type] of [["wa", "orchid:implementer"], ["wb", "orchid:reviewer"]] as const) {
      t.runner.script = (_m, s) => {
        t.ledger.updateAgent(agent, { status: "done", last_summary: "Reported." }, agent);
        s.emit({ type: "text", text: "API Error: 529" });
        s.endTurn(false, "API Error: 529");
      };
      await t.pool.start({ agent, type, prompt: "Go." });
      await settle();
      expect(t.ledger.getAgent(agent)!.status).toBe("done");
    }
    expect(t.ended).toMatchObject([{ ok: true, text: "Reported." }, { ok: true, text: "Reported." }]);
    expect(t.ledger.getTask("T1")!.status).toBe("verifying");
  });

  it("counts an implementer that ended without reporting as a failed attempt, and sends its task to no check (#500)", async () => {
    const t = setup();
    // Its commands could not run, so it never reported; its turn still ended "ok".
    t.runner.script = (_m, s) => s.emit({ type: "text", text: "I could not run anything." });
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    await settle();
    expect(t.ledger.getAgent("wa")!.status).toBe("failed");
    expect(t.ledger.getAgent("wa")!.last_summary).toMatch(/ended without reporting: no `orchid agent update wa --status done`/);
    expect(t.ledger.getTask("T1")!.status).toBe("running");
    expect(failedAttempts(t.ledger, "T1").map((a) => a.id)).toEqual(["wa"]);
    expect(t.ended[0]).toMatchObject({ ok: false });
  });

  it("takes a report of blocked, or a wait on its own question, as a report: not a failed attempt (#500 review)", async () => {
    const t = setup();
    t.runner.script = (_m, s) => {
      t.ledger.updateAgent("wa", { status: "blocked", last_summary: "needs the API key" }, "wa");
      s.emit({ type: "text", text: "Blocked." });
    };
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    await settle();
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    t.ledger.updateTask("T1", { status: "running" });
    t.ledger.registerAgent({ id: "wq", role: "worker", task_id: "T1", worktree_path: t.place("q"), status: "queued" });
    t.runner.script = (_m, s) => {
      t.ledger.askQuestion({ text: "Which date format?", agent_id: "wq", recommend: "ISO", options: ["ISO", "US"], why: "Test reason." });
      s.emit({ type: "text", text: "Waiting for the owner." });
    };
    await t.pool.start({ agent: "wq", type: "orchid:implementer", prompt: "Do T1." });
    await settle();
    expect(t.ledger.getAgent("wq")!.status).not.toBe("failed");
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
  });

  it("keeps the old rule for other types: a reviewer's end sends its task on as before (#500 review)", async () => {
    const t = setup();
    t.ledger.updateAgent("wb", { task_id: "T1" });
    t.runner.script = (_m, s) => s.emit({ type: "text", text: "Looked." });
    await t.pool.start({ agent: "wb", type: "orchid:reviewer", prompt: "Review." });
    await settle();
    expect(t.ledger.getAgent("wb")!.status).toBe("done");
    expect(t.ledger.getTask("T1")!.status).toBe("verifying");
  });

  it("sends a task to be checked only when its worker reported done (#500)", () => {
    const t = setup();
    agentEnded(t.project, t.ledger.getAgent("wa")!, { summary: "ended", implementer: true }, "hook");
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    t.ledger.updateTask("T1", { status: "running" });
    t.ledger.registerAgent({ id: "wc", role: "worker", task_id: "T1", worktree_path: t.place("c"), status: "running" });
    t.ledger.updateAgent("wc", { status: "done" }, "wc");
    agentEnded(t.project, t.ledger.getAgent("wc")!, { summary: "built", implementer: true }, "hook");
    expect(t.ledger.getTask("T1")!.status).toBe("verifying");
  });

  it("marks a worker whose session fails as failed, and leaves its task where it was", async () => {
    const t = setup();
    t.runner.script = (_m, s) => s.crash("process exited with code 1");
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    await settle();
    expect(t.ledger.getAgent("wa")!.status).toBe("failed");
    expect(t.ledger.getAgent("wa")!.last_summary).toContain("process exited with code 1");
    expect(t.ledger.getTask("T1")!.status).toBe("running");
    expect(t.ended[0]).toMatchObject({ ok: false, error: "process exited with code 1" });
  });

  it("gives a worker a temp folder the sandbox's sockets fit in, kept while it runs and through a restart, removed when it ends (#498)", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    const start = () => t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." }).then(() => t.runner.current!.options.env.TMPDIR!);
    const tmp = await start();
    expect(tmpFits(tmp)).toBe(true);
    expect(existsSync(tmp)).toBe(true);
    // A stop and a start at once: the old session's end never removes the folder the new one made.
    const stopping = t.pool.stop("wa");
    const again = await start();
    await stopping;
    expect(again).toBe(tmp);
    expect(existsSync(tmp)).toBe(true);
    await t.pool.stopAll();
    // In the agent cache it stays, as before; in Orchid's per-user folder it goes.
    expect(existsSync(tmp)).toBe(tmp.startsWith(sessionCacheDir(t.repo, "wa")));
  });

  it("stops sessions for Orchid's own reasons without ending their agents", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do T1." });
    await t.pool.start({ agent: "wb", type: "orchid:reviewer", prompt: "Review." });
    expect(await t.pool.stopAll()).toEqual(["wa", "wb"]);
    await settle();
    expect(t.runner.sessions.every((s) => s.closed)).toBe(true);
    expect(t.ledger.getAgent("wa")!.status).toBe("running");
    expect(t.ended).toEqual([]);
  });

  it("refuses a second session for one agent, an unknown type, and a place Orchid did not make", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    await expect(t.pool.start({ agent: "wa", type: "general-purpose", prompt: "x" })).rejects.toThrow(/No worker type general-purpose\. Types: .*orchid:implementer/);
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await expect(t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/already runs in a session of its own/);
    t.ledger.registerAgent({ id: "wc", role: "worker", worktree_path: t.repo, status: "queued" });
    await expect(t.pool.start({ agent: "wc", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/not a place Orchid made/);
    t.ledger.registerAgent({ id: "wd", role: "worker", worktree_path: path.join(worktreesRoot(t.repo), ".orchestrator"), status: "queued" });
    mkdirSync(path.join(worktreesRoot(t.repo), ".orchestrator"), { recursive: true });
    await expect(t.pool.start({ agent: "wd", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/not a place Orchid made/);
    t.ledger.registerAgent({ id: "we", role: "worker", status: "queued" });
    await expect(t.pool.start({ agent: "we", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/has no worktree/);
    expect(t.ledger.getAgent("wc")).toMatchObject({ status: "queued", session_id: null });
  });

  it("refuses a row whose id is not a name, so it never becomes a path in the sandbox", async () => {
    const t = setup();
    // As a row from before ids were checked would be.
    t.ledger.db.prepare("INSERT INTO agents (id, role, worktree_path, status, started_at, updated_at, kind) VALUES (?, 'worker', ?, 'queued', 'x', 'x', 'implementer')").run("../../..", t.place("c"));
    await expect(t.pool.start({ agent: "../../..", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/is not a name/);
    expect(t.runner.sessions).toHaveLength(0);
  });

  it.skipIf(process.platform !== "darwin")("holds the old worktree after a failed macOS folder lookup until a successful sweep", async () => {
    const t = setup();
    const windows = [{ place: realpathSync(t.a.worktree_path!), from: Date.now() - 10000, until: Date.now() }];
    const sweep = (fails: boolean) => stopSessionOrphans([{ session: "old", keyHash: "none" }], {
      table: () => [],
      windows,
      folders: () => {
        if (fails) throw new Error("timed out");
        return new Map();
      },
    });
    const failed = await sweep(true);
    expect(failed?.incomplete).toContain("lsof");
    holdWorkers(t.ledger, windows, failed?.matches);
    const req = { agent: "wa", type: "orchid:implementer", prompt: "x" };
    await expect(t.pool.start(req)).rejects.toThrow(/could not check for leftover processes/);
    expect(t.runner.sessions).toHaveLength(0);
    holdWorkers(t.ledger, windows, (await sweep(false))?.matches);
    await t.pool.start(req);
    expect(t.runner.current!.options.cwd).toBe(t.a.worktree_path);
  });

  it("runs one agent per place: a reviewer pointed at a running worker's clone waits", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    t.ledger.registerAgent({ id: "wr", role: "worker", kind: "reviewer", worktree_path: t.a.worktree_path!, status: "queued" });
    await expect(t.pool.start({ agent: "wr", type: "orchid:reviewer", prompt: "x" })).rejects.toThrow(/wa is running in .*One agent works in a place at a time/);
    expect(t.ledger.getAgent("wr")).toMatchObject({ status: "queued", session_id: null });
    await t.pool.stop("wa");
    t.ledger.updateAgent("wa", { status: "done" });
    await t.pool.start({ agent: "wr", type: "orchid:reviewer", prompt: "x" });
  });

  it("marks the row running before its first wait, so another editor or a second start sees it", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pool = new WorkerPool({
      project: t.project,
      config: DEFAULT_CONFIG,
      runner: t.runner,
      pluginDir: () => PLUGIN,
      serve: async (socket, bound) => (await gate, serveAgents(socket, async () => 0, { bound })),
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(() => pool.stopAll().then(() => undefined));
    t.ledger.registerAgent({ id: "wr", role: "worker", kind: "reviewer", worktree_path: t.a.worktree_path!, status: "queued" });
    const first = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    expect(t.ledger.getAgent("wa")!.status).toBe("running");
    await expect(pool.start({ agent: "wr", type: "orchid:reviewer", prompt: "x" })).rejects.toThrow(/wa is running/);
    release();
    await first;
    expect(t.runner.sessions).toHaveLength(1);
  });

  it("says when a worker runs without an operating system sandbox (restricted mode)", async () => {
    const t = setup({ agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false } });
    t.runner.support = { supported: false, missing: [], reason: "no sandbox here" };
    t.runner.script = () => new Promise(() => {});
    execFileSync("git", ["init", "-q"], { cwd: t.a.worktree_path! });
    expect((await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).sandbox).toBe("restricted");
    // No sandbox, so no placeholders: whatever the worker makes is its own work (#601).
    writeFileSync(path.join(t.a.worktree_path!, ".bashrc"), "work");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: t.a.worktree_path!, encoding: "utf8" })).toContain("?? .bashrc\n");
    expect(t.ledger.listEvents({ kind: "worker.started" })[0]!.payload).toMatchObject({ agent: "wa", sandbox: "restricted" });
  });

  it("logs every refusal as worker.refused with its reason: a missing sandbox, a bad id, a busy place", async () => {
    const t = setup();
    t.runner.support = { supported: false, missing: ["bwrap"], reason: "no sandbox here" };
    await expect(t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/^the sandbox|no sandbox|bwrap/);
    t.runner.support = { supported: true, missing: [] };
    t.ledger.db.prepare("INSERT INTO agents (id, role, worktree_path, status, started_at, updated_at, kind) VALUES (?, 'worker', ?, 'queued', 'x', 'x', 'implementer')").run("../x", t.place("c"));
    await expect(t.pool.start({ agent: "../x", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/is not a name/);
    t.runner.script = () => new Promise(() => {});
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    t.ledger.registerAgent({ id: "wr", role: "worker", kind: "reviewer", worktree_path: t.a.worktree_path!, status: "queued" });
    await expect(t.pool.start({ agent: "wr", type: "orchid:reviewer", prompt: "x" })).rejects.toThrow(/wa is running/);
    const refused = t.ledger.listEvents({ kind: "worker.refused" }).map((e) => e.payload as { agent: string; reason: string; place?: string });
    expect(refused).toHaveLength(3);
    expect(refused).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agent: "wa", place: t.a.worktree_path, reason: expect.not.stringMatching(/Not starting/) }),
        expect.objectContaining({ agent: "../x", reason: expect.stringContaining("is not a name") }),
        expect.objectContaining({ agent: "wr", place: t.a.worktree_path, reason: expect.stringContaining("wa is running") }),
      ]),
    );
  });

  it("keeps a turned-off skill off in a worker's place: the owner's local settings are copied in, and git ignores them (#265)", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    setSkillOverride(t.repo, "probe", "off");
    writeFileSync(path.join(t.repo, "CLAUDE.local.md"), "Owner notes.\n");
    execFileSync("git", ["init", "-q"], { cwd: t.a.worktree_path! });
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    const local = JSON.parse(readFileSync(path.join(t.a.worktree_path!, ".claude", "settings.local.json"), "utf8"));
    expect(local.skillOverrides).toEqual({ probe: "off" });
    expect(readFileSync(path.join(t.a.worktree_path!, "CLAUDE.local.md"), "utf8")).toBe("Owner notes.\n");
    // Never part of the worker's commits.
    expect(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: t.a.worktree_path!, encoding: "utf8" })).toBe("");
    // The next start brings a later change in.
    await t.pool.stop("wa");
    t.ledger.updateAgent("wa", { status: "queued" });
    setSkillOverride(t.repo, "other", "off");
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    expect(JSON.parse(readFileSync(path.join(t.a.worktree_path!, ".claude", "settings.local.json"), "utf8")).skillOverrides).toEqual({ probe: "off", other: "off" });
  });

  /** A pool whose socket server waits on a gate per start, so a test decides when each serve ends. */
  function gatedPool(t: ReturnType<typeof setup>) {
    t.runner.script = () => new Promise(() => {});
    const gates: (() => void)[] = [];
    const closed: string[] = [];
    const pool = new WorkerPool({
      project: t.project,
      config: DEFAULT_CONFIG,
      runner: t.runner,
      pluginDir: () => PLUGIN,
      serve: async (socket, bound) => {
        await new Promise<void>((r) => gates.push(r));
        const s = await serveAgents(socket, async () => 0, { bound });
        return { path: s.path, close: () => (closed.push(s.path), s.close()) };
      },
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(() => pool.stopAll().then(() => undefined));
    return { pool, gates, closed };
  }

  it("starts no session when Orchid stops while a worker is starting: its socket closes and its row goes back", async () => {
    const t = setup();
    const { pool, gates, closed } = gatedPool(t);
    const starting = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    expect(await pool.stopAll()).toEqual(["wa"]);
    gates[0]!();
    await expect(starting).rejects.toThrow("Orchid stopped while wa was starting.");
    expect(t.runner.sessions).toHaveLength(0);
    expect(closed).toHaveLength(1);
    expect(pool.list()).toEqual([]);
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "queued", session_id: null });
    expect(t.ledger.listEvents({ kind: "worker.started" })).toEqual([]);
  });

  it("keeps a later start of the same agent when an earlier, stopped start ends", async () => {
    const t = setup();
    const { pool, gates } = gatedPool(t);
    const first = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await pool.stop("wa");
    const second = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    gates[0]!();
    await expect(first).rejects.toThrow("Orchid stopped while wa was starting.");
    // The stopped start leaves the second's reservation and row alone.
    expect(pool.list().map((w) => w.agent)).toEqual(["wa"]);
    expect(t.ledger.getAgent("wa")!.status).toBe("running");
    gates[1]!();
    const info = await second;
    expect(t.ledger.getAgent("wa")!.session_id).toBe(info.session);
    expect(t.runner.sessions.map((s) => s.options.firstMessage)).toEqual(["y"]);
  });

  it("puts the row back as the stop happens, and a restart serves its socket only once the stopped start has let go of it", async () => {
    const t = setup();
    const { pool, gates, closed } = gatedPool(t);
    const first = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await pool.stop("wa");
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "queued", session_id: null });
    const second = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    expect(t.ledger.getAgent("wa")!.status).toBe("running");
    // The first start still waits for its socket: the restart does not serve the same path meanwhile.
    expect(gates).toHaveLength(1);
    gates[0]!();
    await expect(first).rejects.toThrow("Orchid stopped while wa was starting.");
    expect(closed).toHaveLength(1);
    expect(gates).toHaveLength(2);
    gates[1]!();
    const info = await second;
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "running", session_id: info.session });
    expect(t.runner.sessions.map((s) => s.options.firstMessage)).toEqual(["y"]);
  });

  it("leaves the row as it was before both starts when a restart after a stop fails too", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    const gates: (() => void)[] = [];
    let n = 0;
    const pool = new WorkerPool({
      project: t.project,
      config: DEFAULT_CONFIG,
      runner: t.runner,
      pluginDir: () => PLUGIN,
      serve: async (socket, bound) => {
        const i = n++;
        await new Promise<void>((r) => gates.push(r));
        if (i === 1) throw new Error("the socket folder is full");
        return serveAgents(socket, async () => 0, { bound });
      },
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(() => pool.stopAll().then(() => undefined));
    const first = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await pool.stop("wa");
    const second = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    gates[0]!();
    await expect(first).rejects.toThrow("Orchid stopped while wa was starting.");
    gates[1]!();
    await expect(second).rejects.toThrow("the socket folder is full");
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "queued", session_id: null });
    expect(pool.list()).toEqual([]);
    expect(t.runner.sessions).toHaveLength(0);
  });

  it("lets a blind reviewer stopped mid-start start again at once, with the new start's session bound", async () => {
    const t = setup();
    const { pool, gates } = gatedPool(t);
    t.ledger.registerAgent({ id: "wr", role: "worker", kind: "reviewer", worktree_path: t.place("r"), status: "queued" });
    bindReviewer(t.ledger, "wr", "s1");
    const first = pool.start({ agent: "wr", type: "orchid:blind-reviewer", prompt: "one" });
    await pool.stop("wr");
    const second = pool.start({ agent: "wr", type: "orchid:blind-reviewer", prompt: "two" });
    gates[0]!();
    await expect(first).rejects.toThrow("Orchid stopped while wr was starting.");
    gates[1]!();
    const info = await second;
    expect(t.ledger.getAgent("wr")).toMatchObject({ status: "running", session_id: info.session });
    expect(claimReviewerSession(t.ledger, "wr", "other")).toBe(false);
    expect(t.runner.sessions.map((s) => s.options.firstMessage)).toEqual(["two"]);
  });

  it("restarts a worker stopped mid-start on its real socket without tripping over the first start's socket", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    const first = t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await t.pool.stop("wa");
    const second = t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    await expect(first).rejects.toThrow("Orchid stopped while wa was starting.");
    const info = await second;
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "running", session_id: info.session });
    expect(t.runner.sessions.map((s) => s.options.firstMessage)).toEqual(["y"]);
    // The socket is the second start's, and it answers: the first start's close left it alone.
    const code = await callDaemon(info.socket!, { argv: ["status"], cwd: t.repo, identity: { role: "orchestrator" } }, { out: () => {}, err: () => {}, stdin: async () => "" });
    expect(code).toBe(0);
    expect(t.seen.at(-1)).toMatchObject({ role: "worker", agent: "wa", session: info.session });
  });

  it("frees a blind reviewer's session claim when its start fails, so it can start again", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    t.ledger.registerAgent({ id: "wr", role: "worker", kind: "reviewer", worktree_path: t.place("r"), status: "queued" });
    bindReviewer(t.ledger, "wr", "s1");
    let fail = true;
    const pool = new WorkerPool({
      project: t.project,
      config: DEFAULT_CONFIG,
      runner: t.runner,
      pluginDir: () => PLUGIN,
      serve: async (socket, bound) => {
        if (fail) throw new Error("the socket folder is full");
        return serveAgents(socket, async () => 0, { bound });
      },
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(() => pool.stopAll().then(() => undefined));
    await expect(pool.start({ agent: "wr", type: "orchid:blind-reviewer", prompt: "x" })).rejects.toThrow(/the socket folder is full/);
    fail = false;
    const info = await pool.start({ agent: "wr", type: "orchid:blind-reviewer", prompt: "x" });
    // The second start's session is the one bound, and nothing can take it after.
    expect(claimReviewerSession(t.ledger, "wr", "other")).toBe(false);
    expect(t.ledger.getAgent("wr")!.session_id).toBe(info.session);
  });

  it("never leaves a restart waiting when undoing a stopped start fails: the restart goes on, and the socket still closes", async () => {
    const t = setup();
    const { pool, gates, closed } = gatedPool(t);
    const first = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    await pool.stop("wa");
    const second = pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    // The first start's undo reads the row once more; the database is busy then.
    const getAgent = t.ledger.getAgent.bind(t.ledger);
    let busy = true;
    t.ledger.getAgent = (id: string) => {
      if (busy) {
        busy = false;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return getAgent(id);
    };
    gates[0]!();
    await expect(first).rejects.toThrow(/database is locked|Orchid stopped while wa was starting\./);
    expect(closed).toHaveLength(1);
    const timeout = new Promise((r) => setTimeout(() => r("hung"), 1000));
    await new Promise((r) => setTimeout(r, 20));
    expect(gates).toHaveLength(2);
    gates[1]!();
    const info = await Promise.race([second, timeout]);
    expect(info).not.toBe("hung");
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "running", session_id: (info as { session: string }).session });
  });

  it("keeps the pool free when writing the start to the row fails: the start fails and the agent can start again", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    const updateAgent = t.ledger.updateAgent.bind(t.ledger);
    let busy = true;
    t.ledger.updateAgent = ((...args: Parameters<typeof updateAgent>) => {
      if (busy) {
        busy = false;
        throw new Error("database is locked");
      }
      return updateAgent(...args);
    }) as typeof updateAgent;
    await expect(t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow("database is locked");
    expect(t.pool.list()).toEqual([]);
    const info = await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "y" });
    expect(t.ledger.getAgent("wa")!.session_id).toBe(info.session);
  });

  it("logs one worker.start_failed with the reason when a reserved start fails, and none for a stop", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    let n = 0;
    const pool = new WorkerPool({
      project: t.project,
      config: DEFAULT_CONFIG,
      runner: t.runner,
      pluginDir: () => PLUGIN,
      serve: async (socket, bound) => {
        if (n++ === 0) throw new Error("the socket folder is full");
        return serveAgents(socket, async () => 0, { bound });
      },
      hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    });
    onCleanup(() => pool.stopAll().then(() => undefined));
    await expect(pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow("the socket folder is full");
    const { pool: gated, gates } = gatedPool(t);
    const stopped = gated.start({ agent: "wb", type: "orchid:reviewer", prompt: "x" });
    await gated.stop("wb");
    gates[0]!();
    await expect(stopped).rejects.toThrow("Orchid stopped while wb was starting.");
    const failed = t.ledger.listEvents({ kind: "worker.start_failed" }).map((e) => e.payload);
    expect(failed).toEqual([{ agent: "wa", type: "orchid:implementer", reason: "the socket folder is full" }]);
    expect(t.ledger.listEvents({ kind: "worker.refused" })).toEqual([]);
  });

  it("refuses to start, with one plain reason and a ledger event, when the owner's files cannot be copied in", async () => {
    const t = setup();
    const local = path.join(t.a.worktree_path!, "CLAUDE.local.md");
    mkdirSync(local);
    await expect(t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(`Orchid could not copy the owner's local Claude Code files into ${t.a.worktree_path}: ${local} is a folder; remove it.`);
    expect(t.ledger.listEvents({ kind: "worker.refused" })[0]!.payload).toMatchObject({ agent: "wa", place: t.a.worktree_path, reason: expect.stringContaining("is a folder; remove it") });
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "queued", session_id: null });
    expect(t.runner.sessions).toHaveLength(0);
  });

  it("records why a worker's place gets no git exclude lines when its .git is a file", async () => {
    const t = setup();
    t.runner.script = () => new Promise(() => {});
    writeGitFile(path.join(t.a.worktree_path!, ".git"), "gitdir: /nowhere\n");
    await t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" });
    expect(t.ledger.listEvents({ kind: "worker.git_exclude_skipped" })[0]!.payload).toMatchObject({ agent: "wa", reason: expect.stringContaining("is a file pointing at another git folder") });
  });

  it("puts the agent row back when its session cannot start", async () => {
    const t = setup();
    t.runner.start = () => {
      throw new Error("claude is missing");
    };
    await expect(t.pool.start({ agent: "wa", type: "orchid:implementer", prompt: "x" })).rejects.toThrow(/claude is missing/);
    expect(t.ledger.getAgent("wa")).toMatchObject({ status: "queued", session_id: null });
    expect(t.pool.list()).toEqual([]);
  });
});

describe("agentEnded (#106)", () => {
  it("keeps a status the agent set itself, and writes its stream's handoff", () => {
    const t = setup();
    legacyStream(t.ledger, { id: "s1", branch: "feat/s1", worktree: t.a.worktree_path! }); // a plain folder as its place: past the rule (#332)
    t.ledger.registerAgent({ id: "ws", role: "worker", stream_id: "s1", status: "running" });
    t.ledger.updateAgent("ws", { status: "abandoned" });
    const ended = agentEnded(t.project, t.ledger.getAgent("ws")!, { summary: "stopped early" }, "test");
    expect(ended.status).toBe("abandoned");
    expect(ended.last_summary).toBe("stopped early");
    expect(readFileSync(handoffPath(t.project.paths.dir, "s1"), "utf8")).toContain("stopped early");
  });
});
