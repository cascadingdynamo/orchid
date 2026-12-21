import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { loadConfig } from "../../src/config.js";
import { checkPlan } from "../../src/ledger/gates.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { dropObject, git, tempDir, tempRepo, testEnv, runPassed, runFailed } from "../helpers.js";
import { budget } from "../time-budget.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: testEnv(env),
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

const PLAN = (risk: string) => `# T1\n\n## Scope\nAdd sum.js.\n\n## Done when\n- sum.js adds two numbers\n\n## Risk\n${risk}, small file.\n\n## Test plan\nnode --test\n\n## Files\nsum.js\n`;

function repoWith(enforcement: "off" | "warn" | "block") {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  return repo;
}

function writePlan(repo: string, id: string, text: string) {
  mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
  writeFileSync(path.join(repo, ".orchid", "plans", `${id}.md`), text);
}

describe("plan files", () => {
  it("need Scope, Done when, Risk (low, medium or high), Test plan and Files", () => {
    expect(checkPlan(PLAN("low"))).toEqual({ ok: true, missing: [], risk: "low" });
    expect(checkPlan(PLAN("low").replace("## Done when", "## **Done when** (approved):")).ok).toBe(true);
    expect(checkPlan("## Scope\nx\n## Risk\nunsure\n").missing).toEqual(["Done when", "Test plan", "Files", "Risk (say low, medium or high)"]);
  });
});

