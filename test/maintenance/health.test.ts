import { writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { runCli } from "../../src/cli/app.js";
import { GENERATED_OUTPUT } from "../../src/maintenance/health-config.js";
import { ownsPath } from "../../src/streams/next.js";
import { formatFinding, healthConfig, initialBaseline, judge, measure, plannedRegressions, readBaseline, updateBaseline, emptyBaseline, type Measurement } from "../../src/maintenance/health.js";
import { escalateRatchet, healthRecord, metricBlocks, requestException, runHealthCheck } from "../../src/maintenance/ratchet.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, addWorktree, git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

const cfg = healthConfig({ metrics: { fileLines: { on: true, budget: 10 }, coverage: { on: true, budget: 80, minLines: 50 }, typeErrors: { on: true, budget: 0 } } as never });

const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join("\n");

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}

function commitAll(repo: string, message = "chore: change") {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

describe("budgets and ratchets", () => {
  it("judges new code against the budget and old code against its bar", () => {
    const measured: Measurement[] = [
      { metric: "fileLines", scope: "src/new.ts", value: 12 },
      { metric: "fileLines", scope: "src/old.ts", value: 50 },
      { metric: "fileLines", scope: "src/worse.ts", value: 70 },
      { metric: "fileLines", scope: "src/better.ts", value: 30 },
      { metric: "fileLines", scope: "src/fixed.ts", value: 8 },
    ];
    const baseline = { ...emptyBaseline(), bars: { fileLines: { "src/old.ts": 50, "src/worse.ts": 60, "src/better.ts": 40, "src/fixed.ts": 20 } } };
    const j = judge(measured, baseline, cfg);
    expect(j.findings.map((f) => [f.scope, f.kind, f.bar])).toEqual([
      ["src/new.ts", "over-budget", 10],
      ["src/worse.ts", "worse-than-bar", 60],
    ]);
    expect(j.improved).toEqual([
      { metric: "fileLines", scope: "src/better.ts", from: 40, to: 30 },
      { metric: "fileLines", scope: "src/fixed.ts", from: 20, to: undefined },
    ]);
    const next = updateBaseline(baseline, j);
    expect(next.baseline.bars.fileLines).toEqual({ "src/old.ts": 50, "src/worse.ts": 60, "src/better.ts": 30 });
    expect(next.changed.join("\n")).toContain("within budget, bar removed");
  });

  it("a first baseline sets bars only for what is over budget; small areas skip coverage", () => {
    const b = initialBaseline(
      [
        { metric: "fileLines", scope: "a.ts", value: 5 },
        { metric: "fileLines", scope: "b.ts", value: 25 },
        { metric: "coverage", scope: "small", value: 10, size: 20 },
        { metric: "coverage", scope: "big", value: 60, size: 500 },
        { metric: "typeErrors", scope: "src", value: 3 },
      ],
      cfg,
    );
    expect(b.bars).toEqual({ fileLines: { "b.ts": 25 }, coverage: { big: 60 }, typeErrors: { src: 3 } });
    // Small areas are not judged on coverage yet, and coverage is higher-is-better.
    const j = judge([{ metric: "coverage", scope: "small", value: 0, size: 20 }, { metric: "coverage", scope: "big", value: 55, size: 500 }], b, cfg);
    expect(j.findings.map((f) => [f.scope, f.kind])).toEqual([["big", "worse-than-bar"]]);
  });

  it("judges only touched scopes, and deleted code is not a coverage drop", () => {
    const measured: Measurement[] = [
      { metric: "fileLines", scope: "src/a.ts", value: 30 },
      { metric: "fileLines", scope: "src/b.ts", value: 30 },
      { metric: "coverage", scope: "src", value: 40, size: 500 },
    ];
    const touched = { files: new Set(["src/a.ts"]), areas: new Set(["src"]), deletedOnly: new Set(["src"]) };
    const j = judge(measured, emptyBaseline(), cfg, { touched });
    expect(j.findings.map((f) => f.scope)).toEqual(["src/a.ts"]);
  });

  it("type errors are behavioural; file size is a vanity metric", () => {
    const j = judge([{ metric: "typeErrors", scope: "src", value: 1 }, { metric: "fileLines", scope: "x.ts", value: 99 }], emptyBaseline(), cfg);
    expect(j.findings.map((f) => [f.metric, f.behavioural])).toEqual([
      ["typeErrors", true],
      ["fileLines", false],
    ]);
  });

  it("reads planned regressions from a plan and allows them until their end date", () => {
    const plan = "# Plan\n\n## Planned regressions\n\n- fileLines src/big.ts up to 90 until 2026-12-20: split comes in the next task\n- nonsense x up to 1 until 2026-12-20: ignored\n\n## Tests\n";
    const planned = plannedRegressions(plan);
    expect(planned).toEqual([{ metric: "fileLines", scope: "src/big.ts", limit: 90, until: "2026-12-20", reason: "split comes in the next task" }]);
    const m: Measurement[] = [{ metric: "fileLines", scope: "src/big.ts", value: 80 }];
    expect(judge(m, emptyBaseline(), cfg, { planned, today: "2026-12-10" }).findings[0]!.allowedBy).toContain("planned regression");
    expect(judge(m, emptyBaseline(), cfg, { planned, today: "2026-12-21" }).findings[0]!.allowedBy).toBeUndefined();
    expect(judge([{ metric: "fileLines", scope: "src/big.ts", value: 95 }], emptyBaseline(), cfg, { planned, today: "2026-12-10" }).findings[0]!.allowedBy).toBeUndefined();
    // Once it lands, the allowed value becomes the bar.
    const j = judge(m, emptyBaseline(), cfg, { planned, today: "2026-12-10" });
    expect(updateBaseline(emptyBaseline(), j).baseline.bars.fileLines).toEqual({ "src/big.ts": 80 });
  });

  it("measures file lines, type errors by area, and coverage from a summary", () => {
    const repo = tempRepo();
    write(repo, "src/a.ts", lines(12));
    write(repo, "lib/b.ts", lines(3));
    commitAll(repo);
    write(repo, "coverage/coverage-summary.json", JSON.stringify({ total: {}, [path.join(repo, "src/a.ts")]: { lines: { total: 100, covered: 70 } } }));
    const run = () => "src/a.ts(3,1): error TS2322: nope\nsrc/a.ts(4,1): error TS2322: nope\n";
    const m = measure({ cwd: repo, config: cfg, areas: { core: ["lib/**"] }, run });
    expect(m.filter((x) => x.metric === "fileLines")).toEqual([
      { metric: "fileLines", scope: "lib/b.ts", value: 3 },
      { metric: "fileLines", scope: "src/a.ts", value: 12 },
    ]);
    expect(m.find((x) => x.metric === "typeErrors" && x.scope === "src")?.value).toBe(2);
    expect(m.find((x) => x.metric === "typeErrors" && x.scope === "core")?.value).toBe(0);
    expect(m.find((x) => x.metric === "coverage")).toEqual({ metric: "coverage", scope: "src", value: 70, size: 100 });
  });
});

function project(config: Partial<OrchidConfig>) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  write(repo, "src/old.ts", lines(30));
  commitAll(repo, "chore: start");
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  return { repo, p, ledger: p.ledger, config: loadConfig(repo) };
}

