import { setPaused } from "../../src/actors/index.js";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OWNER } from "../../src/authority/index.js";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { Project } from "../../src/ledger/project.js";
import { FakeSessionRunner, type FakeScript, type FakeSession } from "../../src/supervisor/fake.js";
import { boundaryFraction, plainTimestamps, type ClearReason } from "../../src/supervisor/supervisor.js";
import { runningTicks } from "../../src/db/ticks.js";
import { bashPath, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";
import { sessionPath } from "../../src/shell/command-name.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function setup(script: FakeScript = () => {}, config: Partial<OrchidConfig> = {}) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner(script);
  const supervisor = testSupervisor({
    project,
    // Most tests here exercise the clear triggers, so they start with no compaction allowance.
    config: { ...DEFAULT_CONFIG, compactionsAllowed: { orchestrator: 0, stream: 0 }, ...config },
    runner,
    checkpointTimeoutMs: 500,
    restartDelayMs: 5,
    idleCheckMs: 10,
  });
  const alerts: string[] = [];
  const clears: { reason: ClearReason; checkpoint: string }[] = [];
  const texts: string[] = [];
  supervisor.on({
    alert: (t) => alerts.push(t),
    cleared: (c) => clears.push(c),
    text: (t) => texts.push(t),
  });
  return { repo, project, runner, supervisor, alerts, clears, texts, ledger: project.ledger };
}

/** A well-behaved orchestrator: answers checkpoint requests by writing one. */
function obedient(project: () => Project, extra?: FakeScript): FakeScript {
  return async (message, session) => {
    if (message.includes("checkpoint now")) {
      project().ledger.addCheckpoint({ note: `Checkpoint from ${session.options.sessionId}`, next_steps: ["keep going"] });
      session.emit({ type: "text", text: "Checkpoint saved." });
      return;
    }
    await extra?.(message, session);
  };
}

