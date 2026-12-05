import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { joinCommand } from "../../src/jobs/run.js";
import { unwrappedKind } from "../../src/jobs/kinds.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, selfChecked, tempDir, tempRepo } from "../helpers.js";

async function orchid(cwd: string, jobs: JobQueue, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  // Keep PATH: node may live outside /usr/bin (nvm), and the run's shell needs to find it.
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function setup() {
  const repo = tempRepo();
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  return { repo, jobs, ledger: () => new Ledger(path.join(repo, ".orchid", "orchid.db")) };
}

describe("orchid run", () => {
  it("runs the command, keeps its exit code, and records branch, commit, cleanliness and a log", async () => {
    const t = setup();
    const head = git(t.repo, "rev-parse", "HEAD");
    const pass = await orchid(t.repo, t.jobs, {}, "run", "test", "--task", "T1", "--", "node", "-e", "console.log('all good')");
    expect(pass.code).toBe(0);
    expect(pass.err).toMatch(/test passed in .* on [0-9a-f]{10}\. Run #1/);

    const fail = await orchid(t.repo, t.jobs, { ORCHID_TASK_ID: "T1" }, "run", "test", "--", "exit 3");
    expect(fail.code).toBe(3);

    const ledger = t.ledger();
    const [first, second] = ledger.listRuns({ task_id: "T1" });
    expect(first).toMatchObject({ kind: "test", branch: "main", commit_sha: head, clean: 1, exit_code: 0 });
    expect(readFileSync(first!.log_path!, "utf8")).toContain("all good");
    expect(second).toMatchObject({ exit_code: 3, command: "exit 3" });
    expect(ledger.passingRun("T1", head)?.id).toBe(first!.id);
    ledger.close();
    expect(t.jobs.list()).toEqual([]); // the slot was given back
  });

  it("records a commit whose hook ran the checks against the commit it made", async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, "a.txt"), "a\n");
    git(t.repo, "add", "a.txt");
    const before = git(t.repo, "rev-parse", "HEAD");
    const r = await orchid(t.repo, t.jobs, {}, "run", "commit", "--task", "T1", "--", "git", "commit", "-q", "-m", "add a");
    expect(r.code).toBe(0);
    const after = git(t.repo, "rev-parse", "HEAD");
    expect(after).not.toBe(before);
    const ledger = t.ledger();
    expect(ledger.listRuns({ task_id: "T1" })[0]).toMatchObject({ kind: "commit", commit_sha: after, clean: 1, exit_code: 0 });
    ledger.close();
  });

  it("does not count a run from a dirty tree as evidence", async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, "README.md"), "changed\n");
    const r = await orchid(t.repo, t.jobs, {}, "run", "test", "--task", "T1", "--", "true");
    expect(r.err).toContain("uncommitted changes");
    const ledger = t.ledger();
    expect(ledger.listRuns()[0]!.clean).toBe(0);
    expect(ledger.passingRun("T1", git(t.repo, "rev-parse", "HEAD"))).toBeUndefined();
    ledger.close();
  });

  it("gives up with exit 75 when no slot frees up in time", async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ jobKinds: { slow: { pool: "heavy", patterns: [], maxWaitMinutes: 0.001 } } }));
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-q", "-m", "config");
    const holder = t.jobs.enqueue({ pool: "heavy", slots: 1, kind: "build", project: "/other", command: "make", cwd: "/other" });
    expect(t.jobs.tryAcquire(holder)).toBe(true);
    const r = await orchid(t.repo, t.jobs, {}, "run", "slow", "--", "true");
    expect(r.code).toBe(75);
    expect(r.err).toContain('waiting for a "heavy" slot');
    expect(r.err).toContain("giving up (exit 75)");
    expect(t.jobs.list().map((j) => j.id)).toEqual([holder]);
  });

  it("skips the queue inside another orchid run, but still records the run", async () => {
    const t = setup();
    const holder = t.jobs.enqueue({ pool: "test", slots: 1, kind: "test", project: "/other", command: "x", cwd: "/other" });
    t.jobs.tryAcquire(holder);
    const r = await orchid(t.repo, t.jobs, { ORCHID_JOB_HELD: "1", PATH: process.env.PATH }, "run", "test", "--", "true");
    expect(r.code).toBe(0);
    const ledger = t.ledger();
    expect(ledger.listRuns()).toHaveLength(1);
    ledger.close();
  });

  it("lists holders and waiters with --queue, and refuses an unknown kind", async () => {
    const t = setup();
    t.jobs.tryAcquire(t.jobs.enqueue({ pool: "test", slots: 1, kind: "test", project: "/p", command: "npm test", cwd: "/p", task_id: "T9" }));
    t.jobs.enqueue({ pool: "test", slots: 1, kind: "test", project: "/q", command: "pytest", cwd: "/q" });
    const q = await orchid(t.repo, t.jobs, {}, "run", "--queue");
    expect(q.out.split("\n")).toEqual([
      expect.stringMatching(/^RUNNING  test\/test  T9  npm test/),
      expect.stringMatching(/^waiting  test\/test  -  pytest/),
    ]);
    const bad = await orchid(t.repo, t.jobs, {}, "run", "lint", "--", "true");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('Unknown job kind "lint"');
  });

  it("quotes arguments when it joins them back into a command", () => {
    expect(joinCommand(["npm", "test"])).toBe("npm test");
    expect(joinCommand(["node", "-e", "console.log('x')"])).toBe(`node -e 'console.log('\\''x'\\'')'`);
    expect(joinCommand(["npm test && echo ok"])).toBe("npm test && echo ok");
  });

  it("runs in the stream's worktree with --stream, and in the task's worktree when started from the main checkout", async () => {
    const t = setup();
    const wt = path.join(tempDir(), "wt-math");
    git(t.repo, "worktree", "add", "-q", "-b", "math", wt);
    writeFileSync(path.join(wt, "only-here.txt"), "x\n");
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", "work in the stream");
    const head = git(wt, "rev-parse", "HEAD");
    await orchid(t.repo, t.jobs, {}, "stream", "open", "math", "--worktree", wt);
    await orchid(t.repo, t.jobs, {}, "task", "add", "M1", "Sum", "--stream", "math", "--status", "verifying");

    const r = await orchid(t.repo, t.jobs, {}, "run", "test", "--stream", "math", "--task", "M1", "--", "test", "-f", "only-here.txt");
    expect(r.code).toBe(0);
    expect(r.err).toContain(`Running in ${wt} (stream math's worktree).`);
    // Without --stream, from the main checkout, it still runs where the task's work is.
    const viaTask = await orchid(t.repo, t.jobs, {}, "run", "test", "--task", "M1", "--", "test", "-f", "only-here.txt");
    expect(viaTask.code).toBe(0);

    const ledger = t.ledger();
    const runs = ledger.listRuns({ task_id: "M1" });
    expect(runs.map((x) => [x.branch, x.commit_sha, x.clean, x.stream_id])).toEqual([
      ["math", head, 1, "math"],
      ["math", head, 1, "math"],
    ]);
    expect(ledger.passingRun("M1", head)).toBeDefined();
    selfChecked(ledger, "M1");
    ledger.close();
    expect((await orchid(t.repo, t.jobs, {}, "task", "done", "M1")).err).not.toMatch(/Warning/);
    expect((await orchid(t.repo, t.jobs, {}, "run", "test", "--stream", "nope", "--", "true")).err).toContain("No stream nope");
  });
});

describe("unwrapped test commands", () => {
  const config = { ...DEFAULT_CONFIG, jobKinds: { ...DEFAULT_CONFIG.jobKinds, commit: { pool: "test", patterns: ["npm run check:fast", "git commit"] } } };
  it("are found in every part of a compound command, not only the first", () => {
    expect(unwrappedKind("npm test", config)).toBe("test");
    expect(unwrappedKind("cd apps/desktop && npm run check:fast", config)).toBe("commit");
    expect(unwrappedKind("cd ../wt && git commit -m 'fix: x'", config)).toBe("commit");
    expect(unwrappedKind("git add -A; CI=1 npm test 2>&1", config)).toBe("test");
    expect(unwrappedKind("(cd web && npx vitest run)", config)).toBe("test");
    expect(unwrappedKind("git log | head", config)).toBeUndefined();
    expect(unwrappedKind('echo "a && npm test"', config)).toBeUndefined();
    expect(unwrappedKind("orchid run test -- npm test", config)).toBeUndefined();
  });
});
