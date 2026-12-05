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
 * A stand-in for `npm ci`: counts its runs in node_modules/count, and fails while the worktree
 * holds a file named "broken". Real git worktrees, a real shell, no network.
 */
const FAKE_INSTALL = `const fs = require("fs");
fs.mkdirSync("node_modules", { recursive: true });
fs.appendFileSync("node_modules/count", "x");
if (fs.existsSync("broken")) { console.error("npm ERR! cannot install"); process.exit(2); }
`;

async function orchid(cwd: string, jobs: JobQueue, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH }, out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function setup(config: Record<string, unknown> = { worktreeSetup: ["node setup.cjs"] }) {
  const repo = tempRepo();
  // The build kind without its free-memory floor, so the test never waits on this machine's RAM.
  writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ ...config, jobKinds: { build: { pool: "heavy", patterns: [] } } }));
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
});
