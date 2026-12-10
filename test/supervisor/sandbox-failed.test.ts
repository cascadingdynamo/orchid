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

  it("ignores ordinary failures and successful results", () => {
    expect(sandboxFailureOf(toolResult("Exit code 1\nfatal: not a git repository"))).toBeUndefined();
    expect(sandboxFailureOf(toolResult(OWNER_TEXT, false))).toBeUndefined();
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
    project.ledger.registerAgent({ id: "wa", role: "worker", worktree_path: place, status: "queued" });
    runner.script = (_m, s) => {
      s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
      s.emit({ type: "sandbox_failed", error: "Failed to create bridge sockets after 5 attempts." });
      s.emit({ type: "text", text: "Every command failed, so I am blocked." });
    };
    await pool.start({ agent: "wa", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(project.ledger.getAgent("wa")!.status).toBe("failed");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ ok: false });
    expect(ended[0]!.error).toMatch(/^its sandbox did not start, so none of its commands could run: .*bridge sockets.*orchid doctor.*start the worker again\.$/);
    const events = project.ledger.listEvents({ kind: "worker.sandbox_failed" });
    expect(events).toHaveLength(1);
    expect(runner.current!.closed).toBe(true);
    expect(pool.list()).toEqual([]);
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
