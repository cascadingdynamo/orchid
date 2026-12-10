import { mkdirSync } from "node:fs";
import path from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { worktreesRoot } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { serveAgents } from "../../src/daemon/rpc.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { sandboxStartFailure } from "../../src/supervisor/sandboxing.js";
import { sandboxFailureOf } from "../../src/supervisor/sdk.js";
import { clearEnvHold } from "../../src/streams/env-hold.js";
import { endedByEnvironment, failedAttempts, healAfterFailure } from "../../src/streams/heal.js";
import { WorkerPool, type WorkerEnd } from "../../src/supervisor/workers.js";
import { onCleanup, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * #498: when Claude Code's sandbox cannot start, every sandboxed command of the session fails the same
 * way. Orchid notices the first such tool result, records it once, and says the cause and what to do:
 * a worker ends as failed (not "done" and blocked), and the orchestrator's case is told to the owner.
 */

/** The tool result from the owner's worker transcript, as the SDK streams it. */
const OWNER_TEXT = "Sandbox is required but failed to initialize: Failed to create bridge sockets after 5 attempts. Restart to retry. Running it outside the sandbox (dangerouslyDisableSandbox) is not allowed either.";
const toolResult = (content: unknown, isError = true, parent: string | null = null) =>
  ({ type: "user", parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: isError, content }] } }) as unknown as SDKMessage;

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("recognising a sandbox that did not start (#498)", () => {
  it("reads Claude Code's reason from the failing tool result, without its advice", () => {
    expect(sandboxFailureOf(toolResult(OWNER_TEXT))).toBe("Failed to create bridge sockets after 5 attempts.");
    expect(sandboxFailureOf(toolResult([{ type: "text", text: OWNER_TEXT }]))).toBe("Failed to create bridge sockets after 5 attempts.");
    // A subagent's command runs in the same sandbox.
    expect(sandboxFailureOf(toolResult(OWNER_TEXT, true, "toolu_parent"))).toBe("Failed to create bridge sockets after 5 attempts.");
  });

  it("ignores ordinary failures and successful results, and a command's output that quotes the error", () => {
    expect(sandboxFailureOf(toolResult("Exit code 1\nfatal: not a git repository"))).toBeUndefined();
    // A failing test, a log or text in the repository that quotes Claude Code's error is the command's output, not the sandbox's end.
    expect(sandboxFailureOf(toolResult(`Exit code 1\nFAIL test/x.test.ts\nexpected '${OWNER_TEXT}' to be undefined`))).toBeUndefined();
    expect(sandboxFailureOf(toolResult([{ type: "text", text: `Exit code 1\n${OWNER_TEXT}` }]))).toBeUndefined();
    expect(sandboxFailureOf(toolResult(OWNER_TEXT, false))).toBeUndefined();
    // Anchored at the first block, which must be text: a leading image does not let a later block count as the start.
    expect(sandboxFailureOf(toolResult([{ type: "image", source: {} }, { type: "text", text: OWNER_TEXT }]))).toBeUndefined();
    expect(sandboxFailureOf(toolResult([{ type: "text", text: "Exit code 1" }, { type: "text", text: OWNER_TEXT }]))).toBeUndefined();
    // Only a Bash call's result, once the session knows its Bash calls (toolu_1 here).
    expect(sandboxFailureOf(toolResult(OWNER_TEXT), new Set(["toolu_1"]))).toBe("Failed to create bridge sockets after 5 attempts.");
    expect(sandboxFailureOf(toolResult(OWNER_TEXT), new Set(["toolu_other"]))).toBeUndefined();
    expect(sandboxFailureOf({ type: "user", message: { role: "user", content: "plain text" } } as unknown as SDKMessage)).toBeUndefined();
  });

  it("names the bridge, socat and orchid doctor for a bridge failure, and a bug when the temp folder is too long", () => {
    const fits = "/tmp/orchid-tmp-1000/0123456789abcdef/worker-1";
    expect(sandboxStartFailure("worker", "Failed to create bridge sockets after 5 attempts.", fits, "linux")).toMatch(/network bridge \(socat\) in \/tmp\/orchid-tmp-1000.*orchid doctor/);
    const long = "/home/deck/Desktop/claude-test/lint checker tests/orchid-full-worktrees/.agent-cache/worker-1/tmp";
    const text = sandboxStartFailure("worker", "Failed to create bridge sockets after 5 attempts.", long, "linux");
    expect(text).toMatch(/leaves no room for the sandbox's sockets \(72 bytes at most here\).*a bug/);
    // Never "move your project": the owner never chooses that folder.
    expect(text).not.toMatch(/move/i);
    expect(sandboxStartFailure("orchestrator", "Failed to create bridge sockets after 5 attempts.", "/tmp", "linux")).toMatch(/^The orchestrator's sandbox did not start.*then restart Orchid\.$/);
  });
});

describe("a worker whose sandbox did not start (#498)", () => {
  it("ends as failed with the cause, recorded once, and runs nothing more", async () => {
    const t = poolSetup();
    const { project, runner, ended, pool } = t;
    runner.script = (_m, s) => {
      s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
      s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
      s.emit({ type: "text", text: "Every command failed, so I am blocked." });
    };
    await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(project.ledger.getAgent("wa")!.status).toBe("failed");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ ok: false, cause: "sandbox" });
    expect(ended[0]!.error).toMatch(/^its sandbox did not start, so none of its commands could run: .*bridge sockets.*orchid doctor.*start the worker again\.$/);
    expect(project.ledger.listEvents({ kind: "worker.sandbox_failed" })).toHaveLength(1);
    expect(runner.current!.closed).toBe(true);
    expect(pool.list()).toEqual([]);
  });

  it("is no failed attempt: the task waits paused, and no fresh agent is started for it (#500 builds on this)", async () => {
    const { project, runner, pool } = poolSetup();
    runner.script = (_m, s) => s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
    await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    const agent = project.ledger.getAgent("wa")!;
    expect(agent.status).toBe("failed");
    expect(endedByEnvironment(project.ledger, agent)).toBe(true);
    expect(failedAttempts(project.ledger, "T1")).toEqual([]);
    expect(project.ledger.getTask("T1")).toMatchObject({ status: "paused" });
    expect(project.ledger.getTask("T1")!.owner_agent ?? null).toBeNull();
    expect(healAfterFailure(project.ledger, DEFAULT_CONFIG, agent, "failed")).toEqual({ action: "none" });
    expect(project.ledger.listEvents({ kind: "task.respawn" })).toEqual([]);
    expect(project.ledger.listEvents({ kind: "worker.sandbox_failed" })).toHaveLength(1);
  });

  it("still counts the same agent's later session that fails in its work", async () => {
    const { project, runner, pool } = poolSetup();
    runner.script = (_m, s) => s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
    await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    project.ledger.updateTask("T1", { status: "running" });
    // The machine was fixed (#500's re-check cleared the hold); its next session fails in its work.
    clearEnvHold(project.ledger, "sandbox", "fixed");
    runner.script = (_m, s) => s.crash("process exited with code 1");
    await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(failedAttempts(project.ledger, "T1").map((a) => a.id)).toEqual(["wa"]);
  });
});

