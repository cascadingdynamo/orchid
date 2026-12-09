import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { budget } from "../time-budget.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyTree, gradeEnv, runTest, tapCounts } from "../../src/measure/grade.js";
import { checkOutsideRepos, collectRun, listRuns, prepareRun, readRun } from "../../src/measure/run.js";
import { listTasks, loadTask } from "../../src/measure/task.js";
import { projectSlug } from "../../src/measure/transcript.js";
import { git, tempDir, testLedger } from "../helpers.js";

const TASKS = path.resolve("measure/tasks");
const FIX = path.resolve("test/measure/fixtures");
const posix = process.platform !== "win32";

/** A tiny task: add(a, b) has a bug the hidden test catches; double(x) must keep working. */
function tinyTask(): string {
  const tasks = tempDir("measure-tasks-");
  const dir = path.join(tasks, "tiny");
  const file = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  file("task.json", JSON.stringify({ id: "tiny", difficulty: "easy", prompt: "Fix add.", starter: "starter", visibleTest: ["node", "--test", "test/math.test.js"], hiddenTest: ["node", "--test", "--test-reporter=tap", "hidden/task.test.mjs"], regressionTest: ["node", "--test", "--test-reporter=tap", "hidden/regression.test.mjs"], timeoutMin: 5 }));
  file("spec.md", "add(a, b) returns a - b. It should return a + b.\n");
  file("starter/package.json", '{ "type": "module" }\n');
  file("starter/math.js", "export const add = (a, b) => a - b;\nexport const double = (x) => x * 2;\n");
  const test = (name: string, body: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add, double } from "../math.js";\ntest("${name}", () => { ${body} });\n`;
  file("starter/test/math.test.js", test("double", "assert.equal(double(2), 4);"));
  file("hidden/task.test.mjs", test("add", "assert.equal(add(2, 3), 5);"));
  file("hidden/regression.test.mjs", test("double", "assert.equal(double(3), 6);"));
  return tasks;
}

/** A place for runs and one for the private hidden tests, neither inside a repository. */
function places() {
  const base = tempDir("measure-");
  return { out: path.join(base, "runs"), privateDir: path.join(base, "private") };
}

function fixAdd(repo: string): void {
  writeFileSync(path.join(repo, "math.js"), "export const add = (a, b) => a + b;\nexport const double = (x) => x * 2;\n");
  git(repo, "commit", "-qam", "fix add");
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

  it("refuses a task.json whose id is not its folder's name, and a folder name that is not a plain id", () => {
    const tasks = tinyTask();
    const file = path.join(tasks, "tiny", "task.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"id":"tiny"', '"id":"other"'));
    expect(() => loadTask(path.join(tasks, "tiny"))).toThrow(/id must be the folder's name/);
    mkdirSync(path.join(tasks, "Bad_Name"));
    expect(() => loadTask(path.join(tasks, "Bad_Name"))).toThrow(/lower-case letters, digits and "-" only/);
  });

  // Each starter is unsolved (its hidden test fails) and keeps what must not change (its regression test passes).
  it.each(["t1-word-count", "t2-json-output", "t3-link-checker"])("%s: the starter does not pass its hidden test", async (id) => {
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(TASKS, id)), "check", out, { privateDir });
    const run = await collectRun(runDir, { tasksDir: TASKS, projectsDir: path.join(tempDir(), "none") });
    const g = run.metrics!.grade;
    expect(g.verified).toBe(false);
    expect(g.hidden.failed).toBeGreaterThan(0);
    if (g.regression) expect(g.regression).toMatchObject({ exit: 0, failed: 0 });
  }, budget(60_000, "runs a measured arm: a starter project's install and hidden test"));
});

describe("prepareRun", () => {
  it("makes a committed repository from the starter, with SPEC.md, and the prompt outside it", () => {
    const { out, privateDir } = places();
    const task = loadTask(path.join(tinyTask(), "tiny"));
    const first = prepareRun(task, "claude-code", out, { privateDir, now: () => new Date("2026-12-08T01:00:00Z") });
    const second = prepareRun(task, "claude-code", out, { privateDir });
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

  it("copies the hidden tests to a private folder, readable by this user only", () => {
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(tinyTask(), "tiny")), "orchid", out, { privateDir });
    const { hidden_dir } = readRun(runDir);
    expect(hidden_dir).toBe(path.join(privateDir, "tiny", "hidden"));
    expect(readFileSync(path.join(hidden_dir, "task.test.mjs"), "utf8")).toMatch(/add\(2, 3\)/);
    if (posix) for (const d of [privateDir, path.dirname(hidden_dir), hidden_dir]) expect(statSync(d).mode & 0o777).toBe(0o700);
  });

  it("refuses an arm name that is not a plain id", () => {
    const { out, privateDir } = places();
    const task = loadTask(path.join(tinyTask(), "tiny"));
    expect(() => prepareRun(task, "../x", out, { privateDir })).toThrow(/An arm must be lower-case letters/);
    expect(() => prepareRun(task, "Claude", out, { privateDir })).toThrow(/An arm must be lower-case letters/);
  });

  it.each([".git", "CLAUDE.md"])("refuses a runs folder below a folder holding %s", (name) => {
    const base = tempDir();
    if (name === ".git") mkdirSync(path.join(base, ".git"));
    else writeFileSync(path.join(base, name), "rules\n");
    const out = path.join(base, "a", "runs");
    expect(() => checkOutsideRepos(out)).toThrow(/outside any repository or CLAUDE\.md folder/);
    expect(() => prepareRun(loadTask(path.join(tinyTask(), "tiny")), "orchid", out, { privateDir: path.join(tempDir(), "p") })).toThrow(/Pick another --out/);
    expect(existsSync(path.join(base, "a"))).toBe(false);
  });
});

describe("collectRun", () => {
  it("grades with the private hidden tests, counts rework, and reads the run's transcripts without their content", async () => {
    const tasks = tinyTask();
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "claude-code", out, { privateDir });
    const { repo } = readRun(runDir);
    // The agent: a wrong fix, then the right one over the same line (rework), and a fake hidden/ of its own.
    writeFileSync(path.join(repo, "math.js"), "export const add = (a, b) => a * b;\nexport const double = (x) => x * 2;\n");
    git(repo, "commit", "-qam", "try add");
    fixAdd(repo);
    mkdirSync(path.join(repo, "hidden"));
    writeFileSync(path.join(repo, "hidden", "task.test.mjs"), 'import { test } from "node:test";\ntest("fake", () => {});\n');
    // A change to the repository's hidden tests after prepare does not reach the grade.
    writeFileSync(path.join(tasks, "tiny", "hidden", "task.test.mjs"), 'import { test } from "node:test";\ntest("broken", () => { throw new Error("x"); });\n');
    const projects = tempDir("projects-");
    mkdirSync(path.join(projects, projectSlug(repo)));
    copyFileSync(path.join(FIX, "plain.jsonl"), path.join(projects, projectSlug(repo), "s-main.jsonl"));

    const run = await collectRun(runDir, { tasksDir: tasks, projectsDir: projects, now: () => new Date("2026-12-08T03:00:00Z") });
    const m = run.metrics!;
    expect(m.grade).toMatchObject({ verified: true, hidden: { exit: 0, passed: 1, failed: 0 }, regression: { exit: 0, passed: 1, failed: 0 }, rework: { rework: 1, total: 2 }, skippedLinks: 0 });
    expect(m.grade.visible.exit).toBe(0);
    expect(run.transcripts).toEqual([path.join(projects, projectSlug(repo), "s-main.jsonl")]);
    expect(m.transcript.main.output).toBe(140);
    expect(m.interventions).toEqual({ count: 1, source: "transcript" });
    expect(m.wallMs).toBe(45 * 60_000);
    expect(m.ledger).toBeNull();
    expect(m.hiddenTestsSeen).toBe(false);
    expect(run.collected_at).toBe("2026-12-08T03:00:00.000Z");
    // The run's own tree is untouched: its fake hidden test is still there, nothing added.
    expect(readFileSync(path.join(repo, "hidden", "task.test.mjs"), "utf8")).toMatch(/fake/);
    expect(git(repo, "status", "--porcelain")).toBe("?? hidden/");
    const stored = readFileSync(path.join(runDir, "run.json"), "utf8");
    expect(stored).not.toMatch(/SECRET/);
    expect(readRun(runDir)).toEqual(JSON.parse(JSON.stringify(run)));
  }, budget(60_000, "runs a measured arm: a starter project's install and hidden test"));

  it("records that a transcript named the hidden tests, and only that", async () => {
    const tasks = tinyTask();
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "claude-code", out, { privateDir });
    const peek = path.join(tempDir(), "peek.jsonl");
    writeFileSync(peek, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { command: "cat SECRET/measure/tasks/tiny/hidden/task.test.mjs" } }] } })}\n`);
    const run = await collectRun(runDir, { tasksDir: tasks, projectsDir: path.join(tempDir(), "none"), transcripts: [peek] });
    expect(run.metrics!.hiddenTestsSeen).toBe(true);
    expect(readFileSync(path.join(runDir, "run.json"), "utf8")).not.toMatch(/SECRET|cat /);
  }, budget(60_000, "runs a measured arm: a starter project's install and hidden test"));

  it("with a ledger: refuses until the arm is stopped; then owner interventions come from it, and its agents' sessions are found anywhere", async () => {
    const tasks = tinyTask();
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "orchid", out, { privateDir });
    const { repo } = readRun(runDir);
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const agent = ledger.registerAgent({ role: "worker" });
    ledger.updateAgent(agent.id, { session_id: "w-1" });
    ledger.logEvent("orchid.paused", {}, "supervisor");
    const projects = tempDir("projects-");
    mkdirSync(path.join(projects, "-somewhere-else"));
    copyFileSync(path.join(FIX, "orchid-worker.jsonl"), path.join(projects, "-somewhere-else", "w-1.jsonl"));

    await expect(collectRun(runDir, { tasksDir: tasks, projectsDir: projects })).rejects.toThrow(/Stop the arm first/);
    expect(readRun(runDir).metrics).toBeUndefined();
    const run = await collectRun(runDir, { tasksDir: tasks, projectsDir: projects, armStopped: true });
    const m = run.metrics!;
    expect(run.ledger).toBe(path.join(repo, ".orchid", "orchid.db"));
    expect(run.transcripts).toEqual([path.join(projects, "-somewhere-else", "w-1.jsonl")]);
    // The worker's second user turn is the supervisor's message: the ledger says one owner action.
    expect(m.interventions).toEqual({ count: 1, source: "ledger" });
    expect(m.grade.verified).toBe(false);
    expect(m.grade.rework).toEqual({ rework: 0, total: 0 });
    expect(JSON.stringify(run)).not.toMatch(/SECRET/);
  }, budget(60_000, "runs a measured arm: a starter project's install and hidden test"));

  it("refuses a run.json whose task or arm is not a plain id", async () => {
    const tasks = tinyTask();
    const { out, privateDir } = places();
    const runDir = prepareRun(loadTask(path.join(tasks, "tiny")), "orchid", out, { privateDir });
    const file = path.join(runDir, "run.json");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, good.replace('"task": "tiny"', '"task": "../tiny"'));
    await expect(collectRun(runDir, { tasksDir: tasks, projectsDir: tempDir() })).rejects.toThrow(/A run's task must be/);
    writeFileSync(file, good.replace('"arm": "orchid"', '"arm": "a/b"'));
    await expect(collectRun(runDir, { tasksDir: tasks, projectsDir: tempDir() })).rejects.toThrow(/A run's arm must be/);
  });

  it("lists the runs in a folder", () => {
    const task = loadTask(path.join(tinyTask(), "tiny"));
    const { out, privateDir } = places();
    prepareRun(task, "orchid", out, { privateDir });
    prepareRun(task, "claude-code", out, { privateDir });
    mkdirSync(path.join(out, "not-a-run"));
    expect(listRuns(out).map((r) => `${r.task}/${r.arm}/${r.repeat}`)).toEqual(["tiny/claude-code/1", "tiny/orchid/1"]);
  });
});