describe("task gates in block mode", () => {
  it("walk a task from inbox to done only with the evidence for each move", async () => {
    const repo = repoWith("block");
    // Work an agent finds lands in the inbox, and only the owner promotes it.
    await orchid(repo, ["task", "add", "T1", "Add sum.js"], { ORCHID_ROLE: "orchestrator" });
    const ledger = () => new Ledger(path.join(repo, ".orchid", "orchid.db"));
    let l = ledger();
    expect(l.getTask("T1")!.status).toBe("inbox");
    l.close();
    expect((await orchid(repo, ["task", "update", "T1", "--status", "planned"], { ORCHID_ROLE: "orchestrator" })).err).toMatch(/Only the owner promotes/);
    expect((await orchid(repo, ["task", "promote", "T1"], { ORCHID_ROLE: "orchestrator" })).code).toBe(1);
    expect((await orchid(repo, ["task", "promote", "T1"])).out).toBe("T1: planned");
    // Roadmap work an agent adds for a release goal is already approved: it starts planned.
    await orchid(repo, ["goal", "set", "Phase 1"]);
    await orchid(repo, ["task", "add", "R1", "From the roadmap", "--ref", "Phase 1", "--serves", "goal:Phase 1"], { ORCHID_ROLE: "orchestrator" });
    const lr = ledger();
    expect(lr.getTask("R1")!.status).toBe("planned");
    lr.close();

    // planned → ready needs the plan file.
    const noPlan = await orchid(repo, ["task", "ready", "T1"]);
    expect(noPlan.code).toBe(1);
    // Promoting drafted the plan from the roadmap; the gate wants it checked first.
    expect(noPlan.err).toMatch(/a check of Orchid's draft/);
    expect(existsSync(path.join(repo, ".orchid", "plans", "T1.md"))).toBe(true); // the draft it names exists
    writePlan(repo, "T1", PLAN("low"));
    expect((await orchid(repo, ["task", "ready", "T1"])).out).toBe("T1: ready");
    l = ledger();
    expect(l.getTask("T1")).toMatchObject({ risk: "low", plan_path: path.join(repo, ".orchid", "plans", "T1.md") });
    l.close();

    await orchid(repo, ["task", "update", "T1", "--status", "running"]);
    await orchid(repo, ["task", "update", "T1", "--status", "verifying"]);

    // verifying → done needs a passing orchid run on this exact commit from a clean tree.
    const early = await orchid(repo, ["task", "done", "T1"]);
    expect(early.code).toBe(1);
    expect(early.err).toMatch(/no passing run/);
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "exit 1"]));
    expect((await orchid(repo, ["task", "done", "T1"])).code).toBe(1);
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    // The worker's self-check comes last: likely failures, each with its test.
    const unchecked = await orchid(repo, ["task", "done", "T1"]);
    expect(unchecked.code).toBe(1);
    expect(unchecked.err).toMatch(/self-check is not complete: no self-check is recorded/);
    expect((await orchid(repo, ["task", "selfcheck", "T1", "--template"])).out).toContain("## Failure modes");
    const check = path.join(repo, "..", "check.md");
    writeFileSync(check, "## Done when\n- sum.js adds two numbers => sum.test.js\n## Failure modes\n- sum of nothing throws =>\n");
    expect((await orchid(repo, ["task", "selfcheck", "T1", "--file", check])).out).toMatch(/still incomplete: it names no likely way the change fails with a test/);
    writeFileSync(check, "## Done when\n- sum.js adds two numbers => sum.test.js\n## Failure modes\n- sum of nothing throws => sum.test.js empty\n- strings concatenate => sum.test.js types\n- floats drift => sum.test.js floats\n");
    expect((await orchid(repo, ["task", "selfcheck", "T1", "--file", check])).out).toBe("T1: self-check recorded, complete.");
    expect((await orchid(repo, ["task", "show", "T1"])).out).toContain("  - floats drift => sum.test.js floats");
    expect((await orchid(repo, ["task", "done", "T1"])).out).toBe("T1: built");

    l = ledger();
    expect(l.listEvents({ kind: "gate.blocked" }).length).toBeGreaterThanOrEqual(4);
    l.close();
  }, budget(30_000, "walks one task through every gate: 20 orchid commands, about 300 git processes (20 s p95, 54 s once on Windows CI)"));

  it("records a self-check but says it can't tell it is complete when git can't list the branch's docs (#308)", async () => {
    const repo = repoWith("block");
    writePlan(repo, "T1", PLAN("low"));
    await orchid(repo, ["task", "add", "T1", "Add sum.js"]);
    git(repo, "checkout", "-q", "-b", "feat/sum");
    writeFileSync(path.join(repo, "GUIDE.md"), "Promises a thing.\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "docs: guide");
    dropObject(repo, "main^{tree}");
    const check = path.join(repo, "..", "check.md");
    writeFileSync(check, "## Done when\n- sum.js adds two numbers => sum.test.js\n## Failure modes\n- sum of nothing throws => sum.test.js empty\n");
    const r = await orchid(repo, ["task", "selfcheck", "T1", "--file", check]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^T1: self-check recorded, still incomplete: Orchid can't tell which docs changed: git could not list the files this branch changes since [0-9a-f]{7}\.$/);
  });

  it("does not accept a pass from an older commit", async () => {
    const repo = repoWith("block");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "verifying"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    writeFileSync(path.join(repo, "a.txt"), "new\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "more");
    expect((await orchid(repo, ["task", "done", "T1"])).err).toMatch(/no passing run on [0-9a-f]{10}/);
  });

  it("asks the owner once before a high-risk plan is ready", async () => {
    const repo = repoWith("block");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "planned"]);
    writePlan(repo, "T1", PLAN("high"));
    const first = await orchid(repo, ["task", "ready", "T1"]);
    expect(first.err).toMatch(/high risk.*Asked the owner \(question #1\)/);
    const second = await orchid(repo, ["task", "ready", "T1"]);
    expect(second.err).toMatch(/question #1 is waiting/);
    await orchid(repo, ["question", "answer", "1", "Approve"]);
    expect((await orchid(repo, ["task", "ready", "T1"])).out).toBe("T1: ready");
  });

  it("lets the owner force a move, logged, but not an agent", async () => {
    const repo = repoWith("block");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "verifying"]);
    expect((await orchid(repo, ["task", "done", "T1", "--force"], { ORCHID_ROLE: "worker" })).code).toBe(1);
    const forced = await orchid(repo, ["task", "done", "T1", "--force"]);
    expect(forced.out).toBe("T1: built");
    expect(forced.err).toMatch(/Forced past the gate/);
  });

  it("refuses to spawn a worker for a task whose dependencies are not done, and starts the task on spawn", async () => {
    const repo = repoWith("block");
    await orchid(repo, ["task", "add", "T1", "first"]);
    await orchid(repo, ["task", "add", "T2", "second", "--depends", "T1"]);
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T2"])).out;
    const spawn = (task: string) =>
      orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", tool_name: "Agent", tool_input: { prompt: `[orchid:${task}] go` } });
    const refused = await spawn(id);
    expect(JSON.parse(refused.out).hookSpecificOutput.permissionDecisionReason).toMatch(/depends on T1/);

    const w1 = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1"])).out;
    expect((await spawn(w1)).out).toBe("");
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")).toMatchObject({ status: "running", owner_agent: w1 });
    l.close();
  });

  it("the Agent tool also waits for a reason to start early in warn mode", async () => {
    const repo = repoWith("warn");
    await orchid(repo, ["task", "add", "T1", "first"]);
    await orchid(repo, ["task", "add", "T2", "second", "--depends", "T1"]);
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T2"])).out;
    const spawn = () => orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", tool_name: "Agent", tool_input: { prompt: `[orchid:${id}] go` } });
    const refusal = JSON.parse((await spawn()).out).hookSpecificOutput.permissionDecisionReason;
    expect(refusal).toMatch(/depends on T1.*warn ack/);
    expect(refusal).not.toContain("--reason");
    const warning = /warn ack (\S+)/.exec(refusal)![1]!;
    expect((await orchid(repo, ["warn", "ack", warning, "An existing fixture covers the missing input."])).code).toBe(0);
    expect((await spawn()).out).toBe("");
  });

  it("refuses an unwrapped test command and says how to run it", async () => {
    const repo = repoWith("block");
    const r = await orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "npm test" } });
    const reason = JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain("orchid run test --task <id> -- npm test");
    const ok = await orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", tool_name: "Bash", tool_input: { command: "orchid run test -- npm test" } });
    expect(ok.out).toBe("");
  });

  it("guard: the unwrapped_run advice names --task only for a caller with a task, so a blind reviewer is never told to invent one (#636)", async () => {
    const repo = repoWith("block");
    await orchid(repo, ["stream", "open", "s1"]);
    await orchid(repo, ["task", "add", "T1", "x", "--stream", "s1", "--status", "running"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--session", "sub-w"]);
    expect((await orchid(repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "s1", "--session", "sub-r"])).code).toBe(0);
    const advice = async (session: string) =>
      JSON.parse((await orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", agent_id: session, tool_name: "Bash", tool_input: { command: "npm test" } })).out).hookSpecificOutput.permissionDecisionReason as string;
    // The hook and the permission judge (for a project whose hooks are not installed) say the same.
    const judged = (context: { agentId?: string; task?: string | null }) => (decidePermission("Bash", { command: "npm test" }, context, loadConfig(repo)) as { reason?: string }).reason;
    expect(await advice("sub-w")).toContain("`orchid run test --task T1 -- npm test`");
    expect(judged({ agentId: "sub-w", task: "T1" })).toContain("`orchid run test --task T1 -- npm test`");
    expect(await advice("sub-r")).toContain("`orchid run test -- npm test`");
    expect(judged({ agentId: "sub-r", task: null })).toContain("`orchid run test -- npm test`");
    // A caller Orchid doesn't know (no agent row) gets the placeholder from both.
    expect(await advice("sub-unknown")).toContain("`orchid run test --task <id> -- npm test`");
    expect(judged({ agentId: "sub-unknown" })).toContain("`orchid run test --task <id> -- npm test`");

    // Warn mode: every caller with no task shares one warning row, so a later caller must still get its own advice.
    const warn = repoWith("warn");
    await orchid(warn, ["stream", "open", "s1"]);
    expect((await orchid(warn, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "s1", "--session", "sub-r"])).code).toBe(0);
    const told = async (agent?: string) =>
      JSON.parse((await orchid(warn, ["hook", "pre-tool-use"], {}, { cwd: warn, session_id: "s1", ...(agent ? { agent_id: agent } : {}), tool_name: "Bash", tool_input: { command: "npm test" } })).out).hookSpecificOutput.additionalContext as string;
    expect(await told()).toContain("`orchid run test --task <id> -- npm test`");
    const reviewer = await told("sub-r");
    expect(reviewer).toContain("`orchid run test -- npm test`");
    expect(reviewer).not.toContain("--task");
  });
});