describe("the health check", () => {
  it("writes a first baseline from main, then judges only what the branch touched", () => {
    const t = project({ health: { metrics: { fileLines: { on: true, budget: 10 } } } as never });
    const wt = addWorktree(t.repo, "x");
    write(wt, "src/new.ts", lines(15));
    write(wt, "src/small.ts", lines(3));
    commitAll(wt);
    const task = t.ledger.addTask({ id: "T1", title: "x" });
    const r = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: wt, task });
    expect(r.createdBaseline).toBe(true);
    // The first baseline is today's numbers, so the old file is not flagged; the new one is over budget.
    expect(readBaseline(r.baselineFile)!.bars.fileLines).toMatchObject({ "src/old.ts": 30 });
    expect(r.judgement.findings.map((f) => f.scope)).toEqual(["src/new.ts"]);
    expect(healthRecord(t.ledger, "T1")).toMatchObject({ commit: git(wt, "rev-parse", "HEAD"), findings: [expect.objectContaining({ scope: "src/new.ts" })] });
    expect(r.scout).toContain("Scout rule");
    t.p.close();
  });

  it("an agent's exception for a blocking metric becomes a yes/no question; a yes keeps it in the baseline with its reason", () => {
    const t = project({ health: { metrics: { fileLines: { on: true, budget: 10 } } } as never });
    const task = t.ledger.addTask({ id: "T1", title: "x" });
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    commitAll(t.repo, "chore: baseline");
    write(t.repo, "src/old.ts", lines(40));
    commitAll(t.repo);
    const r1 = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    expect(r1.open.map((f) => [f.scope, f.kind])).toEqual([["src/old.ts", "worse-than-bar"]]);

    expect(requestException(t.ledger, { metric: "fileLines", scope: "src/old.ts", task: "T1", reason: "x", strict: true }, { owner: false, actor: "a" }).granted).toBe(false);
    expect(() => requestException(t.ledger, { metric: "fileLines", scope: "src/nope.ts", task: "T1", reason: "x", strict: false }, { owner: false, actor: "a" })).toThrow(/No fileLines finding/);
    // With health.blockVanity, file size blocks, so the owner is asked.
    const asked = requestException(t.ledger, { metric: "fileLines", scope: "src/old.ts", task: "T1", reason: "generated table", strict: false, blocks: true }, { owner: false, actor: "a" });
    expect(asked).toMatchObject({ granted: false, question: expect.any(Number) });
    expect(runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true }).open).toHaveLength(1);
    t.ledger.answerQuestion(asked.question!, "yes", OWNER);
    const r2 = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true, write: true });
    expect(r2.open).toHaveLength(0);
    const b = readBaseline(r2.baselineFile)!;
    expect(b.notes[0]).toMatchObject({ metric: "fileLines", scope: "src/old.ts", value: 40, reason: "generated table", approved: `owner, question #${asked.question}` });
    expect(b.bars.fileLines!["src/old.ts"]).toBe(40);
    t.p.close();
  });
});

