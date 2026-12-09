import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { CONFIG_FILE } from "../../src/config.js";
import { JobQueue, osProcessProbe, type ProcessProbe } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { EXIT_SETUP_FAILED, prepareWorktree, settingKey, setupRecord, worktreeIdentity, type SetupRecord } from "../../src/streams/prepare.js";
import { loadConfig } from "../../src/config.js";
import { addWorktree, git, legacyStream, tempDir, tempRepo, testLedger, testQueue } from "../helpers.js";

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

/**
 * An install the test steps through: its nth run (counted like FAKE_INSTALL's) holds until the
 * worktree has a file named go-n, so the test decides when each one ends.
 */
const STEPPED_INSTALL = `const fs = require("fs");
fs.mkdirSync("node_modules", { recursive: true });
fs.appendFileSync("node_modules/count", "x");
const n = fs.readFileSync("node_modules/count", "utf8").length;
const end = Date.now() + 30000;
while (!fs.existsSync("go-" + n) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
`;

/** Resolves when `check` holds, polling; fails the test after a while instead of hanging. */
async function until(check: () => boolean, what: string) {
  const end = Date.now() + 10_000; // under the test's own timeout, so the failure names the step
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function orchid(cwd: string, jobs: JobQueue, ...argv: string[]) {
  return orchidWith({}, cwd, jobs, ...argv);
}

/** `onErr` sees each stderr line as it is written, while the command still runs. */
async function orchidWith(extra: { processes?: ProcessProbe; onErr?: (line: string) => void; now?: () => Date }, cwd: string, jobs: JobQueue, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    cwd,
    env: { PATH: process.env.PATH },
    out: (t) => out.push(t),
    err: (t) => {
      err.push(t);
      extra.onErr?.(t);
    },
    jobs,
    jobPollMs: 10,
    echoRuns: false,
    processes: extra.processes,
    now: extra.now,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/**
 * A process probe that answers `alive` for every pid, and notes the pids it was asked about. Start
 * tokens are the real ones, so a claim written through it looks right to the real probe.
 */
function fakeProbe(alive: boolean): ProcessProbe & { asked: number[] } {
  const asked: number[] = [];
  return { asked, startToken: (pid) => osProcessProbe.startToken(pid), alive: (pid) => (asked.push(pid), alive), killGroup: () => {}, freeMb: () => 1e6 };
}

/** Another process's claim on the worktree, as `prepareWorktree` writes it. */
function seedRecord(ledger: Ledger, wt: string, record: Partial<SetupRecord>) {
  ledger.setSetting(settingKey(wt), JSON.stringify({ status: "running", identity: worktreeIdentity(wt), commands: ["node setup.cjs"], runs: [], at: new Date().toISOString(), ...record }));
}

/** A stream on a fresh worktree that is not set up yet, with another process's claim on it. */
async function claimed(t: ReturnType<typeof setup>, name: string, record: Partial<SetupRecord>) {
  const wt = addWorktree(t.repo, `wt-${name}`);
  await orchid(t.repo, t.jobs, "stream", "open", name);
  await orchid(t.repo, t.jobs, "stream", "update", name, "--worktree", wt);
  const ledger = t.ledger();
  seedRecord(ledger, wt, record);
  ledger.close();
  return wt;
}

function setup(config: Record<string, unknown> = { worktreeSetup: ["node setup.cjs"] }, build: Record<string, unknown> = {}) {
  const repo = tempRepo();
  // The build kind without its free-memory floor, so the test never waits on this machine's RAM.
  writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ ...config, jobKinds: { build: { pool: "heavy", patterns: [], ...build } } }));
  writeFileSync(path.join(repo, "setup.cjs"), FAKE_INSTALL);
  writeFileSync(path.join(repo, "stepped.cjs"), STEPPED_INSTALL);
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.orchid/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "setup");
  const jobs = testQueue(path.join(tempDir(), "jobs.db"));
  return { repo, jobs, ledger: () => testLedger(path.join(repo, ".orchid", "orchid.db")) };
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
    // A place is one live stream's at a time (#94): the first stream is dropped before the second opens there.
    expect((await orchid(t.repo, t.jobs, "stream", "update", "ui", "--status", "dropped")).code).toBe(0);
    expect((await orchid(t.repo, t.jobs, "stream", "open", "ui-two", "--worktree", wt)).code).toBe(0);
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

  it("never sets up the main checkout, even when a stream's record names it", async () => {
    const t = setup();
    // stream open refuses the main checkout (#94); a record from before that still names it.
    const refused = await orchid(t.repo, t.jobs, "stream", "open", "here", "--worktree", t.repo);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/main checkout/);
    const before = t.ledger();
    legacyStream(before, { id: "here", worktree: t.repo });
    before.close();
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
    // Whichever way the two interleave, one installs. Waiting on another process's claim is tested below, without timing.
    expect(installs(wt)).toBe(1);
  });

  it("AC2: a claim left by a process that died is taken over, and the setup runs once", async () => {
    const t = setup();
    const probe = fakeProbe(false);
    const wt = await claimed(t, "dead", { pid: 999_999, pidToken: "token" });
    const run = await orchidWith({ processes: probe }, t.repo, t.jobs, "run", "test", "--stream", "dead", "--", "test", "-d", "node_modules");
    expect(run.code).toBe(0);
    expect(probe.asked).toContain(999_999);
    expect(run.err).toMatch(/Taking over the setup of .+ from pid 999999 since \d\d:\d\d: its process is gone\./);
    expect(run.err).not.toContain("waiting");
    expect(installs(wt)).toBe(1);
    const ledger = t.ledger();
    expect(setupRecord(ledger, wt)).toMatchObject({ status: "passed" });
    ledger.close();
  });

  it.skipIf(process.platform !== "linux")("AC2: a claim whose pid now belongs to another process (start time differs) is taken over", async () => {
    const t = setup();
    // This test process's own pid, with a start token it never had: the pid was reused.
    const wt = await claimed(t, "reused", { pid: process.pid, pidToken: "not-its-start-time" });
    const run = await orchid(t.repo, t.jobs, "run", "test", "--stream", "reused", "--", "true");
    expect(run.code).toBe(0);
    expect(run.err).toContain("its process is gone");
    expect(installs(wt)).toBe(1);
  });

  it("AC2: while a live process holds the claim, orchid run waits, names it, then refuses with exit 75; stream setup does not break a fresh claim", async () => {
    const t = setup(undefined, { maxWaitMinutes: 0.001 });
    const probe = fakeProbe(true);
    const wt = await claimed(t, "held", { pid: 4242 });
    const run = await orchidWith({ processes: probe }, t.repo, t.jobs, "run", "test", "--stream", "held", "--", "touch", "ran");
    expect(run.code).toBe(75);
    expect(probe.asked).toContain(4242);
    expect(run.err).toMatch(/Another orchid process is setting up .+ \(pid 4242 since \d\d:\d\d\); waiting up to \d+ s\./);
    expect(run.err).toMatch(/orchid run: not running "touch ran"\. Setting up stream held's worktree is still running in another orchid process \(pid 4242 since \d\d:\d\d\)/);
    expect(run.err).toMatch(/its claim counts as abandoned from \d\d:\d\d, and the next orchid run or orchid stream setup held takes it over/);
    expect(existsSync(path.join(wt, "ran"))).toBe(false);
    expect(installs(wt)).toBe(0);

    const forced = await orchidWith({ processes: probe }, t.repo, t.jobs, "stream", "setup", "held");
    expect(forced.code).toBe(75); // try again later, as from orchid run; 1 is kept for a setup that failed
    expect(forced.err).toContain("still running in another orchid process");
    expect(installs(wt)).toBe(0);
  });

  it("AC2: a claim older than the wait budget plus a margin is taken over although its pid looks alive, by orchid run and by stream setup", async () => {
    const t = setup(undefined, { maxWaitMinutes: 1 });
    const probe = fakeProbe(true); // as on Windows or a hidepid /proc: a reused pid looks alive forever
    // Budget: 2 x 1 min of waiting, plus the 10 min margin.
    const old = new Date(Date.now() - 13 * 60_000).toISOString();
    const wt = await claimed(t, "stale", { pid: 4242, at: old });
    const run = await orchidWith({ processes: probe }, t.repo, t.jobs, "run", "test", "--stream", "stale", "--", "test", "-d", "node_modules");
    expect(run.code).toBe(0);
    expect(run.err).toMatch(/Taking over the setup of .+ from pid 4242 since \d\d:\d\d: its last sign of life is older than 12 min\./);
    expect(installs(wt)).toBe(1);

    const ledger = t.ledger();
    seedRecord(ledger, wt, { pid: 4242, at: old });
    ledger.close();
    const forced = await orchidWith({ processes: probe }, t.repo, t.jobs, "stream", "setup", "stale");
    expect(forced.code).toBe(0);
    expect(forced.err).toContain("its last sign of life is older than 12 min");
    expect(forced.err).toMatch(/Set up stream stale's worktree/);
    expect(installs(wt)).toBe(2);

    // Just under the age, a live claim still stands.
    const ledger2 = t.ledger();
    seedRecord(ledger2, wt, { pid: 4242, at: new Date(Date.now() - 11 * 60_000).toISOString() });
    ledger2.close();
    const finish = (line: string) => {
      if (!line.includes("waiting up to")) return;
      const l = t.ledger();
      seedRecord(l, wt, { status: "passed", runs: [1] });
      l.close();
    };
    const fresh = await orchidWith({ processes: probe, onErr: finish }, t.repo, t.jobs, "stream", "setup", "stale");
    expect(fresh.err).toContain("waiting up to 2 min");
    expect(fresh.err).not.toContain("Taking over");
    expect(installs(wt)).toBe(2);
  });

  it("AC2: a live setup renews its claim as each command starts, so a long wait for a slot does not make it look abandoned", async () => {
    const t = setup({ worktreeSetup: ["node stepped.cjs", "node stepped.cjs"] });
    let offset = 0;
    const now = () => new Date(Date.now() + offset);
    const wt = addWorktree(t.repo, "wt-beat");
    await orchid(t.repo, t.jobs, "stream", "open", "beat");
    await orchid(t.repo, t.jobs, "stream", "update", "beat", "--worktree", wt);
    const a = orchidWith({ now }, t.repo, t.jobs, "run", "test", "--stream", "beat", "--", "test", "-d", "node_modules");
    await until(() => installs(wt) === 1, "the first setup command");
    // The first command (or its wait for a slot) takes an hour: past 2 x 20 + 10 minutes from the claim.
    offset = 60 * 60_000;
    writeFileSync(path.join(wt, "go-1"), "");
    await until(() => installs(wt) === 2, "the second setup command");
    const ledger = t.ledger();
    const claim = JSON.parse(ledger.getSetting(settingKey(wt))!) as SetupRecord;
    ledger.close();
    expect(claim.status).toBe("running");
    expect(Date.parse(claim.at) - Date.parse(claim.since!)).toBeGreaterThanOrEqual(60 * 60_000);

    // A live waiter (by the same clock) sees a recent heartbeat, so it waits instead of taking over.
    const b = await orchidWith({ now, processes: fakeProbe(true), onErr: (line) => line.includes("waiting up to") && writeFileSync(path.join(wt, "go-2"), "") }, t.repo, t.jobs, "run", "test", "--stream", "beat", "--", "true");
    expect(b.code).toBe(0);
    expect(b.err).not.toContain("Taking over");
    expect((await a).code).toBe(0);
    expect(installs(wt)).toBe(2);
  });

  it("AC2: a live setup also renews its claim on a timer while one long command runs", async () => {
    const t = setup({ worktreeSetup: ["node stepped.cjs"] });
    let offset = 0;
    const now = () => new Date(Date.now() + offset);
    const wt = addWorktree(t.repo, "wt-long");
    const ledger = t.ledger();
    const run = prepareWorktree({ worktree: wt, project: t.repo, logDir: path.join(t.repo, ".orchid", "runs"), config: loadConfig(t.repo), ledger, queue: t.jobs, env: { PATH: process.env.PATH }, pollMs: 10, echo: false, now, heartbeatMs: 10 });
    await until(() => installs(wt) === 1, "the setup command");
    // One `npm ci` runs for an hour, past 2 x 20 + 10 minutes from the claim.
    offset = 60 * 60_000;
    const claim = () => JSON.parse(ledger.getSetting(settingKey(wt))!) as SetupRecord;
    await until(() => Date.parse(claim().at) - Date.parse(claim().since!) >= 60 * 60_000, "a heartbeat during the command");
    // A live waiter by the same clock sees the fresh heartbeat and does not take over.
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
      if (line.includes("waiting up to")) writeFileSync(path.join(wt, "go-1"), "");
    };
    const other = await prepareWorktree({ worktree: wt, project: t.repo, logDir: path.join(t.repo, ".orchid", "runs"), config: loadConfig(t.repo), ledger, queue: t.jobs, env: { PATH: process.env.PATH }, pollMs: 10, echo: false, now, probe: fakeProbe(true), log });
    expect(lines.join("\n")).not.toContain("Taking over");
    expect(other.state).toBe("recorded");
    expect(await run).toMatchObject({ state: "ran", record: { status: "passed" } });
    expect(installs(wt)).toBe(1);
    ledger.close();
  });

  it("treats a corrupt setup record as absent, says so, and sets the worktree up", async () => {
    const t = setup();
    const wt = addWorktree(t.repo, "wt-corrupt");
    await orchid(t.repo, t.jobs, "stream", "open", "corrupt");
    await orchid(t.repo, t.jobs, "stream", "update", "corrupt", "--worktree", wt);
    let ledger = t.ledger();
    ledger.setSetting(settingKey(wt), "{not json");
    expect(setupRecord(ledger, wt)).toBeUndefined();
    ledger.close();
    const r = await orchid(t.repo, t.jobs, "run", "test", "--stream", "corrupt", "--", "test", "-d", "node_modules");
    expect(r.code).toBe(0);
    expect(r.err).toContain("unreadable setup record");
    expect(installs(wt)).toBe(1);
    ledger = t.ledger();
    expect(setupRecord(ledger, wt)).toMatchObject({ status: "passed" });
    ledger.close();
  });

  it("AC2: a holder whose claim was taken over neither overwrites the new claim nor runs on its result; it waits for the new one", async () => {
    const t = setup({ worktreeSetup: ["node stepped.cjs"] });
    const wt = addWorktree(t.repo, "wt-over");
    await orchid(t.repo, t.jobs, "stream", "open", "over");
    await orchid(t.repo, t.jobs, "stream", "update", "over", "--worktree", wt);
    const said = (text: string) => {
      let seen = false;
      return { onErr: (line: string) => void (seen ||= line.includes(text)), seen: () => seen };
    };
    // A takes the claim and starts installing.
    const aSaid = said("took over the setup");
    const a = orchidWith({ onErr: aSaid.onErr }, t.repo, t.jobs, "run", "test", "--stream", "over", "--", "test", "-d", "node_modules");
    await until(() => installs(wt) === 1, "A's install");
    // B judges A dead and takes the claim over; its install waits for A's build slot.
    const bSaid = said("Taking over");
    const b = orchidWith({ processes: fakeProbe(false), onErr: bSaid.onErr }, t.repo, t.jobs, "run", "test", "--stream", "over", "--", "test", "-d", "node_modules");
    await until(bSaid.seen, "B's takeover");
    // A finishes: its result must not replace B's claim while B's install is still to come.
    writeFileSync(path.join(wt, "go-1"), "");
    await until(aSaid.seen, "A to give way");
    const ledger = t.ledger();
    expect(JSON.parse(ledger.getSetting(settingKey(wt))!)).toMatchObject({ status: "running" });
    expect(ledger.listEvents({ kind: "worktree.setup" })).toHaveLength(0);
    ledger.close();

    writeFileSync(path.join(wt, "go-2"), "");
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.code, rb.code]).toEqual([0, 0]);
    expect(installs(wt)).toBe(2);
    const after = t.ledger();
    expect(setupRecord(after, wt)).toMatchObject({ status: "passed" });
    after.close();
  });

  it("stream setup that waited for another process's setup says whose result it is, passed or failed", async () => {
    const t = setup();
    const probe = fakeProbe(true);
    const wt = await claimed(t, "other", { pid: 4242 });
    // The other process finishes while this one waits: deterministic, no timing margin.
    const finish = (record: Partial<SetupRecord>) => (line: string) => {
      if (!line.includes("waiting up to")) return;
      const ledger = t.ledger();
      seedRecord(ledger, wt, record);
      ledger.close();
    };
    const passed = await orchidWith({ processes: probe, onErr: finish({ status: "passed", runs: [7] }) }, t.repo, t.jobs, "stream", "setup", "other");
    expect(passed.code).toBe(0);
    expect(passed.err).toContain("Another orchid process just set up stream other's worktree, and it passed (run #7); not running it again.");
    expect(installs(wt)).toBe(0);

    const ledger = t.ledger();
    seedRecord(ledger, wt, { pid: 4242 });
    ledger.close();
    const failed = await orchidWith({ processes: probe, onErr: finish({ status: "failed", runs: [], failed: { command: "node setup.cjs", exitCode: 2 } }) }, t.repo, t.jobs, "stream", "setup", "other");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("The setup another orchid process just ran in stream other's worktree failed; this run did not run it.");
    expect(failed.err).toContain('"node setup.cjs" exited 2');
    expect(installs(wt)).toBe(0);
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
    expect((await orchid(t.repo, t.jobs, "stream", "update", "again", "--status", "dropped")).code).toBe(0);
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