describe("task gates in warn mode (the default)", () => {
  it("let every move through, warn, and log what block mode would have refused", async () => {
    const repo = repoWith("warn");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "verifying"]);
    const r = await orchid(repo, ["task", "done", "T1"]);
    expect(r.out).toBe("T1: built");
    expect(r.err).toMatch(/Warning \(block mode would refuse this\)/);
    const bash = await orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s1", tool_name: "Bash", tool_input: { command: "CI=1 npx vitest run" } });
    // Warn mode still lets it run, but says so at the moment of action, with the fix.
    const said = JSON.parse(bash.out).hookSpecificOutput;
    expect(said.permissionDecision).toBeUndefined();
    expect(said.additionalContext).toMatch(/Orchid warning W\w{6} \[unwrapped_run\] `CI=1 npx vitest run` runs test outside orchid run.*Usual fix: .*orchid run test/);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    const events = l.listEvents({ kind: "gate.would_block" });
    expect(events.map((e) => e.payload.rule ?? e.payload.to)).toEqual(["done", "unwrapped_run"]);
    l.close();
  });

  it("moves a finished worker's task to verifying, not done", async () => {
    const repo = repoWith("warn");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "running"]);
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--status", "running"])).out;
    const l0 = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l0.updateAgent(id, { session_id: "sub-9" });
    l0.close();
    // It reports done, as its brief's last step says: only reported work goes to be checked (#500).
    await orchid(repo, ["agent", "update", id, "--status", "done"]);
    await orchid(repo, ["hook", "subagent-stop"], {}, { cwd: repo, session_id: "s1", agent_id: "sub-9", last_assistant_message: "done" });
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("verifying");
    l.close();
  });
});
