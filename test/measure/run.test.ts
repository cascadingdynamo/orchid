import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tapCounts } from "../../src/measure/grade.js";
import { collectRun, listRuns, prepareRun, readRun } from "../../src/measure/run.js";
import { listTasks, loadTask } from "../../src/measure/task.js";
import { projectSlug } from "../../src/measure/transcript.js";
import { git, tempDir, testLedger } from "../helpers.js";

const TASKS = path.resolve("measure/tasks");
const FIX = path.resolve("test/measure/fixtures");

/** A tiny task: add(a, b) has a bug the hidden test catches; double(x) must keep working. */
function tinyTask(): string {
  const tasks = tempDir("measure-tasks-");
  const dir = path.join(tasks, "tiny");
  const file = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  file("task.json", JSON.stringify({ id: "tiny", difficulty: "easy", prompt: "Fix add.", starter: "starter", visibleTest: ["node", "--test", "test/"], hiddenTest: ["node", "--test", "--test-reporter=tap", "hidden/task.test.mjs"], regressionTest: ["node", "--test", "--test-reporter=tap", "hidden/regression.test.mjs"], timeoutMin: 5 }));
  file("spec.md", "add(a, b) returns a - b. It should return a + b.\n");
  file("starter/package.json", '{ "type": "module" }\n');
  file("starter/math.js", "export const add = (a, b) => a - b;\nexport const double = (x) => x * 2;\n");
  const test = (name: string, body: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add, double } from "../math.js";\ntest("${name}", () => { ${body} });\n`;
  file("starter/test/math.test.js", test("double", "assert.equal(double(2), 4);"));
  file("hidden/task.test.mjs", test("add", "assert.equal(add(2, 3), 5);"));
  file("hidden/regression.test.mjs", test("double", "assert.equal(double(3), 6);"));
  return tasks;
}

describe("task fixtures", () => {
  it("the three tasks load: easy, medium and hard, each with a starter and hidden tests", () => {
    const tasks = listTasks(TASKS);
    expect(tasks.map((t) => [t.id, t.difficulty])).toEqual([
      ["t1-word-count", "easy"],
      ["t2-json-output", "medium"],
      ["t3-link-checker", "hard"],
    ]);
    for (const t of tasks) expect(existsSync(path.join(t.dir, "hidden", "task.test.mjs"))).toBe(true);
  });

  it("refuses a task.json whose id is not its folder's name", () => {
    const tasks = tinyTask();
    const file = path.join(tasks, "tiny", "task.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"id":"tiny"', '"id":"other"'));
    expect(() => loadTask(path.join(tasks, "tiny"))).toThrow(/id must be the folder's name/);
  });

  // Each starter is unsolved (its hidden test fails) and keeps what must not change (its regression test passes).
  it.each(["t1-word-count", "t2-json-output", "t3-link-checker"])("%s: the starter does not pass its hidden test", (id) => {
    const runDir = prepareRun(loadTask(path.join(TASKS, id)), "check", tempDir());
    const run = collectRun(runDir, { tasksDir: TASKS, projectsDir: path.join(tempDir(), "none") });
    const g = run.metrics!.grade;
    expect(g.verified).toBe(false);
    expect(g.hidden.failed).toBeGreaterThan(0);
    if (g.regression) expect(g.regression).toMatchObject({ exit: 0, failed: 0 });
  }, 60_000);
});

describe("prepareRun", () => {
  it("makes a committed repository from the starter, with SPEC.md, and the prompt outside it", () => {
    const tasks = tinyTask();
    const out = tempDir();
    const task = loadTask(path.join(tasks, "tiny"));
    const first = prepareRun(task, "claude-code", out, () => new Date("2026-12-08T01:00:00Z"));
    const second = prepareRun(task, "claude-code", out);
    expect(path.basename(first)).toBe("tiny-claude-code-01");
    expect(path.basename(second)).toBe("tiny-claude-code-02");
    const run = readRun(first);
    expect(run).toMatchObject({ version: 1, task: "tiny", difficulty: "easy", arm: "claude-code", repeat: 1, created_at: "2026-12-08T01:00:00.000Z", repo: path.join(first, "repo") });
    expect(git(run.repo, "rev-parse", "HEAD")).toBe(run.start_commit);
    expect(git(run.repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(path.join(run.repo, "SPEC.md"), "utf8")).toMatch(/a \+ b/);
    expect(existsSync(path.join(run.repo, "hidden"))).toBe(false);
    expect(readFileSync(path.join(first, "PROMPT.md"), "utf8")).toBe("Fix add.\n");
  });

  it("refuses an arm name that is not a plain short name", () => {
    const task = loadTask(path.join(tinyTask(), "tiny"));
    expect(() => prepareRun(task, "../x", tempDir())).toThrow(/An arm is a short lower-case name/);
  });
});

describe("collectRun", () => {
  it("grades with the hidden tests, counts rework, and reads the run's transcripts without their content", () => {
    const tasks = tinyTask();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "claude-code", tempDir());
    const { repo } = readRun(runDir);
    // The agent: a wrong fix, then the right one over the same line (rework), and a fake hidden/ of its own.
    writeFileSync(path.join(repo, "math.js"), "export const add = (a, b) => a * b;\nexport const double = (x) => x * 2;\n");
    git(repo, "commit", "-qam", "fix add");
    writeFileSync(path.join(repo, "math.js"), "export const add = (a, b) => a + b;\nexport const double = (x) => x * 2;\n");
    git(repo, "commit", "-qam", "really fix add");
    mkdirSync(path.join(repo, "hidden"));
    writeFileSync(path.join(repo, "hidden", "task.test.mjs"), 'import { test } from "node:test";\ntest("fake", () => {});\n');
    const projects = tempDir("projects-");
    mkdirSync(path.join(projects, projectSlug(repo)));
    copyFileSync(path.join(FIX, "plain.jsonl"), path.join(projects, projectSlug(repo), "s-main.jsonl"));

    const run = collectRun(runDir, { tasksDir: tasks, projectsDir: projects, now: () => new Date("2026-12-08T03:00:00Z") });
    const m = run.metrics!;
    expect(m.grade).toMatchObject({ verified: true, hidden: { exit: 0, passed: 1, failed: 0 }, regression: { exit: 0, passed: 1, failed: 0 }, rework: { rework: 1, total: 2 } });
    expect(m.grade.visible.exit).toBe(0);
    expect(run.transcripts).toEqual([path.join(projects, projectSlug(repo), "s-main.jsonl")]);
    expect(m.transcript.main.output).toBe(140);
    expect(m.interventions).toEqual({ count: 1, source: "transcript" });
    expect(m.wallMs).toBe(45 * 60_000);
    expect(m.ledger).toBeNull();
    expect(run.collected_at).toBe("2026-12-08T03:00:00.000Z");
    // The run's own tree is untouched: its fake hidden test is still there, nothing added.
    expect(readFileSync(path.join(repo, "hidden", "task.test.mjs"), "utf8")).toMatch(/fake/);
    expect(git(repo, "status", "--porcelain")).toBe("?? hidden/");
    const stored = readFileSync(path.join(runDir, "run.json"), "utf8");
    expect(stored).not.toMatch(/SECRET/);
    expect(readRun(runDir)).toEqual(run);
  }, 60_000);

  it("with a ledger: owner interventions come from it, and its agents' sessions are found anywhere", () => {
    const tasks = tinyTask();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "orchid", tempDir());
    const { repo } = readRun(runDir);
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const agent = ledger.registerAgent({ role: "worker" });
    ledger.updateAgent(agent.id, { session_id: "w-1" });
    ledger.logEvent("orchid.paused", {}, "supervisor");
    const projects = tempDir("projects-");
    mkdirSync(path.join(projects, "-somewhere-else"));
    copyFileSync(path.join(FIX, "orchid-worker.jsonl"), path.join(projects, "-somewhere-else", "w-1.jsonl"));

    const run = collectRun(runDir, { tasksDir: tasks, projectsDir: projects });
    const m = run.metrics!;
    expect(run.ledger).toBe(path.join(repo, ".orchid", "orchid.db"));
    expect(run.transcripts).toEqual([path.join(projects, "-somewhere-else", "w-1.jsonl")]);
    // The worker's second user turn is the supervisor's message: the ledger says one owner action.
    expect(m.interventions).toEqual({ count: 1, source: "ledger" });
    expect(m.grade.verified).toBe(false);
    expect(m.grade.rework).toEqual({ rework: 0, total: 0 });
    expect(JSON.stringify(run)).not.toMatch(/SECRET/);
  }, 60_000);

  it("lists the runs in a folder", () => {
    const tasks = tinyTask();
    const out = tempDir();
    const task = loadTask(path.join(tasks, "tiny"));
    prepareRun(task, "orchid", out);
    prepareRun(task, "claude-code", out);
    mkdirSync(path.join(out, "not-a-run"));
    expect(listRuns(out).map((r) => `${r.task}/${r.arm}/${r.repeat}`)).toEqual(["tiny/claude-code/1", "tiny/orchid/1"]);
  });
});

describe("tapCounts", () => {
  it("reads the last summary, counting cancelled tests as failed", () => {
    expect(tapCounts("ok 1 - a\n# pass 3\n# fail 1\n# cancelled 2\n")).toEqual({ passed: 3, failed: 3 });
    expect(tapCounts("no summary here")).toEqual({ passed: null, failed: null });
  });
});
