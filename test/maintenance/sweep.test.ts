import { mkdirSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_FILE, DEFAULT_CONFIG, gateMode, loadConfig, type OrchidConfig } from "../../src/config.js";
import { checkMove } from "../../src/ledger/gates.js";
import { effectiveMode } from "../../src/ledger/modes.js";
import { recordBug } from "../../src/bugs/bugs.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { applyPoll, fileFindings, formatShare, formatSweep, maintenanceShare, MAINTENANCE_LANE, runSweep, sweepCandidates } from "../../src/maintenance/sweep.js";
import { foundBy, servesOf } from "../../src/direction/record.js";
import { NEXT_RELEASE } from "../../src/direction/goals.js";
import { commitMessageProblem, contractKits, docsCheck, runStandards } from "../../src/maintenance/standards.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

const lines = (n: number, tag = "v") => Array.from({ length: n }, (_, i) => `const ${tag}${i} = compute(${i}, "${tag}");`).join("\n");

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}

function setup(config: Partial<OrchidConfig> = {}) {
  const repo = tempRepo();
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  const cfg: OrchidConfig = { ...DEFAULT_CONFIG, ...config, health: { ...DEFAULT_CONFIG.health, metrics: { ...DEFAULT_CONFIG.health.metrics, fileLines: { on: false, budget: 20 } } } };
  return { repo, p, ledger: p.ledger, config: cfg };
}

