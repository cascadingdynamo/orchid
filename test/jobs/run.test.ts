import { readFileSync, writeFileSync } from "node:fs";
import { makePlace } from "../../src/git/daemon-git.js";
import { copyOwnerSessionFiles } from "../../src/git/admin.js";
import { readGitState } from "../../src/git/git-state.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { joinCommand, runJob } from "../../src/jobs/run.js";
import { hasShellControl, shellParts, unwrappedKind } from "../../src/jobs/kinds.js";
import { DEFAULT_CONFIG } from "../../src/config.js";

import { git, selfChecked, tempDir, tempRepo, testLedger, testQueue, testEnv } from "../helpers.js";

async function orchid(cwd: string, jobs: JobQueue, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  // Keep PATH: node may live outside /usr/bin (nvm), and the run's shell needs to find it.
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function setup() {
  const repo = tempRepo();
  const jobs = testQueue(path.join(tempDir(), "jobs.db"));
  return { repo, jobs, ledger: () => testLedger(path.join(repo, ".orchid", "orchid.db")) };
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
    const r = await orchid(t.repo, t.jobs, { ORCHID_JOB_HELD: "1" }, "run", "test", "--", "true");
    expect(r.code).toBe(0);
    const ledger = t.ledger();
    expect(ledger.listRuns()).toHaveLength(1);
    ledger.close();
  });

  it("skips the queue on CI only: CI is true or 1, or GitHub Actions runs it; a leftover CI=false or CI=0 waits (#402)", async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ jobKinds: { slow: { pool: "heavy", patterns: [], maxWaitMinutes: 0.001 } } }));
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-q", "-m", "config");
    const holder = t.jobs.enqueue({ pool: "heavy", slots: 1, kind: "build", project: "/other", command: "make", cwd: "/other" });
    expect(t.jobs.tryAcquire(holder)).toBe(true);
    const exitWith = async (env: NodeJS.ProcessEnv) => (await orchid(t.repo, t.jobs, env, "run", "slow", "--", "true")).code;
    for (const env of [{ CI: "false" }, { CI: "0" }, { CI: "" }, { CI: "no" }]) expect(await exitWith(env), JSON.stringify(env)).toBe(75);
    for (const env of [{ CI: "true" }, { CI: "TRUE" }, { CI: "1" }, { GITHUB_ACTIONS: "true" }, { CI: "false", GITHUB_ACTIONS: "true" }]) expect(await exitWith(env), JSON.stringify(env)).toBe(0);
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
    expect(unwrappedKind("cd app && npm run check:fast", config)).toBe("commit");
    expect(unwrappedKind("cd ../wt && git commit -m 'fix: x'", config)).toBe("commit");
    expect(unwrappedKind("git add -A; CI=1 npm test 2>&1", config)).toBe("test");
    expect(unwrappedKind("(cd web && npx vitest run)", config)).toBe("test");
    expect(unwrappedKind("git log | head", config)).toBeUndefined();
    expect(unwrappedKind('echo "a && npm test"', config)).toBeUndefined();
    expect(unwrappedKind("orchid run test -- npm test", config)).toBeUndefined();
  });

  it("split at unquoted operators only, by one shared reading of the shell line (#250)", () => {
    expect(shellParts("a && b || c; d | e & f\ng")).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(shellParts("npm test -- --grep 'a|b' \"c && d\" e\\;f")).toHaveLength(1);
    for (const t of [" || true", " && true", "; true", " | cat", " &", "\ntrue", " (x)", " `x`", ' "$(x)"', " &> out.log", " |& cat"]) expect(hasShellControl(t), t).toBe(true);
    for (const t of [" -- --grep 'a|b'", ' -- "x && y"', " -- 'a (b)'", " -- a\\;b", " 2>&1", " >&2", " >| out.log"]) expect(hasShellControl(t), t).toBe(false);
  });

  it("an ANSI-C quote or a quote inside a comment hides no operator (#250)", () => {
    // bash reads `$'\''` as one quoted quote, so `|| true` is unquoted; any `$'` counts as control.
    for (const t of [" $'\\'' || true #'", " $'a'", " #'\ntrue #'", " # a\ntrue"]) expect(hasShellControl(t), t).toBe(true);
    // An unquoted comment counts as control: whether the shell reads a `#` as one turns on escapes,
    // blanks and expansions (`x\\ #; evil`, `${x:-a #}; evil` run `evil`), so it is never trusted.
    for (const t of [" # comment", " # a && b", " -- 'a #b' # c | d", " x\\ #; evil", " x\r#; evil", " ${x:-a #}; evil", " ${x}"]) expect(hasShellControl(t), t).toBe(true);
    for (const t of [" -- 'a #b'", " -- a#b", " -- \\#x"]) expect(hasShellControl(t), t).toBe(false);
    expect(shellParts("npm test # a; b")).toEqual(["npm test"]);
    expect(shellParts("npm test -- $'a;b' && make")).toEqual(["npm test -- $'a b'", "make"]);
    expect(shellParts("echo a#b; c")).toEqual(["echo a#b", "c"]);
  });

  it("finds a command the shell runs even where the line reads as a comment (#250)", () => {
    // The shell does not read these `#` as a comment, so `npm test` runs.
    for (const c of ["echo x\\ #; npm test", "echo x\r#; npm test", "echo ${x:-a #}; npm test", "echo '' #'; npm test"]) expect(unwrappedKind(c, config), JSON.stringify(c)).toBe("test");
    // And a real comment ends at its line's end, whatever quotes it holds.
    expect(unwrappedKind("ls #'\nnpm test #'", config)).toBe("test");
    expect(unwrappedKind("git log # a note", config)).toBeUndefined();
  });
});