describe("the ratchet (owner, 2026-12-05)", () => {
  it("records an agent's exception for a warn-only metric without asking the owner", () => {
    const t = project({ health: { metrics: { fileLines: { on: true, budget: 10 } } } as never });
    const task = t.ledger.addTask({ id: "T1", title: "x" });
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    commitAll(t.repo, "chore: baseline");
    write(t.repo, "src/old.ts", lines(40));
    commitAll(t.repo);
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    expect(metricBlocks(t.config, "fileLines")).toBe(false);
    expect(metricBlocks(t.config, "typeErrors")).toBe(true);
    const r = requestException(t.ledger, { metric: "fileLines", scope: "src/old.ts", task: "T1", reason: "generated table", strict: false, blocks: metricBlocks(t.config, "fileLines") }, { owner: false, actor: "worker-1" });
    expect(r).toMatchObject({ granted: true });
    expect(t.ledger.listQuestions()).toHaveLength(0);
    const after = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true, write: true });
    expect(after.open).toHaveLength(0);
    expect(readBaseline(after.baselineFile)!.notes[0]).toMatchObject({ reason: "generated table", approved: "recorded by worker-1 (warn-only metric)" });
    t.p.close();
  });

  it("judges a branch against the bars where it left main, so a bar tightened later applies only to newer branches", () => {
    const t = project({ health: { metrics: { fileLines: { on: true, budget: 10 } } } as never });
    // Main's baseline: src/old.ts has a bar of 30.
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, all: true });
    commitAll(t.repo, "chore: baseline");
    const older = addWorktree(t.repo, "older");
    write(older, "src/first.ts", lines(3));
    commitAll(older, "feat: first step");
    // Work lands on main that shrinks src/old.ts to 20 and tightens its bar.
    write(t.repo, "src/old.ts", lines(20));
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, all: true, write: true });
    commitAll(t.repo, "refactor: shrink old");
    expect(readBaseline(path.join(t.repo, "orchid.health.json"))!.bars.fileLines!["src/old.ts"]).toBe(20);

    // The branch started before that: it brings main in, then grows src/old.ts to 25. Judged
    // against the bar where it started (30), not the newer one (20).
    git(older, "merge", "-q", "--no-edit", "main");
    write(older, "src/old.ts", lines(25));
    commitAll(older, "feat: older work");
    const o = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: older, task: t.ledger.addTask({ id: "OLD", title: "older" }) });
    expect(o.open).toHaveLength(0);

    // A branch started after the tightening is held to 20.
    const newer = addWorktree(t.repo, "newer");
    write(newer, "src/old.ts", lines(25));
    commitAll(newer, "feat: newer work");
    const n = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: newer, task: t.ledger.addTask({ id: "NEW", title: "newer" }) });
    expect(n.open.map((f) => [f.scope, f.bar])).toEqual([["src/old.ts", 20]]);
    t.p.close();
  });
});