/** A worker pool for one project with implementer wa on task T1. */
function poolSetup() {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner();
  const ended: WorkerEnd[] = [];
  const pool = new WorkerPool({
    project,
    config: DEFAULT_CONFIG,
    runner,
    pluginDir: () => path.resolve("plugin"),
    serve: (socket, bound) => serveAgents(socket, async () => 0, { bound }),
    hooks: () => ({ canUseTool: async () => ({ allow: true }), onSkill: () => {}, afterBash: () => undefined }),
    ended: (e) => ended.push(e),
  });
  onCleanup(() => pool.stopAll().then(() => undefined));
  const place = path.join(worktreesRoot(repo), "a");
  mkdirSync(place, { recursive: true });
  project.ledger.addTask({ id: "T1", title: "one", status: "running" });
  project.ledger.registerAgent({ id: "wa", role: "worker", task_id: "T1", worktree_path: place, status: "queued" });
  return { project, runner, ended, pool };
}

describe("the orchestrator, told of a worker whose sandbox did not start (#498)", () => {
  it("gets the cause and that the task is paused, and starts no fresh agent for it", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner((_m, s) => {
      if (s.options.env.ORCHID_ROLE === "worker") s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
    });
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10 });
    await supervisor.start();
    const orchestrator = runner.sessions[0]!;
    const place = path.join(worktreesRoot(repo), "a");
    mkdirSync(place, { recursive: true });
    project.ledger.addTask({ id: "T1", title: "one", status: "running" });
    project.ledger.registerAgent({ id: "wa", role: "worker", task_id: "T1", worktree_path: place, status: "queued" });
    await supervisor.startWorker({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    const told = orchestrator.received.filter((m) => m.includes("worker wa stopped"));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/bridge sockets.*Orchid holds T1 until it is fixed and refuses every worker start meanwhile/);
    expect(project.ledger.listEvents({ kind: "task.respawn" })).toEqual([]);
    expect(project.ledger.getTask("T1")!.status).toBe("paused");
    await supervisor.stop();
  });
});

describe("an orchestrator whose sandbox did not start (#498)", () => {
  it("tells the owner the cause once and records it", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner((_m, s) => s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." }));
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10 });
    const alerts: string[] = [];
    supervisor.on({ alert: (t) => alerts.push(t) });
    await supervisor.start();
    await settle();
    expect(alerts.filter((a) => a.startsWith("The orchestrator's sandbox did not start"))).toHaveLength(1);
    expect(project.ledger.listEvents({ kind: "orchestrator.sandbox_failed" })).toHaveLength(1);
    await supervisor.stop();
  });
});