describe("the weekly health sweep", () => {
  it("keeps metric findings as notes and files only recurring bugs, once, under Next release", () => {
    const t = setup();
    write(t.repo, "src/big.ts", lines(80));
    write(t.repo, "lib/a.ts", lines(5, "x"));
    write(t.repo, "lib/b.ts", lines(5, "x"));
    write(t.repo, "lib/c.ts", lines(3, "y"));
    write(t.repo, "src/big.test.ts", "test('x', () => {});\n");
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-q", "-m", "chore: code");
    t.ledger.addStream({ id: "core", lane: "feature", owned_paths: ["lib/**"] });
    // Recorded outside a task, so no root-cause task exists yet and the sweep files the bug itself.
    for (let i = 0; i < 4; i++) recordBug(t.ledger, t.config, { text: "TypeError: cannot read properties of undefined (reading 'id')\n    at parse (src/big.ts:3:1)", kind: "test", source: "test", stream_id: "core" });

    const found = sweepCandidates(t.ledger, { ...t.config, checks: { ...t.config.checks, duplicateMinLines: 4 } }, t.repo);
    const keys = found.map((c) => c.key);
    expect(keys).toContain("large:src/big.ts");
    expect(keys).toContain("dup:core");
    expect(keys).toContain("tests:core");
    expect(keys.some((k) => k.startsWith("bug:"))).toBe(true);
    expect(keys).not.toContain("tests:src");

    const { added, notes } = fileFindings(t.ledger, found);
    // File size, duplication and missing tests are notes, never inbox tasks.
    expect(notes.map((c) => c.key)).toEqual(expect.arrayContaining(["large:src/big.ts", "dup:core", "tests:core"]));
    expect(added).toHaveLength(1);
    const bugTask = added[0]!;
    expect(bugTask).toMatchObject({ lane: MAINTENANCE_LANE, status: "inbox", milestone: NEXT_RELEASE, stream_id: "core" });
    expect(bugTask.title).toMatch(/\(cost: .*; benefit: /);
    expect(servesOf(t.ledger, bugTask.id)).toMatchObject({ kind: "bug", ref: expect.stringMatching(/^bug#\d+$/) });
    expect(foundBy(t.ledger, bugTask.id)).toBe("orchid");
    expect(t.ledger.listTasks().filter((x) => x.status === "inbox")).toHaveLength(1);
    // Never filed twice, even after the task is dropped.
    t.ledger.updateTask(bugTask.id, { status: "dropped" });
    expect(fileFindings(t.ledger, found).added).toHaveLength(0);
    t.p.close();
  });

  it("stores a one-line task title whatever the bug title ends with (#543 review)", () => {
    const t = setup();
    const title = "Fix the cause of bug #7: run `npm\ntest`";
    const { added } = fileFindings(t.ledger, [{ key: "bug:7", title, why: "seen 4 times", cost: "a task", benefit: "the class stops recurring", area: "src" }]);
    expect(added[0]!.title).toBe("Fix the cause of bug #7: run `npm test` (cost: a task; benefit: the class stops recurring; seen 4 times)");
    expect(added[0]!.title).not.toContain("\n");
    t.p.close();
  });

  it("writes a short weekly report with the notes, and asks no poll", () => {
    const t = setup();
    for (let i = 0; i < 9; i++) write(t.repo, `src/big${i}.ts`, lines(30 + i, `b${i}`));
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-q", "-m", "chore: code");
    t.ledger.logEvent("finding.noted", { by: "worker-1", text: "handlers.ts looks slow", why: "no reproduced failure attached", source: "agent" }, "worker-1");
    const r = runSweep(t.ledger, { ...t.config, health: { ...t.config.health, metrics: { ...t.config.health.metrics, fileLines: { on: true, budget: 20 } } } }, t.repo);
    expect(r.added).toHaveLength(0);
    expect(r.agentNotes.map((n) => n.text)).toEqual(["handlers.ts looks slow"]);
    expect(t.ledger.listQuestions()).toHaveLength(0);
    const text = formatSweep(r);
    expect(text.split("\n")[0]).toMatch(/^Weekly health report: \d+ note\(s\), not tasks\.$/);
    expect(text.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThanOrEqual(6);
    expect(text).toMatch(/and \d+ more/);
    expect(t.ledger.listEvents({ kind: "maintenance.report" }).at(-1)!.payload.text).toBe(text);
    t.p.close();
  });

  it("still applies the owner's votes on a poll asked before polls stopped", () => {
    const t = setup({ maintenance: { ...DEFAULT_CONFIG.maintenance, pollWinners: 1 } });
    for (const id of ["MAINT-A", "MAINT-B", "MAINT-C"]) t.ledger.addTask({ id, title: `fix ${id}`, status: "inbox", lane: MAINTENANCE_LANE });
    const q = t.ledger.askQuestion({ agent_id: "maintenance-poll:2026-11-30", kind: "poll", options: ["MAINT-A fix", "MAINT-B fix", "MAINT-C fix"], text: "Maintenance this week: vote.", recommend: "MAINT-A fix", why: "Test reason." });
    t.ledger.answerQuestion(q.id, `${q.options[1]}, ${q.options[2]}`, OWNER);
    t.ledger.logEvent("question.poll_closed", { id: q.id, counts: [0, 1, 3] });
    expect(applyPoll(t.ledger, t.config)).toEqual(["MAINT-C"]);
    expect(t.ledger.getTask("MAINT-C")!.status).toBe("planned");
    expect(t.ledger.getTask("MAINT-B")!.status).toBe("inbox");
    expect(applyPoll(t.ledger, t.config)).toEqual([]);
    t.p.close();
  });

  it("measures the maintenance share of stream-hours", () => {
    const t = setup();
    t.ledger.addStream({ id: "m", lane: MAINTENANCE_LANE });
    t.ledger.addStream({ id: "f1", lane: "feature" });
    t.ledger.addStream({ id: "f2", lane: "feature" });
    t.ledger.addStream({ id: "f3", lane: "feature" });
    const share = maintenanceShare(t.ledger, t.config, Date.now() + 3_600_000);
    expect(share.used).toBeCloseTo(0.25, 1);
    // The share has no limit to show beside it (#103 rule 4).
    expect(share).not.toHaveProperty("limit");
    expect(formatShare(share)).toMatch(/^Upkeep share: 2\d% of \d+ stream-hour\(s\) in maintenance streams, for: m\. Information only/);
    expect(formatShare(share)).not.toMatch(/limit/);
    t.p.close();
  });

  it("shows the upkeep share as a trend over earlier windows, with what the upkeep was for, and no limit blocks (#103 rule 4)", () => {
    const t = setup();
    const DAY = 86_400_000;
    const now = Date.now();
    const at = (id: string, from: number, to: number, status: "merged" | "open") =>
      t.ledger.db.prepare("UPDATE streams SET created_at = ?, updated_at = ?, status = ? WHERE id = ?").run(new Date(from).toISOString(), new Date(to).toISOString(), status, id);
    // Two weeks ago: half upkeep. This week: none, so the share falls.
    t.ledger.addStream({ id: "deps", lane: MAINTENANCE_LANE, display_name: "Dependency updates" });
    t.ledger.addStream({ id: "old", lane: "feature" });
    t.ledger.addStream({ id: "new", lane: "feature" });
    at("deps", now - 13 * DAY, now - 12 * DAY, "merged");
    at("old", now - 13 * DAY, now - 12 * DAY, "merged");
    at("new", now - 2 * DAY, now - DAY, "merged");
    const share = maintenanceShare(t.ledger, t.config, now);
    expect(share.used).toBe(0);
    expect(share.earlier).toEqual([null, null, 0.5]);
    const line = formatShare(share);
    expect(line).toContain("earlier weeks, oldest first: -, -, 50%");
    expect(line).toContain("Information only");
    // What the upkeep went to is named in the window it happened in.
    expect(maintenanceShare(t.ledger, t.config, now - 7 * DAY).for).toEqual(["Dependency updates"]);
    expect(formatShare(maintenanceShare(t.ledger, t.config, now - 7 * DAY))).toContain("for: Dependency updates");
    t.p.close();
  });
});

describe("old configs", () => {
  it("still load with maintenance.share, which is ignored: the upkeep share has no limit (#103 rule 4)", () => {
    const repo = tempRepo();
    for (const share of [0.3, 2]) {
      writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ maintenance: { share, windowDays: 14 } }));
      const config = loadConfig(repo);
      expect(config.maintenance).toEqual({ ...DEFAULT_CONFIG.maintenance, windowDays: 14 });
      expect(config.maintenance).not.toHaveProperty("share");
    }
    expect(DEFAULT_CONFIG.maintenance).not.toHaveProperty("share");
  });
});

describe("standard checks", () => {
  it("checks Conventional Commits", () => {
    expect(commitMessageProblem("feat(parser): keep styling\n\nbody")).toBeUndefined();
    expect(commitMessageProblem("fix!: drop node 18")).toBeUndefined();
    expect(commitMessageProblem("Merge branch 'main'")).toBeUndefined();
    expect(commitMessageProblem("# comment\n\nupdate stuff")).toContain("is not a Conventional Commit");
    expect(commitMessageProblem("")).toContain("empty");
  });

  it("finds broken links and missing named paths in the docs, and missing contract tests", () => {
    const repo = tempRepo();
    write(repo, "docs/a.md", "See [b](b.md), [gone](missing.md), [web](https://x.y) and [anchor](#top).\n```\n[x](nope.md)\n```\n");
    write(repo, "docs/b.md", "ok\n");
    write(repo, "CLAUDE.md", "Code is in `src/real.ts` and `src/ghost.ts` and `src/*.ts`.\n");
    write(repo, "src/real.ts", "x\n");
    write(repo, "src/providers/alpha.ts", "x\n");
    write(repo, "src/providers/beta.ts", "x\n");
    write(repo, "test/contracts/alpha.test.ts", "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "docs: things");
    expect(docsCheck(repo, DEFAULT_CONFIG).map((f) => `${f.file}: ${f.message}`)).toEqual([
      "CLAUDE.md: line 1: path does not exist: `src/ghost.ts`",
      "docs/a.md: line 1: broken link: missing.md",
      "docs/a.md: line 1: broken link, no heading for #top: #top",
    ]); // Orphans are advice in `orchid docs check`, so not a failing standard (#140).
    expect(contractKits(repo, [{ registry: "src/providers/**", tests: "test/contracts/{name}.test.ts" }]).map((f) => f.file)).toEqual(["src/providers/beta.ts"]);

    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "x.txt", "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "wip");
    const found = runStandards(repo, { ...DEFAULT_CONFIG, standards: ["conventional-commits"] });
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('"wip" is not a Conventional Commit');
  });
});

describe("redo-better candidates are optional (#140)", () => {
  it("the redo_better gate is off by default, and a project can turn it on", () => {
    expect(gateMode(DEFAULT_CONFIG, "redo_better")).toBe("off");
    expect(gateMode({ ...DEFAULT_CONFIG, enforcement: "block" }, "redo_better")).toBe("off");
    expect(gateMode({ ...DEFAULT_CONFIG, gates: { redo_better: "warn" } }, "redo_better")).toBe("warn");
  });

  it("a project that turns it on with warn is not tightened by risk tier", () => {
    const t = setup();
    const config = { ...t.config, gates: { redo_better: "warn" as const } };
    const high = t.ledger.addTask({ id: "H1", title: "x", status: "planned", risk: "high" });
    const medium = t.ledger.addTask({ id: "M1", title: "y", status: "planned", risk: "medium" });
    expect(effectiveMode(t.ledger, config, "redo_better", high)).toBe("warn");
    expect(effectiveMode(t.ledger, config, "redo_better", medium)).toBe("warn");
    expect(effectiveMode(t.ledger, t.config, "redo_better", high)).toBe("off");
    t.p.close();
  });

  it("a plan without the section passes the ready move, unless the project turns the gate on", () => {
    const t = setup();
    const dir = t.p.paths.dir;
    mkdirSync(path.join(dir, "plans"), { recursive: true });
    writeFileSync(path.join(dir, "plans", "T1.md"), "## Scope\nx\n## Done when\n- the regression is covered\n\n## Risk\nlow\n## Test plan\nx\n## Files\nx\n");
    const task = t.ledger.addTask({ id: "T1", title: "x", status: "planned" });
    expect(checkMove({ ledger: t.ledger, orchidDir: dir, root: t.repo, config: t.config }, task, "ready")).toMatchObject({ ok: true });
    const on = { ...t.config, gates: { redo_better: "warn" as const } };
    expect(checkMove({ ledger: t.ledger, orchidDir: dir, root: t.repo, config: on }, task, "ready")).toMatchObject({ ok: false, gate: "redo_better" });
    // Off, it never hides the reproduction an issue's task still needs.
    const issue = t.ledger.addTask({ id: "GH-7", title: "Tabs", status: "planned", issue: 7, lane: "fix" });
    writeFileSync(path.join(dir, "plans", "GH-7.md"), "## Scope\nx\n## Done when\n- the regression is covered\n\n## Risk\nlow\n## Test plan\nx\n## Files\nx\n");
    expect(checkMove({ ledger: t.ledger, orchidDir: dir, root: t.repo, config: t.config }, issue, "ready")).toMatchObject({ ok: false, gate: "repro" });
    t.p.close();
  });

  it("a handoff without the section raises nothing", async () => {
    const { subagentStop } = await import("../../src/hooks/handlers.js");
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "x", status: "running" });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", session_id: "s1", status: "running" });
    t.ledger.registerAgent({ role: "worker", id: "w2", task_id: "T1", session_id: "s2", status: "running" });
    const ctx = { project: t.p, config: t.config, env: {} };
    subagentStop({ agent_id: "s1", last_assistant_message: "Done. Tests pass." } as never, ctx);
    subagentStop({ agent_id: "s2", last_assistant_message: "Done.\n\n## Redo-better candidates\nNone found." } as never, ctx);
    expect(t.ledger.eventsSince(0, "gate.would_block").filter((e) => e.payload.gate === "redo_better")).toEqual([]);
    t.p.close();
  });
});
