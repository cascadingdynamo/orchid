import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, DENY, OWNER, UNSANDBOXED_BADGE } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { MODE_SETTING } from "../../src/supervisor/sandboxing.js";

import { applyUndo } from "../../src/authority/index.js";
import { addWorktree, git, onCleanup, tempDir, tempRepo, testProject } from "../helpers.js";
import { accountFromEnv } from "../../src/streams/account.js";
import { testSupervisor } from "../test-supervisor.js";

function setup(config: Partial<OrchidConfig> = {}, supported = true) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner();
  runner.support = supported ? { supported: true, missing: [] } : { supported: false, missing: ["bwrap"], reason: "the sandbox needs bwrap, which is not installed" };
  const supervisor = testSupervisor({ project, config: { ...DEFAULT_CONFIG, ...config }, runner, restartDelayMs: 5, idleCheckMs: 50, approvalWaitMs: 300, approvalPollMs: 10 });
  const alerts: string[] = [];
  supervisor.on({ alert: (t) => alerts.push(t) });
  return { repo, project, runner, supervisor, alerts, ledger: project.ledger };
}

describe("the agent sandbox in the supervisor", () => {
  it("starts every session sandboxed: no unsandboxed retries, every command through Orchid's checks", async () => {
    const t = setup();
    await t.supervisor.start();
    const sb = t.runner.current!.options.sandbox!;
    expect(sb).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [] });
    expect(sb.filesystem.denyWrite).toContain(t.repo);
    expect(sb.filesystem.allowWrite.some((p) => p === t.repo || p.startsWith(t.repo + path.sep))).toBe(false);
    // The orchestrator works from its own place, not the main checkout.
    expect(t.runner.current!.options.cwd).toBe(path.join(`${t.repo}-worktrees`, ".orchestrator"));
    expect(t.ledger.getSetting(MODE_SETTING)).toBe("sandboxed");
    await t.supervisor.stop();
  });

  it("refuses to start agents when the sandbox is missing and required, with one alert naming the install commands", async () => {
    const t = setup({}, false);
    await t.supervisor.start();
    expect(t.runner.current).toBeUndefined();
    expect(t.supervisor.state).toBe("halted");
    expect(t.alerts.join("\n")).toContain("sudo pacman -S bubblewrap socat");
    expect(t.alerts.join("\n")).toContain("sudo apt install bubblewrap socat");
    expect(t.ledger.getSetting(MODE_SETTING)).toBe("refused");
    await t.supervisor.stop();
  });

  it("tells a refused sandbox once per run, and again on a fresh start (#111)", async () => {
    const t = setup({}, false);
    await t.supervisor.start();
    await t.supervisor.resume();
    expect(t.alerts.filter((a) => a.startsWith("Not starting agents"))).toHaveLength(1);
    expect(t.alerts[0]).toContain("Then send /orchid resume.");
    await t.supervisor.stop();
    const again = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner: t.runner, idleCheckMs: 50, terminal: true });
    const alerts: string[] = [];
    again.on({ alert: (a) => alerts.push(a) });
    await again.start();
    expect(alerts.join("\n")).toContain("Not starting agents: the sandbox needs bwrap");
    expect(alerts.join("\n")).toContain("Then restart orchid supervise.");
    await again.stop();
  });

  it("posts each halt reason to chat once across fresh starts; the terminal still gets it; a new reason posts again (#111)", async () => {
    const t = setup();
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const start = async (version: string, supported = true) => {
      t.runner.support = supported ? { supported: true, missing: [] } : { supported: false, missing: ["bwrap"], reason: "the sandbox needs bwrap, which is not installed" };
      const sup = testSupervisor({ project: t.project, config, runner: t.runner, idleCheckMs: 50, claudeVersion: () => version });
      const chat: string[] = [];
      const terminal: string[] = [];
      sup.on({ alert: (a, o) => (terminal.push(a), o?.told ? undefined : (chat.push(a), o?.delivered?.())) });
      await sup.start();
      await sup.stop();
      return { chat, terminal, state: sup.state };
    };
    const first = await start("1.0.0");
    const second = await start("1.0.0");
    expect(first.chat.filter((a) => a.startsWith("Not starting the orchestrator"))).toHaveLength(1);
    expect(second.chat.filter((a) => a.startsWith("Not starting the orchestrator"))).toHaveLength(0);
    expect(second.terminal.filter((a) => a.startsWith("Not starting the orchestrator"))).toHaveLength(1);
    // A different reason is a new event: it posts.
    const third = await start("2.0.0", false);
    expect(third.chat.filter((a) => a.startsWith("Not starting agents"))).toHaveLength(1);
    // Running normally clears it, so the same reason later posts again.
    await start("2.0.0");
    const fifth = await start("1.0.0");
    expect(fifth.chat.filter((a) => a.startsWith("Not starting the orchestrator"))).toHaveLength(1);
  });

  it("a normal run without Discord clears the told halt, so chat gets the same halt again later (#127)", async () => {
    const t = setup();
    const config = { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } };
    const start = async (version: string, terminal = false) => {
      const sup = testSupervisor({ project: t.project, config, runner: t.runner, idleCheckMs: 50, terminal, claudeVersion: () => version });
      const chat: string[] = [];
      sup.on({ alert: (a, o) => (o?.told ? undefined : (chat.push(a), o?.delivered?.())) });
      await sup.start();
      await sup.stop();
      return chat.filter((a) => a.startsWith("Not starting the orchestrator"));
    };
    expect(await start("1.0.0")).toHaveLength(1);
    await start("2.0.0", true); // runs normally, terminal only
    expect(await start("1.0.0")).toHaveLength(1);
  });

  it("a delivery confirmed after a normal start does not store the old halt again (#127)", async () => {
    const t = setup();
    let version = "1.0.0";
    const sup = testSupervisor({ project: t.project, config: { ...DEFAULT_CONFIG, claudeCode: { minVersion: "2.0.0" } }, runner: t.runner, idleCheckMs: 50, claudeVersion: () => version });
    const late: (() => void)[] = [];
    sup.on({ alert: (_a, o) => void (o?.delivered && late.push(o.delivered)) });
    await sup.start();
    expect(sup.state).toBe("halted");
    await sup.stop();
    version = "2.0.0";
    await sup.start(); // runs normally: the halt is cleared
    late.forEach((d) => d());
    expect(t.ledger.getSetting("halt.alerted")).toBeUndefined();
    await sup.stop();
  });

  it("runs unsandboxed in restricted mode only when the owner turned the requirement off", async () => {
    const t = setup({ agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: ["npm test"] } } }, false);
    await t.supervisor.start();
    const s = t.runner.current!;
    expect(s.options.sandbox).toBeUndefined();
    expect(t.ledger.getSetting(MODE_SETTING)).toBe("restricted");
    const ask = s.options.canUseTool!;
    // Read-only and Orchid's own commands, and the owner's exact list, run without asking.
    expect(await ask("Bash", { command: "git status" }, {})).toEqual({ allow: true });
    expect(await ask("Bash", { command: "orchid status" }, {})).toEqual({ allow: true });
    // Anything else waits for the owner: one question with the exact command, Allow or Deny.
    const pending = await ask("Bash", { command: "git fetch origin" }, {});
    expect(pending).toMatchObject({ allow: false });
    expect((pending as { message: string }).message).toContain("Waiting for the owner to approve: git fetch origin");
    const q = t.ledger.listQuestions("open").find((x) => x.text.includes("git fetch origin"))!;
    expect(q.options).toEqual([ALLOW, DENY]);
    t.ledger.answerQuestion(q.id, ALLOW, OWNER);
    expect(await ask("Bash", { command: "git fetch origin" }, {})).toEqual({ allow: true });
    // The yes covered that one run: the next one asks again.
    expect((await ask("Bash", { command: "git fetch origin" }, {})).allow).toBe(false);
    expect(t.ledger.listQuestions("open").filter((x) => x.text.includes("git fetch origin"))).toHaveLength(1);
    await t.supervisor.stop();
  });

  it("asks before an agent deletes an uncommitted file, saves an undo point on Allow, and the undo brings it back", async () => {
    const t = setup();
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    const wt = addWorktree(t.repo, "w1");
    t.ledger.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt });
    writeFileSync(path.join(wt, "draft.md"), "only copy\n");
    const first = await ask("Bash", { command: "git clean -f draft.md" }, { agentId: "sub-1" });
    expect(first.allow).toBe(false);
    const q = t.ledger.listQuestions("open").find((x) => x.text.includes("git clean -f draft.md"))!;
    expect(q.text).toContain("draft.md (never committed)");
    expect(q.recommended).toBe(ALLOW);
    t.ledger.answerQuestion(q.id, ALLOW, OWNER);
    expect((await ask("Bash", { command: "git clean -f draft.md" }, { agentId: "sub-1" })).allow).toBe(true);
    // The command runs; then the owner undoes it.
    git(wt, "status");
    rmSync(path.join(wt, "draft.md"));
    applyUndo(t.ledger, t.repo, q.id);
    expect(readFileSync(path.join(wt, "draft.md"), "utf8")).toBe("only copy\n");
    await t.supervisor.stop();
  });

  it("returns the owner's Deny to the agent, and never allows deleting the project", async () => {
    const t = setup();
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    const wt = addWorktree(t.repo, "w2");
    t.ledger.registerAgent({ id: "w2", role: "worker", session_id: "sub-2", worktree_path: wt });
    writeFileSync(path.join(wt, "a.txt"), "x\n");
    git(wt, "add", "a.txt");
    git(wt, "commit", "-qm", "a");
    await ask("Bash", { command: "git commit --amend -m b" }, { agentId: "sub-2" });
    const q = t.ledger.listQuestions("open").find((x) => x.text.includes("--amend"))!;
    t.ledger.answerQuestion(q.id, DENY, OWNER);
    const denied = await ask("Bash", { command: "git commit --amend -m b" }, { agentId: "sub-2" });
    expect((denied as { message: string }).message).toContain("The owner denied this command");
    const never = await ask("Bash", { command: `rm -rf ${t.repo}` }, { agentId: "sub-2" });
    expect(never.allow).toBe(false);
    expect(t.ledger.listQuestions("open").some((x) => x.text.includes("rm -rf"))).toBe(false);
    await t.supervisor.stop();
  });

  it("refuses reading the owner's credentials with the Read tool and a disabled-sandbox retry", async () => {
    const t = setup();
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    expect((await ask("Read", { file_path: path.join(homedir(), ".ssh", "id_ed25519") }, {})).allow).toBe(false);
    expect((await ask("Bash", { command: "cat ~/.config/gh/hosts.yml" }, {})).allow).toBe(false);
    expect((await ask("Bash", { command: "git status", dangerouslyDisableSandbox: true }, {})).allow).toBe(false);
    await t.supervisor.stop();
  });

  it("hides the files its own environment names, not only this process's, in the sandbox and every check (#221, #226)", async () => {
    // ORCHID_ACCOUNT_DB and ORCHID_JOBS_DB set for this supervisor only (options.env), not in process.env.
    const dir = tempDir();
    const db = path.join(dir, "acct", "account.db");
    const jobs = path.join(dir, "q", "jobs.db");
    expect(process.env.ORCHID_ACCOUNT_DB).not.toBe(db);
    // The supervisors share one handle on it (accountFromEnv), closed after the test.
    onCleanup(() => accountFromEnv({ ORCHID_ACCOUNT_DB: db })?.close());
    for (const supported of [true, false]) {
      const repo = tempRepo();
      const project = testProject(repo);
      const runner = new FakeSessionRunner();
      runner.support = supported ? { supported: true, missing: [] } : { supported: false, missing: ["bwrap"], reason: "no bwrap" };
      const config = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: supported } };
      const sup = testSupervisor({ project, config, runner, restartDelayMs: 5, idleCheckMs: 50, env: { ORCHID_ACCOUNT_DB: db, ORCHID_JOBS_DB: jobs } });
      await sup.start();
      const s = runner.current!;
      if (supported) expect(s.options.sandbox!.filesystem.denyRead).toEqual(expect.arrayContaining([db, `${db}-wal`, jobs, path.join(dir, "q", "update.json")]));
      else expect(project.ledger.getSetting(MODE_SETTING)).toBe("restricted");
      const wt = addWorktree(repo, "w1");
      project.ledger.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt });
      const ask = s.options.canUseTool!;
      for (const ctx of [{}, { agentId: "sub-1" }]) {
        const what = `${supported ? "sandboxed" : "restricted"} ${JSON.stringify(ctx)}`;
        expect((await ask("Read", { file_path: db }, ctx)).allow, what).toBe(false);
        expect((await ask("Read", { file_path: path.join(dir, "q", "daemon.json") }, ctx)).allow, what).toBe(false);
        expect((await ask("Grep", { pattern: "x", path: dir }, ctx)).allow, what).toBe(false);
        expect((await ask("Bash", { command: `cat ${jobs}` }, ctx)).allow, what).toBe(false);
        expect((await ask("Bash", { command: `cat ${path.join(dir, "acct")}/*` }, ctx)).allow, what).toBe(false);
      }
      await sup.stop();
    }
  });

  it("keeps the restricted badge text in one place", () => {
    expect(UNSANDBOXED_BADGE).toBe("Unsandboxed: restricted");
    expect(existsSync).toBeDefined();
  });
});