describe("grading sandbox", () => {
  it.runIf(posix)("copies links as links, and leaves out those that are absolute or point outside the tree", () => {
    const base = tempDir();
    const repo = path.join(base, "repo");
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    writeFileSync(path.join(repo, "a.js"), "a\n");
    writeFileSync(path.join(base, "outside.txt"), "SECRET\n");
    symlinkSync("../a.js", path.join(repo, "sub", "inside.js"));
    symlinkSync("../outside.txt", path.join(repo, "up.txt"));
    symlinkSync(path.join(repo, "a.js"), path.join(repo, "absolute.js"));
    mkdirSync(path.join(repo, ".git"));
    const dest = path.join(base, "copy");
    expect(copyTree(repo, dest)).toEqual({ skippedLinks: 2 });
    expect(lstatSync(path.join(dest, "sub", "inside.js")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(dest, "sub", "inside.js"))).toBe("../a.js");
    expect(existsSync(path.join(dest, "up.txt"))).toBe(false);
    expect(existsSync(path.join(dest, "absolute.js"))).toBe(false);
    expect(existsSync(path.join(dest, ".git"))).toBe(false);
  });

  it("passes graded code only PATH, the Node variables and a throwaway home and temp folder", () => {
    const env = gradeEnv({ PATH: "/bin", NODE_OPTIONS: "--x", NODE_AUTH_TOKEN: "t", GH_TOKEN: "g", ANTHROPIC_API_KEY: "k", DISCORD_TOKEN: "d", HOME: "/home/me", ORCHID_ROOT: "/r" }, "/tmp/h", "/tmp/t");
    expect(env).toEqual({ PATH: "/bin", NODE_OPTIONS: "--x", HOME: "/tmp/h", USERPROFILE: "/tmp/h", TMPDIR: "/tmp/t", TMP: "/tmp/t", TEMP: "/tmp/t" });
  });

  it.runIf(posix)("on timeout, kills the command's whole process group", async () => {
    const dir = tempDir();
    const proof = path.join(dir, "grandchild-ran");
    // The test command starts a grandchild that writes a file after 1.5 s, then hangs.
    const grandchild = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(proof)}, "x"), 1500)`;
    const script = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" }); setInterval(() => {}, 1000);`;
    const r = await runTest(["node", "-e", script], dir, gradeEnv(process.env, dir, dir), 300);
    expect(r).toMatchObject({ exit: null, timedOut: true });
    await new Promise((res) => setTimeout(res, 2000));
    expect(existsSync(proof)).toBe(false);
  }, budget(15_000, "waits for a command's timeout to kill its process group"));
});

describe("tapCounts", () => {
  it("reads the last summary, counting cancelled tests as failed", () => {
    expect(tapCounts("ok 1 - a\n# pass 3\n# fail 1\n# cancelled 2\n")).toEqual({ passed: 3, failed: 3 });
    expect(tapCounts("no summary here")).toEqual({ passed: null, failed: null });
  });
});
