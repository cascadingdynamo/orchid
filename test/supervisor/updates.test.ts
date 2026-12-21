import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeSession, FakeSessionRunner } from "../../src/supervisor/fake.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { loadedFromInit, sdkOptions } from "../../src/supervisor/sdk.js";
import { readLoaded } from "../../src/skills/skills.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { readUpdateState, realShell, writeUpdateState } from "../../src/update/update.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function plugin(): string {
  const dir = path.join(tempDir(), "plugin");
  mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "orchid" }));
  return dir;
}

function setup(config: Partial<OrchidConfig> = {}, extra: Partial<ConstructorParameters<typeof Supervisor>[0]> = {}) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner(async (message, session) => {
    if (message.includes("checkpoint now")) project.ledger.addCheckpoint({ note: `Checkpoint from ${session.options.sessionId}` });
  });
  const supervisor = testSupervisor({ project, config: { ...DEFAULT_CONFIG, ...config }, runner, checkpointTimeoutMs: 500, idleCheckMs: 60_000, ...extra });
  const alerts: string[] = [];
  supervisor.on({ alert: (t) => alerts.push(t) });
  return { repo, project, runner, supervisor, alerts, ledger: project.ledger };
}

afterEach(() => {
  FakeSession.claudeVersion = undefined;
  FakeSession.loaded = undefined;
});

describe("live updates in the supervisor", () => {
  it("loads Orchid's plugin and every settings source, and reloads a changed plugin when idle", async () => {
    const dir = plugin();
    const t = setup({}, { pluginDir: dir });
    await t.supervisor.start();
    const s = t.runner.current!;
    expect(s.options.plugins).toEqual([dir]);
    expect(s.options.settingSources).toEqual(["user", "project", "local"]);
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");

    // Unchanged: nothing to do.
    await t.supervisor.reloadPluginIfChanged();
    expect(s.reloads).toHaveLength(0);

    // Busy: refused, and asked again next time.
    writeFileSync(path.join(dir, "new-skill.md"), "x");
    s.reloadResult = "busy";
    await t.supervisor.reloadPluginIfChanged();
    s.reloadResult = "ok";
    await t.supervisor.reloadPluginIfChanged();
    expect(s.reloads).toEqual([
      { refuseIfBusy: true, holdOnCacheImpact: true },
      { refuseIfBusy: true, holdOnCacheImpact: true },
    ]);
    expect(t.ledger.eventsSince(0, "plugin.reloaded")).toHaveLength(1);
    await t.supervisor.reloadPluginIfChanged();
    expect(s.reloads).toHaveLength(2);
    await t.supervisor.stop();
  });

  it("leaves a cache-costly reload for the next session, and next-session mode never reloads", async () => {
    const dir = plugin();
    const t = setup({}, { pluginDir: dir });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    const s = t.runner.current!;
    s.reloadResult = "held";
    writeFileSync(path.join(dir, "x.md"), "x");
    await t.supervisor.reloadPluginIfChanged();
    expect(t.ledger.eventsSince(0, "plugin.changed")[0]!.payload).toMatchObject({ applies: "next clear" });
    await t.supervisor.stop();

    const n = setup({ updates: { pluginReload: "next-session" } }, { pluginDir: dir });
    await n.supervisor.start();
    await waitFor(() => !n.supervisor.status().turnActive, "first turn");
    writeFileSync(path.join(dir, "y.md"), "y");
    await n.supervisor.reloadPluginIfChanged();
    expect(n.runner.current!.reloads).toHaveLength(0);
    await n.supervisor.stop();
  });

  it("logs the Claude Code version and refuses to start below the minimum", async () => {
    FakeSession.claudeVersion = "2.1.100";
    const t = setup({}, { pluginDir: false });
    await t.supervisor.start();
    await waitFor(() => t.ledger.getSetting("claude.version") === "2.1.100", "version");
    await t.supervisor.stop();
    FakeSession.claudeVersion = "2.1.200";
    await t.supervisor.start();
    await waitFor(() => t.alerts.some((a) => a.includes("moved from 2.1.100 to 2.1.200")), "version alert");
    await t.supervisor.stop();

    const old = setup({ claudeCode: { minVersion: "2.2.0" } }, { pluginDir: false, claudeVersion: () => "2.1.200" });
    await old.supervisor.start();
    expect(old.supervisor.state).toBe("halted");
    expect(old.runner.sessions).toHaveLength(0);
    expect(old.alerts[0]).toContain("older than the minimum 2.2.0");
  });

  it("restarts only at a task boundary, after a checkpoint", async () => {
    const t = setup({}, { pluginDir: false });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.ledger.registerAgent({ id: "w1", role: "worker", status: "running" });
    expect(t.supervisor.atRestartBoundary()).toMatchObject({ ok: false, reason: expect.stringContaining("w1") });
    t.ledger.updateAgent("w1", { status: "done" });
    expect(t.supervisor.atRestartBoundary().ok).toBe(true);
    const before = t.ledger.latestCheckpoint()?.id ?? 0;
    await t.supervisor.checkpointForRestart();
    expect(t.ledger.latestCheckpoint()!.id).toBeGreaterThan(before);
    expect(t.supervisor.state).toBe("stopped");
  });
});

