import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { acknowledge, listWarnings, openWarnings, overrideReport, raiseWarning, settleWarnings } from "../../src/ledger/warnings.js";
import { git, onCleanup, runPassed, tempDir, tempRepo, testEnv } from "../helpers.js";

const W = { rule: "comments", task: "T1", file: "src/a.ts", line: 3, message: "says what changed, not why.", fix: "say why, or delete it.", spot: "// updated to fix the bug" };

describe("the warn-mode standard", () => {
  it("keeps exact rerun advice for the agent without storing the command in the warning", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    for (const value of ["firstSecret", "otherSecret"]) {
      const spot = `API_TOKEN=${value} npm test`;
      const w = { rule: "unwrapped_run", message: "outside queue", spot, fix: `orchid run test -- ${spot}` };
      expect(raiseWarning(l, w, { agent: "a" }).show).toContain(spot);
      expect(raiseWarning(l, w, { agent: "b" }).show).toContain(spot);
    }
    const saved = listWarnings(l);
    expect(saved).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toContain("Secret");
    expect(saved[0]!.fix).toContain("API_TOKEN=[redacted] npm test");
    l.close();
  });

  it("warns once per task, rule and spot, again when the spot changes, and shows a fresh agent the earlier reason", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    const first = raiseWarning(l, W, { agent: "a1" });
    expect(first.show).toMatch(/^Orchid warning W\w{6} \[comments\] src\/a.ts:3: says what changed, not why\. Usual fix: say why, or delete it\. To go ahead anyway, give a one-line reason: orchid warn ack W\w{6} "<reason>"\.$/);
    expect(raiseWarning(l, W, { agent: "a1" }).show).toBeUndefined();
    expect(raiseWarning(l, { ...W, task: "T2" }, { agent: "a1" }).show).toBeTruthy();
    expect(raiseWarning(l, { ...W, spot: "// updated again" }, { agent: "a1" }).show).toBeTruthy();
    expect(openWarnings(l, "T1")).toHaveLength(2);

    expect(() => acknowledge(l, first.id, "ok", "a1")).toThrow(/real reason/);
    acknowledge(l, first.id, "the bug number is the why here", "a1");
    expect(raiseWarning(l, W, { agent: "a2" }).show).toBe(`Orchid: ${first.id} [comments] src/a.ts:3: was let through earlier on this task: "the bug number is the why here". Keep to that reason or fix it.`);
    expect(raiseWarning(l, W, { agent: "a2" }).show).toBeUndefined();
    expect(overrideReport(l)).toEqual([{ rule: "comments", raised: 3, overridden: 1, reasons: ["the bug number is the why here"] }]);
    l.close();
  });

  it("guard: a reason accepted in a stream covers that text for the stream's later tasks, and nothing else (#636)", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    l.addStream({ id: "s1", lane: "fix" });
    l.addStream({ id: "s2", lane: "fix" });
    for (const [id, stream] of [["T1", "s1"], ["T2", "s1"], ["T3", "s1"], ["T9", "s2"]] as const) l.addTask({ id, title: id, stream_id: stream });
    const first = raiseWarning(l, W, { agent: "a1" });
    acknowledge(l, first.id, "the bug number is the why here", "a1");
    // The same text on the stream's next tasks, even after lines above moved it: one warning in all.
    expect(raiseWarning(l, { ...W, task: "T2" }, { agent: "a2" }).show).toBeUndefined();
    expect(raiseWarning(l, { ...W, task: "T3", line: 9 }, { agent: "a3" }).show).toBeUndefined();
    expect(l.listEvents({ kind: "warning.raised" })).toHaveLength(1);
    expect(openWarnings(l, "T2")).toEqual([]);
    // Strict otherwise: a changed line, another file, another rule, another stream are each warned.
    expect(raiseWarning(l, { ...W, task: "T2", spot: "// updated to fix the other bug" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T2", file: "src/b.ts" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T2", rule: "docs" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...W, task: "T9" }, { agent: "a9" }).show).toMatch(/^Orchid warning/);
    // Not at a file and line, so each task is told: a whole-file doc read (no line), and a check
    // that could not read the branch ("(branch)", line 0).
    const doc = { rule: "doc_read", task: "T1", file: "docs/guide/x.md", message: "is 500 lines, read whole.", fix: "read a section.", spot: "docs/guide/x.md:500" };
    const branch = { rule: "comments", task: "T1", file: "(branch)", line: 0, message: "Orchid can't check this branch's comments: bad object.", fix: "fix the checkout.", spot: "bad object" };
    for (const w of [doc, branch]) {
      acknowledge(l, raiseWarning(l, w).id, "going ahead for this task only", "a1");
      expect(raiseWarning(l, { ...w, task: "T2" }, { agent: "a2" }).show, w.rule).toMatch(/^Orchid warning/);
    }
    l.close();
  });

  it("guard: a stream's accepted reason covers later tasks only while it stands: not once the finding is fixed, nor once it is back without a reason (#636)", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    l.addStream({ id: "s1", lane: "fix" });
    for (const id of ["T1", "T2", "T3"]) l.addTask({ id, title: id, stream_id: "s1" });
    // Fixed: T1's check runs again with the line gone, so the warning resolves. The line coming back on T2 is a change.
    const fixed = raiseWarning(l, W);
    acknowledge(l, fixed.id, "the bug number is the why here", "a1");
    settleWarnings(l, "T1", () => true, []);
    expect(raiseWarning(l, { ...W, task: "T2" }, { agent: "a2" }).show).toMatch(/^Orchid warning/);
    // Back without its reason: the finding returns on T1 (T1 is warned again), so it covers nothing for T3.
    const other = { ...W, spot: "// previously this was slower" };
    acknowledge(l, raiseWarning(l, other).id, "the bug number is the why here", "a1");
    settleWarnings(l, "T1", () => true, []);
    expect(raiseWarning(l, other, { agent: "a1" }).show).toMatch(/^Orchid warning/);
    expect(raiseWarning(l, { ...other, task: "T3" }, { agent: "a3" }).show).toMatch(/^Orchid warning/);
    // While the reason stands, the next task is covered.
    acknowledge(l, raiseWarning(l, other).id, "the bug number is the why here", "a1");
    expect(raiseWarning(l, { ...other, task: "T2" }, { agent: "a2" }).show).toBeUndefined();
    l.close();
  });

  it("guard: across a stream's tasks a reason covers only a finding in a file; a move gate or bare-run warning is warned on each task, and the move never fails on it (#636)", async () => {
    // Two tasks in stream s1, both verifying with a passing run, in a project whose files `setUp` shaped.
    const world = async (setUp: (repo: string) => void) => {
      const repo = tempRepo();
      setUp(repo);
      const err: string[] = [];
      const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
      // Closed even when an assertion fails, so the open-database check never hides the real failure.
      onCleanup(() => jobs.close());
      const cli = async (env: NodeJS.ProcessEnv, argv: string[], stdin?: unknown) => {
        const out: string[] = [];
        const at = err.length;
        const code = await runCli(argv, { cwd: repo, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false, stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)) });
        return { code, out: out.join("\n"), err: err.slice(at).join("\n") };
      };
      await cli({}, ["stream", "open", "s1"]);
      for (const t of ["T3", "T4"]) {
        await cli({}, ["task", "add", t, t, "--stream", "s1", "--status", "verifying"]);
        await runPassed(cli({}, ["run", "test", "--task", t, "--", "true"]));
      }
      const warnings = (task: string) => {
        const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
        const ws = listWarnings(l, task);
        l.close();
        return ws;
      };
      return { repo, cli, warnings };
    };
    const worker = { ORCHID_ROLE: "worker" };

    // A move gate's warning has no file: "<worktree> has uncommitted changes" reads the same for every task.
    const gate = await world(() => {});
    writeFileSync(path.join(gate.repo, "README.md"), "a scratch edit\n");
    const t3 = await gate.cli(worker, ["task", "done", "T3", "--reason", "scratch edit only, not part of the change"]);
    expect(t3).toMatchObject({ code: 0, err: expect.stringMatching(/Went ahead past warning W\w{6} \[evidence\]: "scratch edit only, not part of the change"\. .* has uncommitted changes/) });
    // T4 is told, not excused by T3's reason, and neither the agent's nor the owner's move fails.
    expect(await gate.cli(worker, ["task", "done", "T4"])).toMatchObject({ code: 1, err: expect.stringMatching(/^Orchid warning W\w{6} \[evidence\] .* has uncommitted changes\..*--reason/s) });
    expect(await gate.cli({}, ["task", "done", "T4"])).toMatchObject({ code: 0, out: "T4: built", err: expect.stringMatching(/Warning \(block mode would refuse this\): Orchid warning W\w{6} \[evidence\]/) });
    // A bare test run has no file either: one task's accepted reason does not silence the next task's agent.
    const bare = async (session: string) =>
      JSON.parse((await gate.cli({}, ["hook", "pre-tool-use"], { cwd: gate.repo, session_id: "s1", agent_id: session, tool_name: "Bash", tool_input: { command: "npm test" } })).out || "{}").hookSpecificOutput?.additionalContext as string | undefined;
    for (const t of ["T3", "T4"]) await gate.cli({}, ["agent", "register", "--role", "worker", "--task", t, "--session", `sub-${t}`]);
    expect(await bare("sub-T3")).toMatch(/^Orchid warning (W\w{6}) \[unwrapped_run\]/);
    const bareId = gate.warnings("T3").find((w) => w.rule === "unwrapped_run")!.id;
    expect((await gate.cli(worker, ["warn", "ack", bareId, "a quick look before wiring the queue"])).code).toBe(0);
    expect(await bare("sub-T4")).toMatch(/^Orchid warning W\w{6} \[unwrapped_run\]/);

    // A finding in a file: the branch adds a TODO with no link, and every task's done gate sees it.
    const file = await world((repo) => {
      git(repo, "checkout", "-q", "-b", "feat");
      writeFileSync(path.join(repo, "x.js"), "const a = 1;\n// TODO fix later\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "feat: x");
    });
    await file.cli(worker, ["task", "done", "T3"]);
    const todo = file.warnings("T3").find((w) => w.rule === "comments")!;
    expect(todo).toMatchObject({ file: "x.js", line: 2 });
    expect((await file.cli(worker, ["warn", "ack", todo.id, "the todo is tracked in the stream notes"])).code).toBe(0);
    // T4's done gate runs the same check on the same line: covered by T3's reason, so no second warning.
    expect((await file.cli(worker, ["task", "done", "T4"])).err).not.toMatch(/\[comments\]|Cannot read/);
    expect(file.warnings("T4").filter((w) => w.rule === "comments")).toEqual([]);
  });

  it("holds an agent's move at a warning until it gives a reason; the owner goes ahead with a note", async () => {
    const repo = tempRepo();
    const out: string[] = [];
    const err: string[] = [];
    const cli = (env: NodeJS.ProcessEnv, ...a: string[]) => runCli(a, { cwd: repo, env: { ORCHID_JOBS_DB: path.join(tempDir(), "j.db"), ...env }, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
    await cli({}, "task", "add", "T1", "x", "--status", "verifying");
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1")).not.toBe(0);
    expect(err.join("\n")).toMatch(/Orchid warning (W\w{6}) \[evidence\] .*no passing run.*Usual fix: commit, then run the tests.*--reason/s);
    const id = /Orchid warning (W\w{6})/.exec(err.join("\n"))![1]!;
    expect(await cli({ ORCHID_ROLE: "worker" }, "warn", "ack", id, "a docs-only task, nothing to run")).toBe(0);
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1")).toBe(0);
    out.length = 0;
    await cli({}, "warn", "report");
    expect(out.join("\n")).toBe('evidence: 1 of 1 went ahead ("a docs-only task, nothing to run")');

    await cli({}, "task", "add", "T2", "y", "--status", "verifying");
    err.length = 0;
    expect(await cli({}, "task", "done", "T2")).toBe(0);
    expect(err.join("\n")).toMatch(/Warning \(block mode would refuse this\): Orchid warning W\w{6} \[evidence\]/);
  });
});

