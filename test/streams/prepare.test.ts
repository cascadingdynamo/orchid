import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { CONFIG_FILE } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { EXIT_SETUP_FAILED, setupRecord } from "../../src/streams/prepare.js";
import { addWorktree, git, tempDir, tempRepo } from "../helpers.js";

/**
 * A stand-in for `npm ci`: counts its runs in node_modules/count, takes a moment (so two runs can
 * overlap), and fails while the worktree holds a file named "broken", with the exit code written in
 * it (2 if empty). Real git worktrees, a real shell, no network.
 */
const FAKE_INSTALL = `const fs = require("fs");
fs.mkdirSync("node_modules", { recursive: true });
fs.appendFileSync("node_modules/count", "x");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
if (fs.existsSync("broken")) { console.error("npm ERR! cannot install"); process.exit(Number(fs.readFileSync("broken", "utf8")) || 2); }
`;

async function orchid(cwd: string, jobs: JobQueue, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH }, out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function setup(config: Record<string, unknown> = { worktreeSetup: ["node setup.cjs"] }, build: Record<string, unknown> = {}) {
  const repo = tempRepo();
  // The build kind without its free-memory floor, so the test never waits on this machine's RAM.
  writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ ...config, jobKinds: { build: { pool: "heavy", patterns: [], ...build } } }));
  writeFileSync(path.join(repo, "setup.cjs"), FAKE_INSTALL);
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.orchid/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "setup");
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  return { repo, jobs, ledger: () => new Ledger(path.join(repo, ".orchid", "orchid.db")) };
}

const installs = (wt: string) => (existsSync(path.join(wt, "node_modules", "count")) ? readFileSync(path.join(wt, "node_modules", "count"), "utf8").length : 0);