/** A temp Orchid install checkout with two commits: the record's `from` and `to` (#488 checks the install is where a record expects). */
function install() {
  const root = tempRepo();
  for (const [k, v] of [["core.autocrlf", "false"], ["core.eol", "lf"]]) git(root, "config", k!, v!);
  const from = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, "next.txt"), "next\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "next");
  const to = git(root, "rev-parse", "HEAD");
  git(root, "reset", "-q", "--keep", from);
  return { root, from, to };
}

describe("the daemon and a requested update", () => {
  it("waits for the boundary, checkpoints, hands over to the keeper, and announces the result", async () => {
    const repo = tempRepo();
    const orchid = install();
    const env = { ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") };
    const runner = new FakeSessionRunner();
    let restarted = 0;
    const logs: string[] = [];
    const where = { shell: realShell, orchidRoot: orchid.root };
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: (t) => logs.push(t), env, onRestart: () => restarted++, updateCheckMs: 60_000, ...where });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      await waitFor(() => !daemon.projects[0]!.supervisor!.status().turnActive, "first turn");
      ledger.registerAgent({ id: "w1", role: "worker", status: "running" });
      writeUpdateState({ status: "requested", from: orchid.from, to: orchid.to, allowMigration: false, pluginOnly: false, requestedAt: "" }, env);
      await daemon.checkUpdate();
      expect(restarted).toBe(0);
      expect(logs.join("\n")).toContain("waiting for a task boundary");
      ledger.updateAgent("w1", { status: "done" });
      await daemon.checkUpdate();
      expect(restarted).toBe(1);
      expect(readUpdateState(env)).toMatchObject({ status: "ready", projects: [repo] });
    } finally {
      await daemon.stop();
    }
    // The keeper applied it; the new daemon announces it once.
    git(orchid.root, "merge", "-q", "--ff-only", orchid.to);
    writeUpdateState({ ...readUpdateState(env)!, status: "applied", announced: false }, env);
    const next = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: (t) => logs.push(t), env, updateCheckMs: 60_000, ...where });
    try {
      await waitFor(() => logs.some((l) => l.includes(`Orchid updated to ${orchid.to.slice(0, 7)}`)), "announcement");
      expect(readUpdateState(env)!.announced).toBe(true);
      expect(next.projects[0]!.project.ledger.eventsSince(0, "orchid.update").length).toBeGreaterThan(0);
    } finally {
      await next.stop();
    }
  });

  // #488: a record the install has moved past is dropped and said once, never announced or acted on.
  it("drops a stale record at start, says so once, and not again at the next start", async () => {
    const repo = tempRepo();
    const orchid = install();
    // Moved on by hand past both of the record's commits.
    writeFileSync(path.join(orchid.root, "manual.txt"), "by hand\n");
    git(orchid.root, "merge", "-q", "--ff-only", orchid.to);
    git(orchid.root, "add", ".");
    git(orchid.root, "commit", "-q", "-m", "manual");
    const head = git(orchid.root, "rev-parse", "HEAD");
    const env = { ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") };
    writeUpdateState({ status: "rolled-back", from: orchid.from, to: orchid.to, allowMigration: false, pluginOnly: false, requestedAt: "2026-12-08T18:40:16.018Z", announced: false, error: "exited with null after starting" }, env);
    const runner = new FakeSessionRunner();
    const logs: string[] = [];
    const where = { shell: realShell, orchidRoot: orchid.root };
    for (let start = 0; start < 2; start++) {
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: (t) => logs.push(t), env, updateCheckMs: 60_000, ...where });
      try {
        await daemon.checkUpdate();
      } finally {
        await daemon.stop();
      }
    }
    expect(logs.filter((l) => l.includes("no longer matches the install"))).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("was rolled back");
    expect(readUpdateState(env)).toBeUndefined();
    expect(git(orchid.root, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("skills in supervised sessions", () => {
  it("passes every settings source to the SDK, so project and user skills load", () => {
    const opts = sdkOptions({ cwd: "/r", sessionId: "s", systemPromptAppend: "", firstMessage: "", env: {}, plugins: ["/orchid/plugin"] });
    expect(opts.settingSources).toEqual(["user", "project", "local"]);
    expect(opts).toMatchObject({ settingsDelivery: "argv" });
    expect(opts.plugins).toEqual([{ type: "local", path: "/orchid/plugin" }]);
  });

  it("allows the Skill tool, and a skill's commands through skillBash", () => {
    const config = { ...DEFAULT_CONFIG, skillBash: ["python3"] };
    expect(decidePermission("Skill", { skill: "release-notes" }, { agentId: "w1" }, config)).toEqual({ allow: true });
    expect(decidePermission("Bash", { command: "python3 scripts/notes.py" }, {}, config).allow).toBe(false);
    expect(decidePermission("Bash", { command: "python3 scripts/notes.py" }, { skill: "release-notes" }, config).allow).toBe(true);
    const refused = decidePermission("Bash", { command: "ruby x.rb" }, { skill: "release-notes" }, config);
    expect(refused.allow).toBe(false);
    expect(!refused.allow && refused.reason).toContain("skillBash");
  });

  it("a supervised worker can use a project skill, and a refusal inside it names the skill", async () => {
    const t = setup({ skillBash: ["python3"] }, { pluginDir: false });
    mkdirSync(path.join(t.repo, ".claude", "skills", "release-notes", "scripts"), { recursive: true });
    writeFileSync(path.join(t.repo, ".claude", "skills", "release-notes", "scripts", "notes.py"), "print(1)\n");
    writeFileSync(path.join(t.repo, ".claude", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes\n---\nRun python3 scripts/notes.py\n");
    await t.supervisor.start();
    const s = t.runner.current!;
    // The session reads the project's settings, where its skills live.
    expect(s.options.settingSources).toContain("project");
    const can = s.options.canUseTool!;
    expect(await can("Skill", { skill: "release-notes" }, { agentId: "w1" })).toEqual({ allow: true });
    expect(await can("Bash", { command: "python3 scripts/notes.py" }, { agentId: "w1" })).toMatchObject({ allow: true, updatedInput: { command: expect.stringMatching(/\npython3 scripts\/notes\.py$/) } });
    expect((await can("Bash", { command: "ruby notes.rb" }, { agentId: "w1" })).allow).toBe(false);
    expect(t.alerts.some((a) => a.includes("While running the release-notes skill") && a.includes("skillBash"))).toBe(true);
    expect(t.ledger.eventsSince(0, "permission.denied").at(-1)!.payload).toMatchObject({ skill: "release-notes", agent: "w1" });
    await t.supervisor.stop();
  });

  // #263: Claude Code allows the Skill tool itself and never asks canUseTool about it; only its PreToolUse hook fires.
  it("learns the active skill from the Skill PreToolUse hook, with no canUseTool call for it", async () => {
    const t = setup({ skillBash: ["python3"], orchestratorBash: ["git"], workerBash: ["git"] }, { pluginDir: false });
    await t.supervisor.start();
    const s = t.runner.current!;
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    const can = s.options.canUseTool!;
    // Without a skill, python3 is not on either role's list.
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w1" })).allow).toBe(false);
    s.useSkill("release-notes", "w1");
    expect(await can("Bash", { command: "python3 x.py" }, { agentId: "w1" })).toMatchObject({ allow: true });
    // Another agent is not under that skill.
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w2" })).allow).toBe(false);
    // A refusal while the skill runs names the skill and skillBash, to the agent and in #alerts.
    const refused = await can("Bash", { command: "ruby notes.rb" }, { agentId: "w1" });
    expect(!refused.allow && refused.message).toMatch(/release-notes skill/);
    expect(!refused.allow && refused.message).toContain("skillBash");
    expect(t.alerts.some((a) => a.includes("While running the release-notes skill") && a.includes("skillBash"))).toBe(true);
    await t.supervisor.stop();
  });

  it("gives skillBash only to a skill that bundles code; one with only instructions keeps the role's list", async () => {
    const t = setup({ skillBash: ["python3"], workerBash: ["git"] }, { pluginDir: false });
    mkdirSync(path.join(t.repo, ".claude", "skills", "style"), { recursive: true });
    writeFileSync(path.join(t.repo, ".claude", "skills", "style", "SKILL.md"), "---\nname: style\ndescription: Write in the house style\n---\nUse short sentences.\n");
    mkdirSync(path.join(t.repo, ".claude", "skills", "notes"), { recursive: true });
    writeFileSync(path.join(t.repo, ".claude", "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nRun python3 make.py\n");
    writeFileSync(path.join(t.repo, ".claude", "skills", "notes", "make.py"), "print(1)\n");
    await t.supervisor.start();
    const s = t.runner.current!;
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    const can = s.options.canUseTool!;
    s.useSkill("style", "w1");
    const refused = await can("Bash", { command: "python3 x.py" }, { agentId: "w1" });
    expect(refused.allow).toBe(false);
    // A skill that runs no code is not named, and skillBash is not suggested: skillBash does not apply to it (#495).
    expect(!refused.allow && refused.message).not.toMatch(/style skill/);
    expect(!refused.allow && refused.message).toMatch(/^Orchid refused `python3`, so none of this line ran/);
    expect(!refused.allow && refused.message).not.toContain("skillBash");
    s.useSkill("notes", "w2");
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w2" })).allow).toBe(true);
    await t.supervisor.stop();
  });

  it("gives no skillBash to a skill the session did not report loading, such as a name that climbs out of a plugin (#296)", async () => {
    FakeSession.loaded = { skills: ["notes"], plugins: [], mcpServers: [], pluginErrors: [] };
    const t = setup({ skillBash: ["python3"], workerBash: ["git"] }, { pluginDir: false });
    for (const name of ["notes", "other"]) {
      mkdirSync(path.join(t.repo, ".claude", "skills", name), { recursive: true });
      writeFileSync(path.join(t.repo, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nRun python3 make.py\n`);
      writeFileSync(path.join(t.repo, ".claude", "skills", name, "make.py"), "print(1)\n");
    }
    await t.supervisor.start();
    const s = t.runner.current!;
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    const can = s.options.canUseTool!;
    s.useSkill("notes", "w1");
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w1" })).allow).toBe(true);
    s.useSkill("other", "w2");
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w2" })).allow).toBe(false);
    s.useSkill("p:../../.claude/skills/notes", "w3");
    expect((await can("Bash", { command: "python3 x.py" }, { agentId: "w3" })).allow).toBe(false);
    await t.supervisor.stop();
  });

  it("forgets every active skill when a new session starts", async () => {
    const t = setup({ skillBash: ["python3"], workerBash: ["git"] }, { pluginDir: false });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.runner.current!.useSkill("release-notes", "w1");
    expect((await t.runner.current!.options.canUseTool!("Bash", { command: "python3 x.py" }, { agentId: "w1" })).allow).toBe(true);
    await t.supervisor.clear("manual");
    await waitFor(() => t.runner.sessions.length === 2 && !t.supervisor.status().turnActive, "second session");
    expect((await t.runner.current!.options.canUseTool!("Bash", { command: "python3 x.py" }, { agentId: "w1" })).allow).toBe(false);
    await t.supervisor.stop();
  });

  it("ends the orchestrator's skill with its turn", async () => {
    let skillTurn = false;
    const t = setup({ skillBash: ["python3"], orchestratorBash: ["git"] }, { pluginDir: false });
    t.runner.script = async (message, session) => {
      if (!message.includes("use the skill")) return;
      session.useSkill("release-notes");
      skillTurn = (await session.options.canUseTool!("Bash", { command: "python3 x.py" }, {})).allow;
    };
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.runner.current!.send("use the skill");
    await waitFor(() => skillTurn, "the skill's turn");
    await waitFor(() => !t.supervisor.status().turnActive, "the turn's end");
    expect((await t.runner.current!.options.canUseTool!("Bash", { command: "python3 x.py" }, {})).allow).toBe(false);
    await t.supervisor.stop();
  });

  it("passes a PreToolUse hook for the Skill tool to the SDK, which reports the skill", async () => {
    const seen: [string, string | undefined][] = [];
    const opts = sdkOptions({ cwd: "/r", sessionId: "s", systemPromptAppend: "", firstMessage: "", env: {}, onSkill: (name, ctx) => seen.push([name, ctx.agentId]) });
    const matchers = opts.hooks?.PreToolUse ?? [];
    expect(matchers.map((m) => m.matcher)).toEqual(["Skill"]);
    const base = { session_id: "s", transcript_path: "/t", cwd: "/r", hook_event_name: "PreToolUse" as const, tool_use_id: "u1" };
    const signal = new AbortController().signal;
    expect(await matchers[0]!.hooks[0]!({ ...base, tool_name: "Skill", tool_input: { skill: "probe-proj", args: "x" }, agent_id: "a1" }, "u1", { signal })).toEqual({ continue: true });
    await matchers[0]!.hooks[0]!({ ...base, tool_name: "Skill", tool_input: { skill: "/superpowers:brainstorming now" } }, "u2", { signal });
    await matchers[0]!.hooks[0]!({ ...base, tool_name: "Bash", tool_input: { command: "ls" } }, "u3", { signal });
    expect(seen).toEqual([["probe-proj", "a1"], ["superpowers:brainstorming", undefined]]);
  });

  it("passes Bash PostToolUse and PostToolUseFailure hooks that add Orchid's note to the agent's context (#264)", async () => {
    const seen: string[] = [];
    const opts = sdkOptions({ cwd: "/r", sessionId: "s", systemPromptAppend: "", firstMessage: "", env: {}, afterBash: (command, output, ctx) => (seen.push(`${command} => ${output} (${ctx.failed ? "failed" : "ok"})`), output.includes("No such") ? "hidden" : undefined) });
    const base = { session_id: "s", transcript_path: "/t", cwd: "/r", tool_use_id: "u1", tool_name: "Bash", tool_input: { command: "python3 p.py" } };
    const signal = new AbortController().signal;
    const failed = await opts.hooks!.PostToolUseFailure![0]!.hooks[0]!({ ...base, hook_event_name: "PostToolUseFailure", error: "No such file" }, "u1", { signal });
    expect(failed).toEqual({ continue: true, hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "hidden" } });
    const ok = await opts.hooks!.PostToolUse![0]!.hooks[0]!({ ...base, hook_event_name: "PostToolUse", tool_response: { stdout: "hi", stderr: "" } }, "u1", { signal });
    expect(ok).toEqual({ continue: true });
    // A result that reached PostToolUse with a non-zero exit code still counts as failed.
    await opts.hooks!.PostToolUse![0]!.hooks[0]!({ ...base, hook_event_name: "PostToolUse", tool_response: { stdout: "x", stderr: "", exitCode: 2 } }, "u1", { signal });
    expect(seen).toEqual(["python3 p.py => No such file (failed)", "python3 p.py => hi\n (ok)", "python3 p.py => x\n (failed)"]);
  });
});

describe("what a session loads (#266)", () => {
  const loaded = (mcp: string, error?: string) => ({
    skills: ["release-notes", "pdf:pdf"],
    plugins: [{ name: "pdf", path: "/home/u/.claude/plugins/cache/o/pdf/1.0.0" }],
    mcpServers: [{ name: mcp, status: "failed" }, { name: "docs", status: "connected" }],
    pluginErrors: error ? [{ plugin: "broken@o", type: "path-not-found", message: error }] : [],
  });

  it("saves each session's list in the ledger, and records failed MCP servers and plugin errors once per change, with no alert", async () => {
    FakeSession.loaded = loaded("tracker", "folder missing");
    const t = setup({}, { pluginDir: false });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    const first = t.runner.current!.options.sessionId;
    expect(readLoaded(t.ledger)).toMatchObject({ session: first, skills: ["release-notes", "pdf:pdf"], mcpServers: [{ name: "tracker", status: "failed" }, { name: "docs", status: "connected" }] });
    const recorded = () => t.ledger.eventsSince(0, "session.load_problems");
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0]!.payload).toMatchObject({ mcp: ["tracker:failed"], plugins: ["broken@o:path-not-found"] });
    // Doctor lists them; #alerts says nothing.
    expect(t.alerts.filter((a) => a.includes("tracker") || a.includes("broken@o"))).toHaveLength(0);
    // A new session with the same problems, in another order or with other message text, records nothing new.
    FakeSession.loaded = { ...loaded("tracker", "folder missing at /tmp/other"), mcpServers: [{ name: "docs", status: "connected" }, { name: "tracker", status: "failed" }] };
    await t.supervisor.clear("manual");
    await waitFor(() => t.runner.sessions.length === 2 && !t.supervisor.status().turnActive, "second session");
    expect(readLoaded(t.ledger)!.session).not.toBe(first);
    expect(recorded()).toHaveLength(1);
    // A changed problem is recorded once.
    FakeSession.loaded = loaded("billing");
    await t.supervisor.clear("manual");
    await waitFor(() => t.runner.sessions.length === 3 && !t.supervisor.status().turnActive, "third session");
    expect(recorded()).toHaveLength(2);
    expect(recorded()[1]!.payload).toMatchObject({ mcp: ["billing:failed"], plugins: [] });
    expect(t.alerts.filter((a) => a.includes("billing"))).toHaveLength(0);
    await t.supervisor.stop();
  });

  it("reads the init message's lists, with display text cleaned", () => {
    const l = loadedFromInit({ skills: ["a", "p:b"], plugins: [{ name: "p", path: "/x/p", version: "1" }], mcp_servers: [{ name: "m", status: "failed", source: "user" }], plugin_errors: [{ plugin: "q@m\u001b[31m", type: "generic-error", message: "bad\u0007 thing" }] });
    expect(l).toEqual({ skills: ["a", "p:b"], plugins: [{ name: "p", path: "/x/p" }], mcpServers: [{ name: "m", status: "failed" }], pluginErrors: [{ plugin: "q@m[31m", type: "generic-error", message: "bad thing" }] });
  });
});
