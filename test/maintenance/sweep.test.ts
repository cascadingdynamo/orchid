import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { recordBug } from "../../src/bugs/bugs.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { applyPoll, fileCandidates, maintenanceShare, MAINTENANCE_LANE, pollTag, postPoll, sweepCandidates, weekOf } from "../../src/maintenance/sweep.js";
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
  it("files large files, duplicates, untested areas and recurring bugs as maintenance candidates, once", () => {
    const t = setup();
    write(t.repo, "src/big.ts", lines(80));
    write(t.repo, "lib/a.ts", lines(5, "x"));
    write(t.repo, "lib/b.ts", lines(5, "x"));
    write(t.repo, "lib/c.ts", lines(3, "y"));
    write(t.repo, "src/big.test.ts", "test('x', () => {});\n");
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-q", "-m", "chore: code");
    t.ledger.addStream({ id: "core", lane: "feature", owned_paths: ["lib/**"] });
    for (let i = 0; i < 4; i++) recordBug(t.ledger, t.config, { text: "TypeError: cannot read properties of undefined (reading 'id')\n    at parse (src/big.ts:3:1)", kind: "test", source: "test", stream_id: "core" });

    const found = sweepCandidates(t.ledger, { ...t.config, checks: { ...t.config.checks, duplicateMinLines: 4 } }, t.repo);
    const keys = found.map((c) => c.key);
    expect(keys).toContain("large:src/big.ts");
    expect(keys).toContain("dup:core");
    expect(keys).toContain("tests:core");
    expect(keys.some((k) => k.startsWith("bug:"))).toBe(true);
    expect(keys).not.toContain("tests:src");

    const added = fileCandidates(t.ledger, found);
    expect(added.length).toBe(found.length);
    expect(added.every((x) => x.lane === MAINTENANCE_LANE && x.status === "inbox")).toBe(true);
    expect(added.find((x) => x.title.startsWith("Add tests for core"))!.stream_id).toBe("core");
    expect(added[0]!.title).toMatch(/Cost: .*Benefit: /);
    // Never filed twice, even after the task is dropped.
    expect(fileCandidates(t.ledger, found)).toHaveLength(0);
    t.p.close();
  });

  it("posts one poll a week and promotes the most-voted candidates", () => {
    const t = setup({ maintenance: { ...DEFAULT_CONFIG.maintenance, pollWinners: 1 } });
    for (const id of ["MAINT-A", "MAINT-B", "MAINT-C"]) t.ledger.addTask({ id, title: `fix ${id}`, status: "inbox", lane: MAINTENANCE_LANE });
    const now = Date.parse("2026-12-03T10:00:00Z");
    const qid = postPoll(t.ledger, now)!;
    expect(qid).toBeGreaterThan(0);
    expect(postPoll(t.ledger, now)).toBeUndefined();
    const q = t.ledger.getQuestion(qid)!;
    expect(q.agent_id).toBe(pollTag(weekOf(now)));
    expect(weekOf(now)).toBe("2026-11-30");
    t.ledger.answerQuestion(qid, `${q.options[1]}, ${q.options[2]}`);
    t.ledger.logEvent("question.poll_closed", { id: qid, counts: [0, 1, 3] });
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
    expect(share.target).toBe(0.2);
    t.p.close();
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
      "docs/a.md: no hub links to it. Link it from a hub, merge it into another doc, or delete it.",
      "docs/b.md: no hub links to it. Link it from a hub, merge it into another doc, or delete it.",
    ]);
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

describe("redo-better candidates in handoffs", () => {
  it("warns when a worker's handoff has no redo-better section", async () => {
    const { subagentStop } = await import("../../src/hooks/handlers.js");
    const t = setup();
    t.ledger.addTask({ id: "T1", title: "x", status: "running" });
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", session_id: "s1", status: "running" });
    t.ledger.registerAgent({ role: "worker", id: "w2", task_id: "T1", session_id: "s2", status: "running" });
    const ctx = { project: t.p, config: t.config, env: {} };
    subagentStop({ agent_id: "s1", last_assistant_message: "Done. Tests pass." } as never, ctx);
    subagentStop({ agent_id: "s2", last_assistant_message: "Done.\n\n## Redo-better candidates\nNone found." } as never, ctx);
    const warned = t.ledger.eventsSince(0, "gate.would_block").filter((e) => e.payload.gate === "redo_better");
    expect(warned.map((e) => e.payload.agent)).toEqual(["w1"]);
    t.p.close();
  });
});