describe("Supervisor", () => {
  it("stops its timers instead of throwing when the ledger closes under it (#178)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const t = setup();
      await t.supervisor.start();
      expect(runningTicks().map((k) => k.label)).toEqual(expect.arrayContaining(["supervisor idle", "supervisor backup"]));
      t.project.close();
      expect(() => vi.advanceTimersByTime(60 * 60_000)).not.toThrow();
      expect(runningTicks().filter((k) => k.label.startsWith("supervisor"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears every timer on stop", async () => {
    const t = setup();
    await t.supervisor.start();
    await t.supervisor.stop();
    expect(runningTicks().filter((k) => k.label.startsWith("supervisor"))).toEqual([]);
  });

  it("starts the orchestrator with a prompt built from the ledger and the supervisor env", async () => {
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "Write the parser" });
    await t.supervisor.start();
    const s = t.runner.current!;
    expect(s.options.systemPromptAppend).toContain("You are the Orchid orchestrator");
    expect(s.options.systemPromptAppend).toContain("Write the parser");
    expect(s.options.env).toMatchObject({ ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1", ORCHID_SESSION_ID: s.options.sessionId });
    // Agents' git finds no repository an agent planted as plain files (#164).
    const env = s.options.env;
    const keys = Array.from({ length: Number(env.GIT_CONFIG_COUNT) || 0 }, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}=${env[`GIT_CONFIG_VALUE_${i}`]}`);
    expect(keys).toContain("safe.bareRepository=explicit");
    expect(t.ledger.getSession(s.options.sessionId)).toMatchObject({ source: "startup", ended_at: null });
    await t.supervisor.stop();
    expect(t.ledger.getSession(s.options.sessionId)!.end_reason).toBe("stop");
  });

  it("starts the orchestrator on its role's model and records why (#256); unset keeps the model setting", async () => {
    const plain = setup(() => {}, { model: "claude-opus-5" });
    await plain.supervisor.start();
    const p = plain.runner.current!;
    expect(p.options.model).toBe("claude-opus-5");
    expect(p.options.fallbackModel).toBeUndefined();
    expect(plain.ledger.getSession(p.options.sessionId)).toMatchObject({ source: "startup", model: "claude-opus-5", model_reason: "the model setting", role: "orchestrator" });
    await plain.supervisor.stop();

    const t = setup(() => {}, { models: { tiers: { small: "haiku", standard: "sonnet", strong: "claude-opus-5-5", top: "fable" }, roles: {}, floor: "strong", criticalAreas: [], allowTop: false } });
    await t.supervisor.start();
    const s = t.runner.current!;
    expect(s.options.model).toBe("claude-opus-5-5");
    expect(t.ledger.getSession(s.options.sessionId)).toMatchObject({ source: "startup", model: "claude-opus-5-5", model_reason: "role default (orchestrator: strong)", role: "orchestrator" });
    await t.supervisor.stop();
  });

  it("while models are set, holds the orchestrator's subagents to its model and clears an inherited subagent model (#256)", async () => {
    process.env.CLAUDE_CODE_SUBAGENT_MODEL = "haiku";
    process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL = "haiku";
    try {
      const t = setup(() => {}, { models: { tiers: { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" }, roles: {}, floor: "strong", criticalAreas: [], allowTop: false } });
      await t.supervisor.start();
      const env = t.runner.current!.options.env;
      expect(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
      expect(env.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBe("1");
      expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
      expect(env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL).toBeUndefined();
      await t.supervisor.stop();

      const plain = setup(() => {});
      await plain.supervisor.start();
      const before = plain.runner.current!.options.env;
      expect(before.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBeUndefined();
      expect(before.CLAUDE_CODE_SUBAGENT_MODEL).toBe("haiku");
      await plain.supervisor.stop();
    } finally {
      delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      delete process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL;
      }
    });

  it("starts the orchestrator, and so its workers, without CDPATH (#226 round 9)", async () => {
    process.env.CDPATH = "/tmp";
    try {
      const t = setup();
      await t.supervisor.start();
      const env = t.runner.current!.options.env;
      expect("CDPATH" in env && env.CDPATH !== undefined).toBe(false);
      await t.supervisor.stop();
    } finally {
      delete process.env.CDPATH;
    }
  });

  it("removes API key variables from the orchestrator's environment unless API billing is allowed", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      const t = setup();
      await t.supervisor.start();
      const env = t.runner.current!.options.env;
      expect("ANTHROPIC_API_KEY" in env && env.ANTHROPIC_API_KEY !== undefined).toBe(false);
      expect(env.HOME).toBe(process.env.HOME);
      await t.supervisor.stop();

      const allowed = setup(() => {}, { allowApiBilling: true });
      await allowed.supervisor.start();
      expect(allowed.runner.current!.options.env.ANTHROPIC_API_KEY).toBe("sk-test-not-real");
      await allowed.supervisor.stop();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("never gives an agent session a GitHub login: not Orchid's narrow token, not the owner's (#80)", async () => {
    const FAKE = "github_pat_FAKE_for_tests_only_supervisor";
    const file = path.join(tempDir(), ".env");
    writeFileSync(file, `ORCHID_GITHUB_TOKEN=${FAKE}\n`);
    const vars = { ORCHID_ENV_FILE: file, ORCHID_GITHUB_TOKEN: FAKE, GH_TOKEN: FAKE, GITHUB_TOKEN: FAKE, GH_ENTERPRISE_TOKEN: FAKE, GITHUB_ENTERPRISE_TOKEN: FAKE };
    Object.assign(process.env, vars);
    try {
      const t = setup();
      await t.supervisor.start();
      const env = t.runner.current!.options.env;
      for (const k of ["ORCHID_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) expect(env[k], k).toBeUndefined();
      expect(Object.values(env).some((v) => v?.includes(FAKE))).toBe(false);
      expect(JSON.stringify(t.runner.current!.options)).not.toContain(FAKE);
      await t.supervisor.stop();
    } finally {
      for (const k of Object.keys(vars)) delete process.env[k];
    }
  });

  it("answers permission requests itself, alerts once per kind of denial, and logs every one", async () => {
    const t = setup();
    await t.supervisor.start();
    const s = t.runner.current!;
    // Plain `orchid` needs no shim; on Linux Orchid's bwrap goes first (#629).
    const bin = s.options.env.PATH!.split(path.delimiter)[0]!;
    const shim = process.platform === "linux" && existsSync(path.join(bin, "bwrap"));
    expect(s.options.env.PATH).toBe(shim ? sessionPath(bin) : sessionPath());
    if (shim) expect(existsSync(path.join(bin, "orchid"))).toBe(false);
    const ask = s.options.canUseTool!;
    expect(await ask("Bash", { command: "orchid status" }, {})).toEqual({ allow: true });
    const denied = await ask("Bash", { command: "npm install left-pad" }, {});
    expect(denied.allow).toBe(false);
    await ask("Bash", { command: "npm install left-pad" }, {});
    expect(t.alerts.filter((a) => a.includes("npm install left-pad"))).toHaveLength(1);
    expect(t.ledger.listEvents({ kind: "permission.denied" })).toHaveLength(2);
    await t.supervisor.stop();
  });

  it("a refused line's secret reaches neither the owner's alert nor the ledger; the agent's refusal is unchanged (#508)", async () => {
    const t = setup();
    const briefs: string[] = [];
    t.supervisor.on({ alert: (_t, o) => void (o?.brief && briefs.push(o.brief)) });
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    const ghp = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const curl = await ask("Bash", { command: `curl -H 'Authorization: Bearer ${jwt}' https://api.example.com` }, {});
    const env = await ask("Bash", { command: `GITHUB_TOKEN=${ghp} npm publish` }, {});
    // What gets refused, and what the agent is told, does not change: it wrote the line.
    expect(curl).toMatchObject({ allow: false, message: expect.stringContaining(jwt) });
    expect(env.allow).toBe(false);
    // The legitimate counterpart still runs.
    expect(await ask("Bash", { command: "orchid status" }, {})).toEqual({ allow: true });
    const shown = JSON.stringify([t.alerts, briefs, t.ledger.listEvents({ kind: "permission.denied" })]);
    expect(t.alerts.some((a) => a.includes("Authorization: Bearer [redacted]"))).toBe(true);
    for (const secret of [jwt, ghp, jwt.slice(0, 12), ghp.slice(0, 12)]) expect(shown).not.toContain(secret);
    expect(t.ledger.listEvents({ kind: "permission.denied" })).toHaveLength(2);
    await t.supervisor.stop();
  });

  it("lets a worker redirect output into its own worktree, found through the ledger", async () => {
    const t = setup();
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    const wt = tempDir();
    t.ledger.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt });
    // The command runs with the worker's own identity in front (src/authority/actor.ts).
    expect(await ask("Bash", { command: `git log > ${bashPath(wt)}/log.txt` }, { agentId: "sub-1" })).toEqual({
      allow: true,
      updatedInput: { command: `export ORCHID_ROLE=worker ORCHID_SESSION_ID='sub-1' ORCHID_AGENT_ID='w1'\ngit log > ${bashPath(wt)}/log.txt` },
    });
    // The hook may have tagged it already: judged as written, tagged once.
    const tagged = `export ORCHID_ROLE=worker ORCHID_SESSION_ID='sub-1' ORCHID_AGENT_ID='w1'\ngit status`;
    expect(await ask("Bash", { command: tagged }, { agentId: "sub-1" })).toEqual({ allow: true, updatedInput: { command: tagged } });
    expect((await ask("Bash", { command: `git log > ${bashPath(wt)}/log.txt` }, { agentId: "sub-other" })).allow).toBe(false);
    await t.supervisor.stop();
  });

  it("puts a shim for the configured command on PATH and uses it in the checkpoint request", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(obedient(() => t.project, (m, s) => s.setUsage(m.startsWith("Orchid") ? 0.2 : 0.7)), { hookCommand: "node /opt/orchid/main.js" });
    await t.supervisor.start();
    const s = t.runner.current!;
    expect(s.options.env.PATH!.split(path.delimiter)[0]).toBe(path.join(t.project.paths.dir, "bin"));
    expect(s.options.env.PATH).toBe(sessionPath(path.join(t.project.paths.dir, "bin")));
    expect(s.options.systemPromptAppend).toContain("`node /opt/orchid/main.js status`");
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.sendFromHuman("work");
    await waitFor(() => t.clears.length === 1, "clear");
    expect(s.received.find((m) => m.includes("checkpoint now"))).toContain("`node /opt/orchid/main.js checkpoint");
    expect(t.ledger.getSession(s.options.sessionId)!.tokens_at_end).toBe(140000);
    await t.supervisor.stop();
    expect(t.ledger.getSession(t.runner.current!.options.sessionId)!.tokens_at_end).not.toBeNull();
  });

  it("clears at the context threshold: checkpoint, verify, close, reload with the checkpoint", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(obedient(() => t.project, (m, s) => s.setUsage(m.startsWith("Orchid") ? 0.2 : 0.65)));
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.sendFromHuman("do some big work");
    await waitFor(() => t.runner.sessions.length === 2, "a second session");
    const [first, second] = t.runner.sessions as [FakeSession, FakeSession];
    expect(first.received.at(-1)).toContain("orchid checkpoint");
    expect(first.closed).toBe(true);
    expect(t.ledger.getSession(first.options.sessionId)!.end_reason).toBe("clear");
    expect(second.options.systemPromptAppend).toContain(`Checkpoint from ${first.options.sessionId}`);
    expect(t.clears[0]).toMatchObject({ reason: "context", checkpoint: "agent" });
    await t.supervisor.stop();
  });

  it("does not clear on the threshold when no checkpoint is written, then forces it the second time", async () => {
    const t = setup((m, s) => s.setUsage(m.startsWith("Orchid") ? 0.2 : 0.7)); // never checkpoints
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.sendFromHuman("work");
    await waitFor(() => t.alerts.some((a) => a.includes("was not cleared")), "first refusal");
    expect(t.runner.sessions).toHaveLength(1);
    // The next turn triggers again; the second failure forces an automatic checkpoint.
    t.supervisor.sendFromHuman("carry on");
    await waitFor(() => t.runner.sessions.length === 2, "forced clear", 5000);
    expect(t.clears[0]).toMatchObject({ reason: "context", checkpoint: "auto" });
    expect(t.ledger.latestCheckpoint()!.source).toBe("auto");
    await t.supervisor.stop();
  });

  it("warns once instead of looping when a fresh session starts above the threshold", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(obedient(() => t.project, (_m, s) => s.setUsage(0.8)));
    await t.supervisor.start();
    for (let i = 0; i < 3; i++) {
      await waitFor(() => !t.supervisor.status().turnActive, "turn");
      t.supervisor.sendFromHuman(`more ${i}`);
    }
    await waitFor(() => !t.supervisor.status().turnActive, "turn");
    expect(t.clears).toHaveLength(0);
    expect(t.alerts.filter((a) => a.includes("already uses 80%"))).toHaveLength(1);
    await t.supervisor.stop();
  });

  it("clears after a compaction instead of letting a second one happen", async () => {
    let t!: ReturnType<typeof setup>;
    let compacted = false;
    t = setup(
      obedient(() => t.project, (_m, s) => {
        if (!compacted) {
          compacted = true;
          s.emit({ type: "compacted", trigger: "auto", preTokens: 150_000 });
        }
      }),
    );
    await t.supervisor.start();
    await waitFor(() => t.clears.length === 1, "clear");
    expect(t.clears[0]!.reason).toBe("compaction");
    expect(t.ledger.getSession(t.runner.sessions[0]!.options.sessionId)!.compactions).toBe(1);
    await t.supervisor.stop();
  });

  it("lets a session compact up to the allowance, ignores the context threshold meanwhile, then clears", async () => {
    let t!: ReturnType<typeof setup>;
    let turn = 0;
    t = setup(
      obedient(() => t.project, (_m, s) => {
        turn++;
        s.setUsage(0.9); // over the threshold the whole time
        if (turn === 2 || turn === 4) s.emit({ type: "compacted", trigger: "auto", preTokens: 900_000 });
      }),
      { compactionsAllowed: { orchestrator: 2, stream: 2 } },
    );
    await t.supervisor.start();
    for (let i = 0; i < 4; i++) {
      await waitFor(() => !t.supervisor.status().turnActive, `turn ${i + 1}`);
      if (i < 3) t.supervisor.sendFromHuman(`message ${i}`);
    }
    await waitFor(() => t.clears.length === 1, "clear after the second compaction");
    expect(t.clears[0]!.reason).toBe("compaction");
    expect(turn).toBeGreaterThanOrEqual(4);
    expect(t.ledger.getSession(t.runner.sessions[0]!.options.sessionId)!.compactions).toBe(2);
    await t.supervisor.stop();
  });

  it("does not clear after one compaction while the allowance has room", async () => {
    let t!: ReturnType<typeof setup>;
    let compacted = false;
    t = setup(
      obedient(() => t.project, (_m, s) => {
        if (!compacted) {
          compacted = true;
          s.emit({ type: "compacted", trigger: "auto", preTokens: 150_000 });
        }
      }),
      { compactionsAllowed: { orchestrator: 2, stream: 2 } },
    );
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.sendFromHuman("carry on");
    await waitFor(() => t.runner.current!.received.includes("carry on") && !t.supervisor.status().turnActive, "second turn");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.clears).toHaveLength(0);
    await t.supervisor.stop();
  });

    it("takes the threshold in tokens when configured, and says once what the settings mean for the window", async () => {
    let t!: ReturnType<typeof setup>;
    // 400k window: 60% would be 240k, but contextThresholdTokens puts the clear at 100k.
    t = setup(
      obedient(() => t.project, (m, s) => {
        s.usage = m.startsWith("Orchid") ? { fraction: 0.1, totalTokens: 40_000, maxTokens: 400_000 } : { fraction: 0.3, totalTokens: 120_000, maxTokens: 400_000 };
      }),
      { contextThresholdTokens: 100_000 },
    );
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.sendFromHuman("work");
    await waitFor(() => t.clears.length === 1, "clear at 100k tokens");
    expect(t.clears[0]!.reason).toBe("context");
    const described = t.alerts.filter((a) => a.startsWith("Context window:"));
    expect(described).toEqual(["Context window: 400k tokens. The orchestrator clears at 100k tokens (25%) and after any compaction, and at a task boundary once it uses 60k (15%). It now uses 40k."]);
    await t.supervisor.stop();
  });

    it("clears when the PreCompact hook asks for it through the ledger", async () => {
    let t!: ReturnType<typeof setup>;
    let asked = false;
    t = setup(
      obedient(() => t.project, () => {
        if (!asked) {
          asked = true;
          t.ledger.logEvent("clear.requested", { reason: "compaction" }, "hook");
        }
      }),
    );
    await t.supervisor.start();
    await waitFor(() => t.clears.length === 1, "clear");
    expect(t.clears[0]!.reason).toBe("compaction");
    await t.supervisor.stop();
  });

  it("clears at a task boundary once a delegation round has finished", async () => {
    let t!: ReturnType<typeof setup>;
    let round = 0;
    t = setup(
      obedient(() => t.project, (_m, s) => {
        s.setUsage(0.3);
        if (round++ === 0) {
          const a = t.ledger.registerAgent({ role: "worker", status: "running" });
          t.ledger.updateAgent(a.id, { status: "done", last_summary: "merged" });
        }
      }),
    );
    await t.supervisor.start();
    await waitFor(() => t.clears.length === 1, "clear");
    expect(t.clears[0]!.reason).toBe("task_boundary");
    await t.supervisor.stop();
  });

  // Class (#637): a clear threshold set as a fraction, read without regard to the real window.
  describe("task-boundary clear floor follows the real window (#637)", () => {
    function atBoundary(maxTokens: number) {
      let t!: ReturnType<typeof setup>;
      let round = 0;
      t = setup(
        obedient(() => t.project, (_m, s) => {
          s.usage = { fraction: 75_000 / maxTokens, totalTokens: 75_000, maxTokens };
          if (round++ === 0) {
            const a = t.ledger.registerAgent({ role: "worker", status: "running" });
            t.ledger.updateAgent(a.id, { status: "done", last_summary: "merged" });
          }
        }),
      );
      return t;
    }

    // 400k: 75k is 19%, over boundaryMinFraction, so only the floor holds the clear back.
    it.each([1_000_000, 400_000])("does not clear a %i-token-window orchestrator at 75k at a task boundary", async (window) => {
      const t = atBoundary(window);
      await t.supervisor.start();
      await waitFor(() => !t.supervisor.status().turnActive, "first turn");
      t.supervisor.sendFromHuman("carry on");
      await waitFor(() => t.runner.current!.received.includes("carry on") && !t.supervisor.status().turnActive, "second turn");
      await new Promise((r) => setTimeout(r, 50));
      expect(t.clears).toHaveLength(0);
      expect(t.alerts.find((a) => a.startsWith("Context window:"))).toContain(`at a task boundary once it uses 150k (${Math.round(15_000_000 / window)}%)`);
      await t.supervisor.stop();
    });

    it("clears a 200k-window orchestrator at 75k at a task boundary, as boundaryMinFraction says", async () => {
      const t = atBoundary(200_000);
      await t.supervisor.start();
      await waitFor(() => t.clears.length === 1, "clear");
      expect(t.clears[0]!.reason).toBe("task_boundary");
      expect(t.alerts.find((a) => a.startsWith("Context window:"))).toContain("at a task boundary once it uses 30k (15%)");
      await t.supervisor.stop();
    });

    it("keeps the floor only where it sits below the clear threshold", () => {
      expect(boundaryFraction(0.15, 0.6, 1_000_000)).toBe(0.15);
      expect(boundaryFraction(0.1, 0.6, 1_000_000)).toBe(0.15);
      expect(boundaryFraction(0.15, 0.6, 400_000)).toBe(0.375);
      expect(boundaryFraction(0.15, 0.6, 200_000)).toBe(0.15);
      expect(boundaryFraction(0.15, 0.6, undefined)).toBe(0.15);
    });

    it("records the window and the trigger in session.ended for every clear", async () => {
      const t = atBoundary(200_000);
      await t.supervisor.start();
      await waitFor(() => t.clears.length === 1, "clear");
      const ended = t.ledger.eventsSince(0, "session.ended");
      expect(ended.at(-1)!.payload).toMatchObject({ reason: "clear", trigger: "task_boundary", tokens_at_end: 75_000, window_tokens: 200_000 });
      await t.supervisor.stop();
      const stopped = t.ledger.eventsSince(0, "session.ended").at(-1)!.payload;
      expect(stopped).toMatchObject({ reason: "stop", trigger: "stop", window_tokens: 200_000 });
    });
  });

  it("does not treat a round as finished while another agent is still running", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(
      obedient(() => t.project, (_m, s) => {
        s.setUsage(0.3);
        t.ledger.registerAgent({ role: "worker", status: "running" });
        const done = t.ledger.registerAgent({ role: "worker", status: "running" });
        t.ledger.updateAgent(done.id, { status: "done" });
      }),
    );
    await t.supervisor.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(t.clears).toHaveLength(0);
    await t.supervisor.stop();
  });

  it("runs a manual /clear at the next turn boundary", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup(obedient(() => t.project));
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.supervisor.requestClear();
    await waitFor(() => t.clears.length === 1, "clear");
    expect(t.clears[0]!.reason).toBe("manual");
    await t.supervisor.stop();
  });

  it("passes an answer given outside Discord (CLI, dashboard) to the orchestrator, but not an old one", async () => {
    const t = setup();
    const old = t.ledger.askQuestion({ text: "Old?", recommend: "approve", why: "Test reason." });
    t.ledger.answerQuestion(old.id, "Long ago", OWNER);
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "idle");
    const q = t.ledger.askQuestion({ text: "Remove the worktrees?", recommend: "approve", why: "Test reason." });
    t.ledger.answerQuestion(q.id, "Keep them", OWNER);
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("Keep them")), "answer relayed");
    expect(t.runner.current!.received.join("\n")).not.toContain("Long ago");
    await t.supervisor.stop();
  });

  it("shows plain times in the terminal instead of Discord timestamp markup", () => {
    expect(plainTimestamps("Resets <t:1796497200:f> (<t:1796497200:R>, 2026-12-05 19:00 UTC).")).toBe("Resets 2026-12-05 19:00 UTC.");
    expect(plainTimestamps("Resuming at <t:1796497200:f>.")).toBe("Resuming at 2026-12-05 19:00 UTC.");
  });

  it("queues human messages during a turn and delivers them after", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup(async (m) => {
      if (m.startsWith("Orchid started")) await gate;
    });
    await t.supervisor.start();
    t.supervisor.sendFromHuman("how is it going?");
    expect(t.runner.current!.received).toHaveLength(1);
    release();
    await waitFor(() => t.runner.current!.received.includes("how is it going?"), "delivery");
    await t.supervisor.stop();
  });

  it("restarts after a crash with backoff, and halts after repeated crashes until resumed", async () => {
    const t = setup();
    await t.supervisor.start();
    t.runner.current!.crash();
    await waitFor(() => t.runner.sessions.length === 2, "restart");
    expect(t.ledger.getSession(t.runner.sessions[0]!.options.sessionId)!.end_reason).toBe("crash");
    t.runner.current!.crash();
    await waitFor(() => t.runner.sessions.length === 3, "second restart");
    t.runner.current!.crash();
    await waitFor(() => t.supervisor.state === "halted", "halt");
    expect(t.alerts.at(-1)).toMatch(/Stopped restarting/);
    await t.supervisor.resume();
    expect(t.runner.sessions).toHaveLength(4);
    expect(t.supervisor.state).toBe("running");
    await t.supervisor.stop();
  });

  it("records the last seen size and window in a crashed session's session.ended", async () => {
    const t = setup(obedient(() => t.project, (_m, s) => { s.usage = { fraction: 0.1, totalTokens: 20_000, maxTokens: 200_000 }; }));
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.runner.current!.crash();
    await waitFor(() => t.runner.sessions.length === 2, "restart");
    const ended = t.ledger.eventsSince(0, "session.ended").at(-1)!.payload;
    expect(ended).toMatchObject({ reason: "crash", tokens_at_end: 20_000, window_tokens: 200_000 });
    await t.supervisor.stop();
  });

  it("marks sessions left open by a dead supervisor as crashed on start", async () => {
    const t = setup();
    t.ledger.startSession("left-over", "startup");
    await t.supervisor.start();
    expect(t.ledger.getSession("left-over")!.end_reason).toBe("crash");
    expect(t.alerts[0]).toMatch(/never ended cleanly/);
    await t.supervisor.stop();
  });

  it("pause stops all Claude use and persists; resume picks the interrupted work up first (#120)", async () => {
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    const worker = t.ledger.registerAgent({ role: "worker", task_id: "T1", status: "running" });
    await t.supervisor.start();
    const first = t.runner.current!;
    await t.supervisor.pause();
    // The session closes, its workers with it; the running work is marked paused, with a checkpoint.
    expect(first.closed).toBe(true);
    expect(t.supervisor.state).toBe("paused");
    expect(t.ledger.getSetting("paused")).toBe("1");
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    expect(t.ledger.getAgent(worker.id)!.status).toBe("paused");
    expect(t.ledger.getSession(first.options.sessionId!)!.end_reason).toBe("stop");
    expect(t.ledger.latestCheckpoint()!.note).toMatch(/^The owner paused Orchid\. .*Interrupted tasks: T1\./);
    // No Claude starts while paused: not a queued message, not the supervisor's timer.
    t.supervisor.sendFromHuman("queued while paused");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.runner.sessions).toHaveLength(1);

    // A new supervisor process stays paused and starts nothing.
    const again = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner: t.runner });
    await again.start();
    expect(again.state).toBe("paused");
    expect(t.runner.sessions).toHaveLength(1);
    await t.supervisor.stop();

    // Resumed in the new process: the interrupted work comes from the ledger.
    await again.resume();
    expect(t.runner.sessions).toHaveLength(2);
    expect(t.runner.current!.options.firstMessage).toMatch(/after the owner's pause\. These tasks were interrupted and come first: T1\./);
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
    expect(t.ledger.getAgent(worker.id)).toMatchObject({ status: "abandoned", last_summary: "Interrupted by the owner's pause." });
    expect(t.ledger.getSetting("paused")).toBeUndefined();
    expect(t.ledger.getSetting("paused.work")).toBeUndefined();
    await again.stop();
  });

  it("a pause lifted with `orchid resume` while Orchid was stopped picks the interrupted work up at the next start (#120)", async () => {
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    const worker = t.ledger.registerAgent({ role: "worker", task_id: "T1", status: "running" });
    await t.supervisor.start();
    await t.supervisor.pause();
    await t.supervisor.stop();
    // The terminal's `orchid resume` with no daemon: only the stored pause changes.
    setPaused(t.ledger, false);

    const again = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner: t.runner });
    await again.start();
    expect(again.state).toBe("running");
    expect(t.runner.sessions).toHaveLength(2);
    expect(t.runner.current!.options.firstMessage).toMatch(/These tasks were interrupted and come first: T1\./);
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
    expect(t.ledger.getAgent(worker.id)!.status).toBe("abandoned");
    expect(t.ledger.getSetting("paused.work")).toBeUndefined();
    await again.stop();
  });

  it("starts no Claude once paused, on any path: a terminal pause the timer has not seen, a crash, pause racing resume (#120)", async () => {
    const t = setup();
    await t.supervisor.start();
    const alerts = t.alerts.length;
    // The terminal's pause lands in the ledger; the session then crashes before the timer looks.
    setPaused(t.ledger, true);
    t.runner.current!.crash("boom");
    await waitFor(() => t.supervisor.state === "paused", "paused");
    await new Promise((r) => setTimeout(r, 30));
    expect(t.runner.sessions).toHaveLength(1);
    expect(t.alerts.slice(alerts).join("\n")).not.toMatch(/Crash restart is off|Restarting in/);

    // Pause and resume in a row: the resume waits for the pause, so the work it lifts is there.
    await t.supervisor.resume();
    expect(t.runner.sessions).toHaveLength(2);
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    await Promise.all([t.supervisor.pause(), t.supervisor.resume()]);
    expect(t.supervisor.state).toBe("running");
    expect(t.runner.sessions).toHaveLength(3);
    expect(t.runner.current!.options.firstMessage).toMatch(/come first: T1/);
    expect(t.ledger.getTask("T1")!.status).toBe("ready");
    await t.supervisor.stop();
  });

  it("launch() itself refuses while paused: a clear after a terminal pause the timer has not seen starts no session (#120)", async () => {
    const t = setup(obedient(() => t.project));
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "first turn");
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    // The terminal's pause, written to the ledger only.
    setPaused(t.ledger, true);
    t.supervisor.requestClear();
    await waitFor(() => t.runner.sessions[0]!.closed, "old session closed");
    await waitFor(() => t.supervisor.state === "paused", "paused");
    await new Promise((r) => setTimeout(r, 30));
    expect(t.runner.sessions).toHaveLength(1);
    // What still showed running is held for the resume.
    expect(t.ledger.getTask("T1")!.status).toBe("paused");
    await t.supervisor.resume();
    expect(t.runner.sessions).toHaveLength(2);
    expect(t.runner.current!.options.firstMessage).toContain("come first: T1");
    await t.supervisor.stop();
  });

  it("a long run clears itself several times with no manual handoff", async () => {
    let t!: ReturnType<typeof setup>;
    let usage = 0.1;
    let worked = 0;
    t = setup(
      obedient(() => t.project, (m, s) => {
        worked++;
        usage += 0.1;
        if (m.startsWith("Orchid reloaded")) usage = 0.1;
        s.setUsage(usage);
        s.emit({ type: "text", text: `turn ${worked}` });
      }),
    );
    await t.supervisor.start();
    // Turns go on until the fourth clear, not for a fixed count: each reload remakes the
    // orchestrator's place with real git (about 40 processes), and seven reloads where four
    // prove the point put the test at half its time budget on an idle machine (#218).
    const idle = () => !t.supervisor.status().turnActive && t.supervisor.state === "running";
    for (let i = 0; t.clears.length < 4; i++) {
      expect(i, "turns before the fourth clear").toBeLessThan(30);
      await waitFor(idle, `turn ${i}`);
      t.supervisor.sendFromHuman(`keep going ${i}`);
    }
    await waitFor(idle, "the last reload");
    expect(t.clears.every((c) => c.checkpoint === "agent")).toBe(true);
    const ids = t.runner.sessions.map((s) => s.options.sessionId);
    expect(new Set(ids).size).toBe(ids.length);
    // Every reload got the previous session's checkpoint.
    for (let i = 1; i < t.runner.sessions.length; i++) {
      expect(t.runner.sessions[i]!.options.systemPromptAppend).toContain(`Checkpoint from ${ids[i - 1]}`);
    }
    await t.supervisor.stop();
  });
});