describe("orchid run and memory (#150)", () => {
  /** Free memory the test sets; everything else as the real machine. */
  function memoryQueue() {
    const probe = { free: 8000, startToken: () => undefined, alive: () => true, killGroup: () => {}, freeMb() { return this.free; } };
    return { probe, jobs: testQueue(path.join(tempDir(), "jobs.db"), { probe }) };
  }

  it("records the run's peak memory as the drop in free memory while it ran", async () => {
    const repo = tempRepo();
    const { probe, jobs } = memoryQueue();
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    // Admission reads once before the job starts, then the run reads its start and every sample.
    const readings = [8000, 8000, 7000, 6200, 6500];
    probe.freeMb = function () {
      return readings.length > 1 ? readings.shift()! : readings[0]!;
    };
    const r = await runJob({
      kind: "test", command: `node -e "setTimeout(() => {}, 300)"`, cwd: repo, project: repo, logDir: path.join(tempDir(), "runs"),
      config: DEFAULT_CONFIG, ledger, queue: jobs, env: testEnv(), echo: false, log: () => {}, sampleMs: 20,
      git: () => ({ ok: true, out: { branch: "main", commit: "abc", clean: true } }),
    });
    expect(r.exitCode).toBe(0);
    expect(jobs.peakMb("test")).toBe(1800);
    ledger.close();
  });

  it("says once why a job waits for memory, in the run's log, the queue and orchid status", async () => {
    const repo = tempRepo();
    const { probe, jobs } = memoryQueue();
    const seed = jobs.enqueue({ pool: "x", slots: 1, kind: "test", project: "/other", command: "t", cwd: "/other" });
    jobs.tryAcquire(seed);
    jobs.release(seed, { durationMs: 1000, peakMb: 800 });
    // Another project's job is running, and only 1.5 GB is free: this one needs 0.8 + 1 GB.
    const other = jobs.enqueue({ pool: "test", slots: 2, kind: "test", project: "/other", command: "npm test", cwd: "/other" });
    expect(jobs.tryAcquire(other)).toBe(true);
    probe.free = 1536;
    const lines: string[] = [];
    const run = runJob({
      kind: "test", command: "true", cwd: repo, project: repo, logDir: path.join(tempDir(), "runs"), task_id: "T7",
      config: DEFAULT_CONFIG, ledger: testLedger(path.join(repo, ".orchid", "orchid.db")), queue: jobs, env: testEnv(),
      echo: false, log: (l) => lines.push(l), pollMs: 10, git: () => ({ ok: true, out: { branch: "main", commit: "abc", clean: true } }),
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(lines.filter((l) => l.includes("waiting for 1.8 GB free"))).toHaveLength(1);
    const queued = await orchid(repo, jobs, {}, "run", "--queue");
    expect(queued.out).toMatch(/waiting  test\/test  T7  true .*\[waiting for 1\.8 GB free\]/);
    const status = await orchid(repo, jobs, {}, "status", "--no-reconcile");
    expect(status.out.match(/Queue: test waiting for 1\.8 GB free \(T7\)\./g)).toHaveLength(1);
    probe.free = 4000;
    expect((await run).exitCode).toBe(0);
    expect(lines.filter((l) => l.includes("waiting for"))).toHaveLength(1);
  });

  it("names memory, not a slot, when it gives up waiting for memory", async () => {
    const repo = tempRepo();
    const { probe, jobs } = memoryQueue();
    const seed = jobs.enqueue({ pool: "x", slots: 1, kind: "test", project: "/other", command: "t", cwd: "/other" });
    jobs.tryAcquire(seed);
    jobs.release(seed, { durationMs: 1000, peakMb: 800 });
    const other = jobs.enqueue({ pool: "test", slots: 2, kind: "test", project: "/other", command: "npm test", cwd: "/other" });
    expect(jobs.tryAcquire(other)).toBe(true);
    probe.free = 1536;
    const lines: string[] = [];
    const config = { ...DEFAULT_CONFIG, jobKinds: { ...DEFAULT_CONFIG.jobKinds, test: { ...DEFAULT_CONFIG.jobKinds.test!, maxWaitMinutes: 0.001 } } };
    const r = await runJob({
      kind: "test", command: "true", cwd: repo, project: repo, logDir: path.join(tempDir(), "runs"),
      config, ledger: testLedger(path.join(repo, ".orchid", "orchid.db")), queue: jobs, env: testEnv(),
      echo: false, log: (l) => lines.push(l), pollMs: 10, git: () => ({ ok: true, out: { branch: "main", commit: "abc", clean: true } }),
    });
    expect(r.exitCode).toBe(75);
    expect(lines.at(-1)).toMatch(/no memory for a test run after 0\.001 minutes: needed 1\.8 GB free; giving up \(exit 75\)/);
  });
});

describe("a run whose tree Orchid couldn't read (#537)", () => {
  it("records why, says so, and is never shown as a dirty tree; the sandbox's empty placeholder counts clean", async () => {
    const t = setup();
    const place = makePlace(t.repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const alternates = path.join(place, ".git", "objects", "info", "alternates");
    const ledger = t.ledger();
    ledger.addTask({ id: "T1", title: "x" });
    const lines: string[] = [];
    const run = (command: string) =>
      runJob({ kind: "test", command, cwd: place, project: t.repo, logDir: path.join(tempDir(), "runs"), task_id: "T1", config: DEFAULT_CONFIG, ledger, queue: t.jobs, env: testEnv(), echo: false, log: (l) => lines.push(l) });

    // Borrows objects: refused, so the tree can't be read.
    writeFileSync(alternates, "/elsewhere/.git/objects\n");
    expect((await run("true")).exitCode).toBe(0);
    expect(lines.at(-1)).toMatch(/Orchid couldn't read the tree: .*borrows objects from elsewhere/);
    expect(lines.at(-1)).not.toMatch(/uncommitted/);
    // The sandbox's empty placeholder: read, and clean.
    writeFileSync(alternates, "");
    expect((await run("true")).exitCode).toBe(0);
    // Really dirty.
    writeFileSync(path.join(place, "new.txt"), "x\n");
    expect((await run("true")).exitCode).toBe(0);

    const [unread, clean, dirty] = ledger.listRuns({ task_id: "T1" });
    expect(unread).toMatchObject({ clean: null, commit_sha: null });
    expect(unread!.tree_problem).toMatch(/borrows objects from elsewhere/);
    expect(clean).toMatchObject({ clean: 1, tree_problem: null, commit_sha: git(t.repo, "rev-parse", "HEAD").trim() });
    expect(dirty).toMatchObject({ clean: 0, tree_problem: null });
    ledger.close();

    const shown = (await orchid(t.repo, t.jobs, {}, "task", "show", "T1")).out;
    const row = (id: number) => shown.split("\n").find((l) => l.includes(`#${id} test`))!;
    expect(row(unread!.id)).toMatch(/\(couldn't read the tree: .*borrows objects from elsewhere/);
    expect(row(unread!.id)).not.toContain("dirty tree");
    expect(row(clean!.id)).not.toMatch(/dirty tree|couldn't read/);
    expect(row(dirty!.id)).toContain("(dirty tree)");
  });

  it("a `git commit` run whose tree can't be read after the commit records why, never clean = NULL alone (#537 review)", async () => {
    const t = setup();
    const ledger = t.ledger();
    ledger.addTask({ id: "T1", title: "x" });
    // Read before the command, then after it: the second read fails.
    let reads = 0;
    const read = () => (reads++ === 0 ? { ok: true as const, out: { branch: "main", commit: "abc", clean: true } } : { ok: false as const, why: "git status failed: index file corrupt", fix: "" });
    const r = await runJob({
      kind: "test", command: "git commit -qm x --allow-empty", cwd: t.repo, project: t.repo, logDir: path.join(tempDir(), "runs"), task_id: "T1",
      config: DEFAULT_CONFIG, ledger, queue: t.jobs, env: testEnv({ GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@x" }), echo: false, log: () => {},
      git: read,
    });
    expect(r.exitCode).toBe(0);
    const [row] = ledger.listRuns({ task_id: "T1" });
    expect(row!.clean).toBeNull();
    expect(row!.tree_problem).toMatch(/after the commit: git status failed: index file corrupt/);
    ledger.close();
  });
});

describe("the owner's session files Orchid copies into a place (#537)", () => {
  it("never make its tree dirty to Orchid; what the agent excludes in its clone still does", () => {
    const t = setup();
    const place = makePlace(t.repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    copyOwnerSessionFiles(t.repo, place);
    expect(readGitState(place)).toMatchObject({ ok: true, out: { clean: true } });
    // The clone's own info/exclude is the agent's to write: Orchid's reads never take it.
    writeFileSync(path.join(place, ".git", "info", "exclude"), "hidden.txt\n/.claude/settings.local.json\n/CLAUDE.local.md\n");
    writeFileSync(path.join(place, "hidden.txt"), "work\n");
    expect(readGitState(place)).toMatchObject({ ok: true, out: { clean: false } });
  });
});