describe("the ratchet at the done gate", () => {
  function cli(repo: string) {
    const out: string[] = [];
    const err: string[] = [];
    const env = testEnv({ ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") });
    const run = (...args: string[]) => runCli(args, { cwd: repo, env, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
    return { run, out, err };
  }

  it("blocks behavioural findings, warns on vanity ones, and escalates after the retry budget", async () => {
    // The self-check has its own tests; this one is about the ratchets.
    const t = project({ enforcement: "block", gates: { selfcheck: "off" }, health: { metrics: { fileLines: { on: true, budget: 10 }, typeErrors: { on: true, budget: 0, command: "cat types.txt" } } } as never });
    write(t.repo, "types.txt", "");
    commitAll(t.repo);
    const c = cli(t.repo);
    expect(await c.run("health", "baseline")).toBe(0);
    commitAll(t.repo, "chore: baseline");
    t.ledger.addTask({ id: "T1", title: "x", status: "verifying" });
    git(t.repo, "checkout", "-q", "-b", "feat/x");
    write(t.repo, "src/new.ts", lines(20));
    commitAll(t.repo);

    await runPassed(c.run("run", "test", "--task", "T1", "--", "true"), c.err);
    // No health check on the head commit yet: refused, but not counted against the retry budget.
    expect(await c.run("task", "done", "T1")).not.toBe(0);
    expect(c.err.join("\n")).toContain("has no health check");
    // Vanity findings (a file over budget) warn even in block mode.
    expect(await c.run("health", "--task", "T1")).toBe(0);
    expect(c.out.join("\n")).toContain("  worse fileLines src/new.ts");
    expect(await c.run("task", "done", "T1")).toBe(0);
    expect(c.err.join("\n")).toContain("Warning");

    // Behavioural findings (a type error) block, and share the retry budget.
    t.ledger.addTask({ id: "T2", title: "y", status: "verifying" });
    write(t.repo, "types.txt", "src/new.ts(1,1): error TS2322: bad\n");
    commitAll(t.repo);
    await runPassed(c.run("run", "test", "--task", "T2", "--", "true"), c.err);
    expect(await c.run("health", "--task", "T2")).toBe(1);
    expect(c.out.join("\n")).toContain("WORSE typeErrors");
    expect(await c.run("task", "done", "T2")).not.toBe(0);
    expect(c.err.join("\n")).toContain("Rethink the approach");
    expect(c.err.join("\n")).toContain("1 of 2 tries used");
    expect(t.ledger.getTask("T2")!.status).toBe("verifying");
    expect(await c.run("task", "done", "T2")).not.toBe(0);
    expect(t.ledger.getTask("T2")!.status).toBe("blocked");
    const escalation = t.ledger.listQuestions().find((q) => q.agent_id === "ratchet-escalation:T2");
    // A spike is not a way past the ratchets (#136): the choice is re-plan, exception or drop.
    expect(escalation?.options).toEqual(["Re-plan the task", "Grant an exception", "Drop it"]);
    t.p.close();
  });

  it("a spike skips the ratchets, and its stream is never recorded as merged, even once they pass (#136)", async () => {
    // The self-check has its own tests; this one is about the ratchets.
    const t = project({ enforcement: "block", gates: { selfcheck: "off" }, health: { metrics: { typeErrors: { on: true, budget: 0, command: "cat types.txt" } } } as never });
    write(t.repo, "types.txt", "");
    commitAll(t.repo);
    const c = cli(t.repo);
    await c.run("health", "baseline");
    commitAll(t.repo, "chore: baseline");
    t.ledger.addStream({ id: "s1", lane: "feature" });
    t.ledger.addTask({ id: "T1", title: "x", status: "verifying", stream_id: "s1" });
    expect(await c.run("task", "spike", "T1")).toBe(0);
    write(t.repo, "types.txt", "src/x.ts(1,1): error TS1: bad\n");
    commitAll(t.repo);
    await runPassed(c.run("run", "test", "--task", "T1", "--", "true"), c.err);
    // No ratchet refusal for a spike.
    await c.run("task", "done", "T1");
    expect(t.ledger.eventsSince(0, "gate.blocked").filter((e) => e.payload.task === "T1" && String(e.payload.gate).startsWith("ratchet"))).toHaveLength(0);
    // Its stream is never recorded as merged: not while the ratchets fail, not once they pass, not with --force.
    expect(await c.run("stream", "update", "s1", "--status", "merged")).not.toBe(0);
    expect(c.err.join("\n")).toContain("spike code never lands on main");
    write(t.repo, "types.txt", "");
    commitAll(t.repo);
    expect(await c.run("stream", "update", "s1", "--status", "merged")).not.toBe(0);
    expect(await c.run("stream", "update", "s1", "--status", "merged", "--force")).not.toBe(0);
    expect(t.ledger.getStream("s1")!.status).not.toBe("merged");
    t.p.close();
  });
});

describe("health CLI", () => {
  it("health baseline refuses to overwrite; ratchet list shows bars", async () => {
    const t = project({ health: { metrics: { fileLines: { on: true, budget: 10 } } } as never });
    const out: string[] = [];
    const err: string[] = [];
    const run = (...args: string[]) => runCli(args, { cwd: t.repo, env: { ORCHID_JOBS_DB: path.join(tempDir(), "j.db") }, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
    expect(await run("health", "baseline")).toBe(0);
    expect(existsSync(path.join(t.repo, "orchid.health.json"))).toBe(true);
    expect(await run("health", "baseline")).not.toBe(0);
    await run("ratchet", "list");
    expect(out.join("\n")).toContain("src/old.ts: 30");
    rmSync(path.join(t.repo, "orchid.health.json"));
    expect(JSON.parse(readFileSync(path.join(t.repo, "orchid.config.json"), "utf8")).health).toBeDefined();
    t.p.close();
    void DEFAULT_CONFIG;
  });
});

describe("generated output", () => {
  const skipped = (file: string) => ownsPath([...GENERATED_OUTPUT], file);
  it("skips build output folders at any depth, and generated folders by whole name only", () => {
    expect(skipped("dist/a.js")).toBe(true);
    expect(skipped("packages/web/dist/a.js")).toBe(true);
    expect(skipped("a/b/node_modules/x/i.js")).toBe(true);
    expect(skipped("generated/a.ts")).toBe(true);
    expect(skipped("src/api/generated/a.ts")).toBe(true);
    expect(skipped("src/regenerated/a.ts")).toBe(false);
    expect(skipped("src/distance.ts")).toBe(false);
    expect(skipped("src/dist.ts")).toBe(false);
  });
});

describe("fileLines names the size tier as a hint (#139)", () => {
  it("says the tier and that it is not a limit, never 'over budget'", () => {
    const over = formatFinding({ metric: "fileLines", scope: "src/a.ts", value: 950, bar: 400, kind: "over-budget" } as never);
    expect(over).toBe("fileLines src/a.ts: 950 lines (801-1,500: examine responsibility boundaries when modifying), a hint, not a limit");
    expect(formatFinding({ metric: "fileLines", scope: "src/a.ts", value: 3200, bar: 3100, kind: "worse-than-bar" } as never)).toBe(
      "fileLines src/a.ts: 3200 lines (over 3,000: assess whether a dedicated foundation task is justified), a hint, not a limit (grew from 3100)",
    );
    expect(formatFinding({ metric: "coverage", scope: "core", value: 60, bar: 80, kind: "over-budget" } as never)).toBe("coverage core: 60%, below its budget of 80%");
  });
});

describe("an answered ratchet escalation covers the exception it named (#285 F3)", () => {
  /** T1 makes src/old.ts 40 lines against a bar of 30, with file size blocking: an open, blocking finding. */
  function worse() {
    const t = project({ health: { blockVanity: true, metrics: { fileLines: { on: true, budget: 10 } } } as never });
    const task = t.ledger.addTask({ id: "T1", title: "x" });
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    commitAll(t.repo, "chore: baseline");
    write(t.repo, "src/old.ts", lines(40));
    commitAll(t.repo);
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task, all: true });
    return { ...t, task };
  }
  const allow = (t: ReturnType<typeof worse>, scope = "src/old.ts") =>
    requestException(t.ledger, { metric: "fileLines", scope, task: "T1", reason: "generated table", strict: false, blocks: true }, { owner: false, actor: "worker-2" });

  it("the escalation names what Grant an exception authorizes, and a Grant answer covers that exception without a second question", () => {
    const t = worse();
    const q = escalateRatchet(t.ledger, t.task, 2, "T1 makes code health worse.");
    expect(q.text).toContain('"Grant an exception" records an exception, with the worker\'s reason, for: fileLines src/old.ts');
    expect(q.text).toContain("at no worse than these values");
    t.ledger.answerQuestion(q.id, "Grant an exception", OWNER);
    const r = allow(t);
    expect(r).toMatchObject({ granted: true });
    expect(t.ledger.listQuestions()).toHaveLength(1);
    const after = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task: t.task, all: true, write: true });
    expect(after.open).toHaveLength(0);
    expect(readBaseline(after.baselineFile)!.notes[0]).toMatchObject({ scope: "src/old.ts", approved: `owner, question #${q.id} (Grant an exception)` });
    t.p.close();
  });

  it("records the question behind the exception, and withdraws it when the owner changes the Grant answer in the change window", () => {
    const t = worse();
    const q = escalateRatchet(t.ledger, t.task, 2, "T1 makes code health worse.");
    t.ledger.answerQuestion(q.id, "Grant an exception", OWNER);
    expect(allow(t)).toMatchObject({ granted: true });
    expect(t.ledger.listEvents({ kind: "ratchet.exception" }).at(-1)!.payload).toMatchObject({ scope: "src/old.ts", grant: q.id, granted: true });
    t.ledger.changeAnswer(q.id, "Re-plan the task", 60 * 60_000, OWNER);
    const after = runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task: t.task, all: true, write: true });
    expect(after.open).toHaveLength(1);
    expect(readBaseline(after.baselineFile)!.notes).toEqual([]);
    t.p.close();
  });

  it("asks as today for anything the question did not name: another answer, another scope, or a worse value", () => {
    const t = worse();
    const q = escalateRatchet(t.ledger, t.task, 2, "T1 makes code health worse.");
    t.ledger.answerQuestion(q.id, "Re-plan the task", OWNER);
    expect(allow(t)).toMatchObject({ granted: false, question: expect.any(Number) });

    const u = worse();
    const q2 = escalateRatchet(u.ledger, u.task, 2, "T1 makes code health worse.");
    u.ledger.answerQuestion(q2.id, "Grant an exception", OWNER);
    // The file grew past what the owner saw: the answer does not cover it.
    write(u.repo, "src/old.ts", lines(45));
    commitAll(u.repo);
    runHealthCheck({ ledger: u.ledger, config: u.config, root: u.repo, cwd: u.repo, task: u.task, all: true });
    expect(allow(u)).toMatchObject({ granted: false, question: expect.any(Number) });
    t.p.close();
    u.p.close();
  });

  it("an escalation that names no finding authorizes nothing: the exception asks as today", () => {
    const t = worse();
    t.ledger.setSetting("health:T1", undefined);
    const q = escalateRatchet(t.ledger, t.task, 2, "T1 gamed a metric.");
    expect(q.text).not.toContain("Grant an exception\" records");
    t.ledger.answerQuestion(q.id, "Grant an exception", OWNER);
    runHealthCheck({ ledger: t.ledger, config: t.config, root: t.repo, cwd: t.repo, task: t.task, all: true });
    expect(allow(t)).toMatchObject({ granted: false, question: expect.any(Number) });
    t.p.close();
  });
});
