import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { HANDLERS, type HookPayload } from "../../src/hooks/handlers.js";
import { setTaskKind } from "../../src/ledger/spec.js";
import { countSpikeCall, SPIKE_BUDGET_REACHED } from "../../src/streams/spike.js";
import { addWorktree, tempRepo, testProject } from "../helpers.js";

/**
 * A spike's budget (#136): at `spikes.budget` its agent is told once to record its finding and
 * stop, and the stream's thread gets one line. Nothing is stopped or blocked.
 */

const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };

async function setup(budget = { minutes: 45, toolCalls: 3 }) {
  const repo = tempRepo();
  const wt = addWorktree(repo, "wt-try");
  const project = testProject(repo);
  const ledger = project.ledger;
  ledger.addStream({ id: "try-ui", display_name: "Try the layout", worktree: wt });
  ledger.addTask({ id: "S1", title: "Try the layout", stream_id: "try-ui", status: "running" });
  setTaskKind(ledger, "S1", "spike");
  ledger.registerAgent({ role: "worker", id: "a7", task_id: "S1", stream_id: "try-ui", worktree_path: wt, session_id: "sub-7", status: "running" });
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  const bot = new ControlBot(client, { ownerId: "owner-1", project, pollMs: 0 });
  await bot.start();
  const config: OrchidConfig = { ...DEFAULT_CONFIG, spikes: { budget } };
  const pre = (payload: HookPayload) => HANDLERS["pre-tool-use"]({ agent_id: "sub-7", cwd: wt, ...payload }, { project, config, env: {} });
  const call = () => pre({ tool_name: "Grep", tool_input: { pattern: "x" } });
  const context = (r: { stdout?: string; exitCode: number }): string | undefined => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext : undefined);
  return { ledger, client, bot, call, context, thread: () => client.posts.find((p) => p.title === "Try the layout") };
}

describe("a spike's budget", () => {
  it("tells the agent once at the tool-call budget, posts one thread line, and never blocks", async () => {
    const t = await setup();
    const results = [];
    for (let i = 0; i < 6; i++) results.push(t.call());
    // Every call goes through.
    for (const r of results) {
      expect(r.exitCode).toBe(0);
      expect(r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision : undefined).not.toBe("deny");
    }
    const told = results.map(t.context);
    expect(told.slice(0, 2)).toEqual([undefined, undefined]);
    expect(told[2]).toContain("spike S1 has reached its budget");
    expect(told[2]).toContain('orchid task done S1 --finding "<what you learned>"');
    expect(told.slice(3)).toEqual([undefined, undefined, undefined]);
    expect(t.ledger.eventsSince(0, SPIKE_BUDGET_REACHED)).toHaveLength(1);
    await t.bot.sync();
    await t.bot.sync();
    const lines = (t.thread()?.messages ?? []).filter((m) => m.includes("reached its budget"));
    expect(lines).toEqual(["Spike S1 reached its budget (45 minutes or 3 tool calls). a7 was told to record its finding and stop; nothing was stopped."]);
    expect(t.ledger.getAgent("a7")!.status).toBe("running");
  });

  it("tells the agent once at the time budget, on a fake clock", async () => {
    const t = await setup({ minutes: 45, toolCalls: 1000 });
    const agent = t.ledger.getAgent("a7")!;
    const start = Date.parse("2026-12-08T10:00:00Z");
    const budget = { minutes: 45, toolCalls: 1000 };
    expect(countSpikeCall(t.ledger, budget, agent, "orchid", start)).toBeUndefined();
    expect(countSpikeCall(t.ledger, budget, agent, "orchid", start + 44 * 60_000)).toBeUndefined();
    expect(countSpikeCall(t.ledger, budget, agent, "orchid", start + 45 * 60_000)).toContain("it is at 45 minutes and 3 calls");
    expect(countSpikeCall(t.ledger, budget, agent, "orchid", start + 90 * 60_000)).toBeUndefined();
    expect(t.ledger.eventsSince(0, SPIKE_BUDGET_REACHED)).toHaveLength(1);
  });

  it("counts nothing for a task that is not a spike", async () => {
    const t = await setup({ minutes: 45, toolCalls: 1 });
    setTaskKind(t.ledger, "S1", "normal");
    for (let i = 0; i < 3; i++) expect(t.context(t.call())).toBeUndefined();
    expect(t.ledger.getSetting("spike.calls:S1")).toBeUndefined();
  });
});