describe("preparing a fresh stream worktree (bug #1)", () => {
  it("AC1: stream open runs the setup once in the new worktree, through the job queue, and records it in the ledger", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-parser");
    expect(installs(wt)).toBe(0);

    const opened = await orchid(t.repo, t.jobs, "stream", "open", "parser", "--worktree", wt);
    expect(opened.code).toBe(0);
    expect(opened.err).toMatch(/Set up stream parser's worktree: node setup\.cjs \(run #\d+\)/);
    expect(installs(wt)).toBe(1);
    expect(installs(t.repo)).toBe(0); // the main checkout is left alone

    const ledger = t.ledger();
    const runs = ledger.listRuns().filter((r) => r.command === "node setup.cjs");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "build", cwd: wt, stream_id: "parser", exit_code: 0, task_id: null });
    expect(setupRecord(ledger, wt)).toMatchObject({ status: "passed", commands: ["node setup.cjs"], runs: [runs[0]!.id], stream: "parser" });
    ledger.close();
    // It took a slot in the machine-wide queue (the queue keeps a duration per finished job) and gave it back.
    expect(t.jobs.medians().build).toBeTypeOf("number");
    expect(t.jobs.list()).toEqual([]);
  });

  it("AC2: a later stream open or orchid run in the same worktree does not run it again", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-ui");
    await orchid(t.repo, t.jobs, "stream", "open", "ui", "--worktree", wt);
    expect(installs(wt)).toBe(1);

    const run = await orchid(t.repo, t.jobs, "run", "test", "--stream", "ui", "--", "test", "-d", "node_modules");
    expect(run.code).toBe(0);
    expect(run.err).not.toMatch(/Set up stream/);
    await orchid(wt, t.jobs, "run", "test", "--", "true"); // started inside the worktree
    await orchid(t.repo, t.jobs, "stream", "open", "ui-two", "--worktree", wt);
    expect(installs(wt)).toBe(1);
  });

  it("AC2: orchid run sets up a stream worktree that never was, once, before running the command", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-late");
    await orchid(t.repo, t.jobs, "stream", "open", "late");
    await orchid(t.repo, t.jobs, "stream", "update", "late", "--worktree", wt);
    expect(installs(wt)).toBe(0);

    const first = await orchid(t.repo, t.jobs, "run", "test", "--stream", "late", "--", "test", "-d", "node_modules");
    expect(first.code).toBe(0);
    expect(first.err).toMatch(/Set up stream late's worktree/);
    await orchid(t.repo, t.jobs, "run", "test", "--stream", "late", "--", "true");
    expect(installs(wt)).toBe(1);
  });

  it("AC3: when setup failed, the stream stays open and orchid run there says so and how to rerun it, without running the command", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-broken");
    writeFileSync(path.join(wt, "broken"), "");

    const opened = await orchid(t.repo, t.jobs, "stream", "open", "broken", "--worktree", wt);
    expect(opened.code).toBe(0);
    expect(opened.out).toContain("broken: open");
    expect(opened.err).toMatch(/Setting up stream broken's worktree failed: "node setup\.cjs" exited 2 \(run #\d+, log .+\)/);

    const run = await orchid(t.repo, t.jobs, "run", "test", "--stream", "broken", "--task", "B1", "--", "touch", "ran");
    expect(run.code).toBe(EXIT_SETUP_FAILED);
    expect(run.err).toContain('orchid run: not running "touch ran".');
    expect(run.err).toContain("Fix the cause, then run the setup again with: orchid stream setup broken");
    expect(existsSync(path.join(wt, "ran"))).toBe(false);
    expect(installs(wt)).toBe(1); // a failed setup is not retried behind the owner's back

    const ledger = t.ledger();
    expect(ledger.listRuns({ task_id: "B1" })).toEqual([]);
    expect(setupRecord(ledger, wt)).toMatchObject({ status: "failed", failed: { command: "node setup.cjs", exitCode: 2 } });
    ledger.close();

    // The rerun the message names, once the cause is fixed, clears the way.
    rmSync(path.join(wt, "broken"));
    const rerun = await orchid(t.repo, t.jobs, "stream", "setup", "broken");
    expect(rerun.code).toBe(0);
    expect(rerun.err).toMatch(/Set up stream broken's worktree/);
    expect((await orchid(t.repo, t.jobs, "run", "test", "--stream", "broken", "--", "touch", "ran")).code).toBe(0);
    expect(existsSync(path.join(wt, "ran"))).toBe(true);
  });

  it("AC3: the setup command itself still runs in a worktree whose setup failed, and stream setup exits non-zero while it fails", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-manual");
    writeFileSync(path.join(wt, "broken"), "");
    await orchid(t.repo, t.jobs, "stream", "open", "manual", "--worktree", wt);
    const manual = await orchid(t.repo, t.jobs, "run", "build", "--stream", "manual", "--", "node setup.cjs");
    expect(manual.code).toBe(2);
    expect(manual.err).not.toContain("not running");
    expect((await orchid(t.repo, t.jobs, "stream", "setup", "manual")).code).toBe(1);
  });

  it("does nothing without worktreeSetup, in the main checkout, or for a stream with no worktree", async () => {
    const none = setup({});
    const wt = addWorktree(none.repo, "wt-none");
    const opened = await orchid(none.repo, none.jobs, "stream", "open", "plain", "--worktree", wt);
    expect(opened.err).toBe("");
    expect(installs(wt)).toBe(0);
    expect((await orchid(none.repo, none.jobs, "stream", "setup", "plain")).out).toContain("No worktreeSetup commands");

    const t = setup();
    expect((await orchid(t.repo, t.jobs, "run", "test", "--", "true")).code).toBe(0);
    expect(installs(t.repo)).toBe(0);
    await orchid(t.repo, t.jobs, "stream", "open", "nowt");
    expect(installs(t.repo)).toBe(0);
  });

  it("never sets up the main checkout, even when a stream is opened on it", async () => {
    const t = setup();
    const opened = await orchid(t.repo, t.jobs, "stream", "open", "here", "--worktree", t.repo);
    expect(opened.code).toBe(0);
    expect(opened.err).not.toMatch(/Set up stream/);
    expect(installs(t.repo)).toBe(0);
    expect((await orchid(t.repo, t.jobs, "run", "test", "--stream", "here", "--", "true")).code).toBe(0);
    expect(installs(t.repo)).toBe(0);
    const ledger = t.ledger();
    expect(setupRecord(ledger, t.repo)).toBeUndefined();
    ledger.close();
  });

  it("AC2: two runs started at once in a fresh worktree set it up once, and both run after it", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-race");
    await orchid(t.repo, t.jobs, "stream", "open", "race");
    await orchid(t.repo, t.jobs, "stream", "update", "race", "--worktree", wt);
    const [a, b] = await Promise.all([
      orchid(t.repo, t.jobs, "run", "test", "--stream", "race", "--", "test", "-d", "node_modules"),
      orchid(t.repo, t.jobs, "run", "test", "--stream", "race", "--", "test", "-d", "node_modules"),
    ]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(installs(wt)).toBe(1);
    expect(`${a.err}\n${b.err}`).toContain("Another orchid process is setting up");
  });

  it("AC2: a worktree removed and added again at the same path is set up again, whatever the old record said", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-again");
    await orchid(t.repo, t.jobs, "stream", "open", "again", "--worktree", wt);
    expect(installs(wt)).toBe(1);
    git(t.repo, "worktree", "remove", "--force", wt);
    git(t.repo, "worktree", "add", "-q", wt, "feat/wt-again");
    // An old pass does not stand for the new worktree: it has no node_modules.
    const run = await orchid(t.repo, t.jobs, "run", "test", "--stream", "again", "--", "test", "-d", "node_modules");
    expect(run.code).toBe(0);
    expect(run.err).toMatch(/Set up stream again's worktree/);

    // Nor does an old failure.
    writeFileSync(path.join(wt, "broken"), "");
    expect((await orchid(t.repo, t.jobs, "stream", "setup", "again")).code).toBe(1);
    git(t.repo, "worktree", "remove", "--force", wt);
    git(t.repo, "worktree", "add", "-q", wt, "feat/wt-again");
    const reopened = await orchid(t.repo, t.jobs, "stream", "open", "again-two", "--worktree", wt);
    expect(reopened.err).toMatch(/Set up stream again-two's worktree/);
    expect((await orchid(t.repo, t.jobs, "run", "test", "--stream", "again-two", "--", "true")).code).toBe(0);
  });

  it("AC3: when no build slot frees up for the setup, orchid run says setup is still waiting instead of running unprepared", async () => {
    const t = setup(undefined, { maxWaitMinutes: 0.001 });
    const wt = addWorktree(t.repo, "wt-busy");
    const holder = t.jobs.enqueue({ pool: "heavy", slots: 1, kind: "build", project: "/other", command: "make", cwd: "/other" });
    expect(t.jobs.tryAcquire(holder)).toBe(true);

    const opened = await orchid(t.repo, t.jobs, "stream", "open", "busy", "--worktree", wt);
    expect(opened.code).toBe(0);
    expect(opened.err).toContain("found no build slot in time");
    const run = await orchid(t.repo, t.jobs, "run", "test", "--stream", "busy", "--", "touch", "ran");
    expect(run.code).toBe(75);
    expect(run.err).toContain('orchid run: not running "touch ran". Setting up stream busy\'s worktree found no build slot in time');
    expect(run.err).toContain("orchid stream setup busy");
    expect(existsSync(path.join(wt, "ran"))).toBe(false);

    // Once the slot is free, the next run sets it up and runs.
    t.jobs.release(holder);
    expect((await orchid(t.repo, t.jobs, "run", "test", "--stream", "busy", "--", "touch", "ran")).code).toBe(0);
    expect(installs(wt)).toBe(1);
  });

  it("AC3: a setup command that itself exits 75 is a failed setup, not a slot timeout", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-75");
    writeFileSync(path.join(wt, "broken"), "75");
    const opened = await orchid(t.repo, t.jobs, "stream", "open", "s75", "--worktree", wt);
    expect(opened.err).toContain('"node setup.cjs" exited 75');
    expect((await orchid(t.repo, t.jobs, "run", "test", "--stream", "s75", "--", "true")).code).toBe(EXIT_SETUP_FAILED);
    const ledger = t.ledger();
    expect(setupRecord(ledger, wt)).toMatchObject({ status: "failed", failed: { exitCode: 75 } });
    ledger.close();
  });

  it("AC3: the gate checks the folder the command runs in, not another worktree of the task's stream", async () => {
    const t = setup();
    const good = addWorktree(t.repo, "wt-good");
    const bad = addWorktree(t.repo, "wt-bad");
    writeFileSync(path.join(bad, "broken"), "");
    await orchid(t.repo, t.jobs, "stream", "open", "good", "--worktree", good);
    await orchid(t.repo, t.jobs, "stream", "open", "bad", "--worktree", bad);
    await orchid(t.repo, t.jobs, "task", "add", "T1", "In bad", "--stream", "bad");
    // Started inside good's worktree, with a task of stream bad: it runs (and is checked) here.
    const run = await orchid(good, t.jobs, "run", "test", "--task", "T1", "--", "test", "-d", "node_modules");
    expect(run.code).toBe(0);
    expect(run.err).not.toContain("not running");
  });
});