describe("warnings settle when their check runs again", () => {
  it("resolves a gate warning when the same move passes, keeps one per problem across commits, and counts per gate", async () => {
    const { enforce } = await import("../../src/ledger/gates.js");
    const { describeWarningCounts, warningCounts, settleWarnings } = await import("../../src/ledger/warnings.js");
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    const task = l.addTask({ id: "T1", title: "t" });
    const fail = (sha: string) => ({ ok: false as const, gate: "evidence" as const, reason: `T1 has no passing run on ${sha} from a clean tree.` });
    enforce(l, "warn", task, "done", fail("abcdef1234"));
    enforce(l, "warn", task, "done", fail("0123456789"));
    expect(openWarnings(l, "T1")).toHaveLength(1);
    raiseWarning(l, W);
    expect(describeWarningCounts(warningCounts(l))).toBe("Warnings: 2 open (evidence 1, comments 1).");
    enforce(l, "warn", task, "done", { ok: true });
    expect(openWarnings(l, "T1").map((w) => w.rule)).toEqual(["comments"]);
    // A finding that comes back after it was resolved is a new warning.
    expect(settleWarnings(l, "T1", (w) => w.rule === "comments", [])).toHaveLength(1);
    expect(raiseWarning(l, W).show).toBeTruthy();
    expect(openWarnings(l, "T1")).toHaveLength(1);
    l.close();
  });
});
