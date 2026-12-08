import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { worktreesRoot } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { monthOf } from "../../src/streams/spend.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { bashPath, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

const isWorker = (s: FakeSession) => s.options.env.ORCHID_ROLE === "worker";
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function setup(workerScript: (message: string, s: FakeSession) => void | Promise<void> = () => {}) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner((m, s) => (isWorker(s) ? workerScript(m, s) : undefined));
  const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 60_000, pluginDir: path.resolve("plugin"), approvalWaitMs: 50, approvalPollMs: 10 });
  const place = path.join(worktreesRoot(repo), "s1");
  mkdirSync(place, { recursive: true });
  project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
  await supervisor.start();
  await settle();
  const orchestrator = runner.current!;
  const workers = () => runner.sessions.filter(isWorker);
  return { repo, project, ledger: project.ledger, runner, supervisor, place, orchestrator, workers };
}

describe("workers in sessions of their own, under the supervisor (#106)", () => {
  it("lets the orchestrator start only untagged Explore and Plan subagents", async () => {
    const t = await setup();
    const ask = t.orchestrator.options.canUseTool!;
    const refused = await ask("Agent", { subagent_type: "orchid:implementer", prompt: "[orchid:w1] go" }, {});
    expect(refused).toMatchObject({ allow: false });
    expect((refused as { message: string }).message).toContain("orchid agent start <id> --type <type> --prompt -");
    // Anything else is refused too: a general-purpose or untyped spawn, and a reading type carrying a worker's tag.
    for (const input of [{ subagent_type: "general-purpose", prompt: "[orchid:w1] go" }, { prompt: "[orchid:w1] go" }, { subagent_type: "general-purpose", prompt: "go" }, { subagent_type: "Explore", description: "[orchid:w1]", prompt: "go" }]) {
      expect(await ask("Agent", input, {})).toMatchObject({ allow: false });
    }
    expect(t.ledger.getAgent("w1")!.status).toBe("queued");
    expect(await ask("Agent", { subagent_type: "Explore", prompt: "find the parser" }, {})).toEqual({ allow: true });
    expect(await ask("Agent", { subagent_type: "Plan", prompt: "plan it" }, {})).toEqual({ allow: true });
  });

  it("lets the orchestrator run `orchid agent start` with the brief in a quoted heredoc", async () => {
    const t = await setup();
    const command = "orchid agent start w1 --type orchid:implementer --prompt - <<'EOF'\nBuild the lexer. Read `NOTES.md` first; $HOME stays as written.\nEOF";
    expect(await t.orchestrator.options.canUseTool!("Bash", { command }, {})).toEqual({ allow: true });
  });

  it("tells the supervised orchestrator to start workers with orchid agent start, and a plain session to spawn them", () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const supervised = buildOrchestratorPrompt(project, DEFAULT_CONFIG, { workers: "sessions" });
    expect(supervised).toContain("orchid agent start <id> --type <type> --prompt - <<'EOF'");
    expect(supervised).not.toContain("[orchid:<id>]");
    const plain = buildOrchestratorPrompt(project, DEFAULT_CONFIG);
    expect(plain).toContain("[orchid:<id>]");
    expect(plain).not.toContain("orchid agent start");
  });

  it("judges a worker session's calls as that worker's", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    const ask = t.workers()[0]!.options.canUseTool!;
    expect(await ask("Agent", { subagent_type: "Explore", prompt: "x" }, {})).toMatchObject({ allow: false, message: expect.stringMatching(/Workers do not start subagents/) });
    expect(await ask("Task", { subagent_type: "orchid:implementer", prompt: "[orchid:w1] x" }, {})).toMatchObject({ allow: false });
    expect(await ask("Bash", { command: `echo hi > ${bashPath(path.join(t.repo, "outside.txt"))}` }, {})).toMatchObject({ allow: false, message: expect.stringMatching(/outside your worktree/) });
    expect(await ask("Bash", { command: `echo hi > ${bashPath(path.join(t.place, "inside.txt"))}` }, {})).toEqual({ allow: true });
  });

  it("sends a finished worker's result to the orchestrator, and counts its spend", async () => {
    const t = await setup((_m, s) => {
      s.emit({ type: "text", text: "Lexer built; tests pass on the branch." });
      s.cost = 0.25;
      s.endTurn(true);
    });
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(t.ledger.getAgent("w1")!.status).toBe("done");
    expect(t.orchestrator.received.at(-1)).toBe("Orchid: worker w1 (orchid:implementer) finished. Its last message:\n\nLexer built; tests pass on the branch.");
    expect(t.ledger.spent(monthOf(Date.now()), "subscription")).toBeCloseTo(0.25);
  });

  it("stops worker sessions when Orchid stops, and pauses their agents when the owner pauses", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await t.supervisor.pause();
    expect(t.workers()[0]!.closed).toBe(true);
    expect(t.ledger.getAgent("w1")!.status).toBe("paused");
    expect(t.supervisor.workers.list()).toEqual([]);
    await expect(t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Again." })).rejects.toThrow(/Orchid is paused, so no worker starts now/);
    expect(t.ledger.listEvents({ kind: "worker.refused" }).map((e) => e.payload)).toEqual([{ agent: "w1", type: "orchid:implementer", reason: "Orchid is paused, so no worker starts now." }]);
  });

  it("stops all work at the usage limit when a worker's turn hits it, and pauses that worker", async () => {
    const t = await setup((_m, s) => s.emit({ type: "turn_end", ok: false, rateLimited: true, error: "usage limit reached" }));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    expect(t.supervisor.state).toBe("limited");
    expect(t.workers()[0]!.closed).toBe(true);
    expect(t.ledger.getAgent("w1")!.status).toBe("paused");
  });

  it("closes worker sessions on stop", async () => {
    const t = await setup(() => new Promise(() => {}));
    await t.supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await t.supervisor.stop();
    expect(t.workers()[0]!.closed).toBe(true);
  });
});
