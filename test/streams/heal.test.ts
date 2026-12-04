import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { failureSignature } from "../../src/streams/heal.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    jobs,
    jobPollMs: 10,
    echoRuns: false,
    stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)),
  });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function supervised() {
  const repo = tempRepo();
  const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  const runner = new FakeSessionRunner();
  const clock = { now: Date.now() };
  const supervisor = new Supervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 5, now: () => clock.now });
  const alerts: string[] = [];
  supervisor.on({ alert: (t) => !t.startsWith("Context window:") && alerts.push(t) });
  return { repo, project, runner, supervisor, alerts, clock, ledger: project.ledger };
}

describe("stream self-healing", () => {
  it("hands a stalled worker's task to a fresh agent, then escalates once the retry budget is spent", async () => {
    const t = supervised();
    t.ledger.addStream({ id: "parser", worktree: t.repo });
    t.ledger.addTask({ id: "T1", title: "Parse", status: "running", stream_id: "parser" });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "idle");

    // Three workers stall in turn; the budget (2) allows two fresh agents after the first.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const w = t.ledger.registerAgent({ role: "worker", id: `w${attempt}`, task_id: "T1", stream_id: "parser", status: "running" });
      t.ledger.updateTask("T1", { status: "running" });
      t.ledger.setSetting(`heartbeat:${w.id}`, new Date(t.clock.now).toISOString());
      t.clock.now += 21 * 60_000;
      await waitFor(() => t.ledger.getAgent(w.id)!.status === "stalled", `w${attempt} stalled`);
      await waitFor(() => t.alerts.length === attempt, `alert ${attempt}`);
      await waitFor(() => !t.supervisor.status().turnActive, "message delivered");
    }

    expect(t.alerts.slice(0, 2)).toEqual([
      "Worker w1 stalled on T1; a fresh agent takes over (attempt 2 of 3).",
      "Worker w2 stalled on T1; a fresh agent takes over (attempt 3 of 3).",
    ]);
    expect(t.alerts[2]).toMatch(/^T1 failed 3 times and is paused\. Question #1 asks what next\./);
    expect(t.ledger.getTask("T1")!.status).toBe("blocked");
    expect(t.ledger.getQuestion(1)!.options).toEqual(["Try again", "Drop it", "I'll look at it"]);
    const received = t.runner.current!.received.join("\n");
    expect(received).toContain("Orchid: worker w1 stalled on T1 in stream parser. Start a fresh agent for it in the same worktree (attempt 2 of 3)");
    expect(received).toContain("T1 is paused after 3 failed attempts");
    expect(readFileSync(path.join(t.repo, ".orchid", "streams", "parser", "NOTES.md"), "utf8")).toContain("w1 stalled on T1; handed to a fresh agent");
    await t.supervisor.stop();
  });

  it("puts a respawned task first in orchid next, in its stream", async () => {
    const t = supervised();
    t.ledger.addStream({ id: "parser" });
    t.ledger.addTask({ id: "T0", title: "Other", stream_id: "parser", priority: 9 });
    t.ledger.addTask({ id: "T1", title: "Parse", status: "running", stream_id: "parser" });
    await t.supervisor.start();
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "crashed" });
    await waitFor(() => t.ledger.getTask("T1")!.status === "paused", "paused for respawn");
    await t.supervisor.stop();
    t.ledger.close();
    const next = await orchid(t.repo, ["next"]);
    expect(next.out).toMatch(/^Continue stream parser with T1: Parse \(interrupted earlier/);
  });
});

describe("hooks for stream agents", () => {
  it("record a heartbeat, a handoff file at stop, and ask for a handoff past the compaction allowance", async () => {
    const repo = tempRepo();
    await orchid(repo, ["stream", "open", "web"]);
    await orchid(repo, ["task", "add", "T1", "x", "--stream", "web", "--status", "running"]);
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--status", "running", "--session", "sub-1"])).out;
    const hook = (name: string, payload: Record<string, unknown>) => orchid(repo, ["hook", name], {}, { cwd: repo, session_id: "s", agent_id: "sub-1", ...payload });

    await hook("pre-tool-use", { tool_name: "Read", tool_input: { file_path: "a" } });
    const peek = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(peek.getSetting(`heartbeat:${id}`)).toMatch(/^\d{4}-/);
    peek.close();
    for (let i = 0; i < 3; i++) await hook("pre-compact", { trigger: "auto" });
    await hook("subagent-stop", { last_assistant_message: "Form validation done; tests for the date field still fail." });

    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getSetting(`heartbeat:${id}`)).toBeUndefined(); // dropped once the agent finished
    const handoffs = l.listEvents({ kind: "handoff.requested" });
    expect(handoffs).toHaveLength(1); // the third compaction, past the stream allowance of 2
    expect(handoffs[0]!.payload).toMatchObject({ agent: id, stream: "web", compactions: 3 });
    expect(l.getTask("T1")!.status).toBe("verifying");
    l.close();
    const handoff = readFileSync(path.join(repo, ".orchid", "streams", "web", "HANDOFF.md"), "utf8");
    expect(handoff).toContain(`Agent: ${id} (implementer), task T1, ended done`);
    expect(handoff).toContain("tests for the date field still fail");
  });
});

describe("repeated test failures", () => {
  it("escalate after the same failure three runs in a row, and a failed run sends verifying back to running", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "fail.sh"), 'echo "run at $(date +%s%N)"\necho "FAIL parser.test.ts > handles empty input: expected 0 to be 1"\nexit 1\n');
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "script");
    await orchid(repo, ["task", "add", "T1", "Parser", "--status", "verifying"]);
    const run = () => orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh"]);
    await run();
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("running");
    l.close();
    await run();
    const third = await run();
    expect(third.err).toMatch(/T1 failed the same way 3 times in a row\. It is paused and the owner is asked \(question #1\)/);
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("blocked");
    expect(l.listEvents({ kind: "task.escalated" })[0]!.payload).toMatchObject({ reason: "same failure repeated" });
    l.close();
  });

  it("fingerprints failures without the numbers and ids that change between runs", () => {
    expect(failureSignature("at 12:01:02 commit abc1234f\nFAIL x")).toBe(failureSignature("at 09:59:00 commit 0d0e0f12\nFAIL x"));
    expect(failureSignature("FAIL x")).not.toBe(failureSignature("FAIL y"));
  });
});
