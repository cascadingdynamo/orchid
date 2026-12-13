import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { initRepository } from "../../src/cli/setup.js";
import { addStreamWorktree } from "../../src/git/admin.js";
import { execGit, runGit } from "../../src/git/daemon-git.js";
import { firstRun, firstRunProblem, hasIdentity } from "../../src/git/first-run.js";
import { commitAt } from "../../src/git/gate-read.js";
import { readKept } from "../../src/git/base-branch.js";
import { readGitState } from "../../src/git/git-state.js";
import { isUnborn, UnbornHead } from "../../src/git/process.js";
import { FIRST_COMMIT, FIRST_COMMIT_STEPS, IDENTITY_FIX } from "../../src/git/unborn.js";
import { EXIT_CONFIG } from "../../src/setup/setup-problem.js";
import { SAID_AT_THE_END } from "../../src/setup/wizard.js";
import { PromptClosed, terminalAsk } from "../../src/cli/setup.js";
import { PassThrough } from "node:stream";
import { realShell, shellGit } from "../../src/update/update.js";
import { OWNER } from "../../src/authority/index.js";
import { applyIntent, askIntent, foundInRepo, getIntent, intentTag } from "../../src/direction/intent.js";
import { getPurpose } from "../../src/direction/purpose.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { PidSessionProbe } from "../../src/ledger/reconcile.js";
import { orchidSourceArgs, stubHome, tempDir, testEnv } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * A first run (#489): `git init`, `orchid init`, then `orchid supervise` in a repository with no
 * commits yet, on a machine with no git name and email. Class: startup reads that assume HEAD
 * exists, and commits that assume git has an identity, ending in git's raw error with Orchid's
 * whole `-c` command line. Guards: supervise and init say one plain sentence naming what to run;
 * the shared runner turns every failed read of HEAD on an unborn branch into UnbornHead (the sweep
 * below); git's identity error comes back as kind "no-identity" with what to set.
 *
 * Each test runs git with a home and global config of its own: the global config has no name or
 * email and `user.useConfigOnly`, so git never makes one up from the machine's user and host name
 * (which would differ from host to host); autocrlf is pinned off.
 */

const NO_IDENTITY_CONFIG = "[user]\n\tuseConfigOnly = true\n[core]\n\tautocrlf = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

/** A home and a global git config with no identity, for this test. */
function noIdentityHome(): string {
  const dir = tempDir();
  const home = path.join(dir, "home");
  mkdirSync(home);
  const global = path.join(dir, "gitconfig");
  writeFileSync(global, NO_IDENTITY_CONFIG);
  stubHome(home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", global);
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) vi.stubEnv(k, undefined);
  return home;
}

const raw = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A fresh `git init` with a file in it and nothing committed: what the owner had. */
function freshRepo(name = "orchid-full"): string {
  const repo = path.join(tempDir(), name);
  mkdirSync(repo);
  raw(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "hello\n");
  return repo;
}

/** The owner doing what the message says, one command at a time, as any shell runs them. */
const firstCommit = (repo: string) => {
  for (const step of FIRST_COMMIT_STEPS) {
    const [cmd, ...args] = step.match(/"[^"]*"|\S+/g)!.map((w) => w.replace(/^"|"$/g, ""));
    execFileSync(cmd!, args, { cwd: repo, stdio: "ignore" });
  }
};

const setIdentity = (repo: string) => {
  raw(repo, "config", "user.name", "Test");
  raw(repo, "config", "user.email", "test@example.com");
};

async function orchid(repo: string, home: string, ...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd: repo, env: testEnv({ HOME: home, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL }), home, out: (s) => out.push(s), err: (s) => err.push(s), echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Nothing of git's raw failure reaches the owner: no "Command failed", no `-c` flags, no "fatal:". */
function plainOnly(text: string): void {
  expect(text).not.toMatch(/Command failed|core\.hooksPath|-c [a-z]+\.|fatal:|Needed a single revision|Author identity unknown/);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a first run in a repository with no commits (#489)", () => {
  it("init says the repository has no commits and what to run; supervise stops with the same sentence", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    const init = await orchid(repo, home, "init");
    expect(init.code).toBe(0);
    const sentence = `orchid-full has no commits yet, and Orchid needs one to start. Run: ${FIRST_COMMIT}`;
    expect(init.out).toContain(sentence);
    // init leaves the commit to the owner: everything it wrote is still untracked.
    expect(raw(repo, "status", "--porcelain")).toMatch(/^\?\? /m);
    expect(firstRun(repo)).toEqual({ unborn: true, branch: "refs/heads/main", noIdentity: false });

    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain(sentence);
    // Said once.
    expect(sup.err.split(sentence).length).toBe(2);
    plainOnly(sup.err);
  });

  it("with no git name and email either, says to set them first, then to commit", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    expect(hasIdentity(repo)).toBe(false);
    const init = await orchid(repo, home, "init");
    expect(init.out).toContain("orchid-full has no commits yet, and Orchid needs one to start. git also has no name and email to commit with, so set them first.");
    expect(init.out).toContain(IDENTITY_FIX);
    expect(init.out).toContain(`Then run: ${FIRST_COMMIT}`);
    // "set up" only when nothing is left (#556).
    expect(init.out).not.toContain("Orchid is set up.");
    expect(init.out).toContain("Orchid's settings and hooks are in place, but it can't start yet.");
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain(IDENTITY_FIX);
    plainOnly(sup.err);

    // Doing what it said is enough: identity set, the first commit made, nothing more to say.
    setIdentity(repo);
    firstCommit(repo);
    expect(firstRunProblem(repo)).toBeUndefined();
  });

  it("the first commit it names works in an empty folder too", () => {
    noIdentityHome();
    const repo = path.join(tempDir(), "empty");
    mkdirSync(repo);
    raw(repo, "init", "-q", "-b", "main");
    setIdentity(repo);
    expect(firstRunProblem(repo)).toContain(FIRST_COMMIT);
    firstCommit(repo);
    expect(firstRunProblem(repo)).toBeUndefined();
  });

  it("fixing it and running the same commands again keeps every answer: nothing is asked again or lost", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    expect((await orchid(repo, home, "init")).code).toBe(0);
    // The owner answers the purpose question before the first run.
    const open = () => new Project(projectPaths(repo, testEnv({ HOME: home })), new PidSessionProbe(), { actor: "adopt" });
    let p = open();
    let purpose: ReturnType<typeof p.ledger.listQuestions>[number];
    let before: { questions: ReturnType<typeof p.ledger.listQuestions>; tasks: ReturnType<typeof p.ledger.listTasks> };
    try {
      // init asked the three intent questions itself (#495): asking again adds none.
      expect(p.ledger.listQuestions("open").filter((q) => q.agent_id?.startsWith("intent:"))).toHaveLength(3);
      expect(askIntent(p.ledger, "orchid-full", foundInRepo(repo)).asked).toEqual([]);
      purpose = p.ledger.listQuestions().find((q) => q.agent_id === intentTag("purpose"))!;
      p.ledger.answerQuestion(purpose.id, "Make widgets scriptable.", OWNER);
      before = { questions: p.ledger.listQuestions(), tasks: p.ledger.listTasks() };
    } finally {
      p.close();
    }

    // Stopped twice: no identity and no commits, then (identity set) no commits. --no-discord: no word of Discord.
    for (const fix of [() => {}, () => setIdentity(repo)]) {
      const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
      expect(sup.code).toBe(EXIT_CONFIG);
      expect(sup.err).toContain(`un: ${FIRST_COMMIT}`);
      expect(sup.err).not.toMatch(/discord/i);
      plainOnly(sup.err);
      fix();
    }

    // The owner does what it said, and runs init and the first-run check again.
    firstCommit(repo);
    expect((await orchid(repo, home, "init")).out).not.toContain("no commits yet");
    expect(firstRunProblem(repo)).toBeUndefined();
    p = open();
    try {
      // Every row is as it was: the answer kept, nothing asked again.
      expect(p.ledger.listQuestions()).toEqual(before.questions);
      expect(p.ledger.listTasks()).toEqual(before.tasks);
      expect(askIntent(p.ledger, "orchid-full", foundInRepo(repo)).asked).toEqual([]);
      // And the answer is applied as the running daemon's approvals pass applies it.
      expect(applyIntent(p.ledger, path.join(repo, "ROADMAP.md"), OWNER, "approvals").map((a) => a.kind)).toEqual(["purpose"]);
      expect(getPurpose(p.ledger)).toMatchObject({ sentence: "Make widgets scriptable." });
      expect(getIntent(p.ledger, "purpose")).toMatchObject({ question: purpose.id });
    } finally {
      p.close();
    }
  });

  it("a repository with commits but no identity: supervise says to set one, not git's error", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    raw(repo, "add", "-A");
    raw(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first");
    expect(firstRun(repo)).toEqual({ unborn: false, noIdentity: true });
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain("git has no name and email to commit with in orchid-full");
    expect(sup.err).toContain(IDENTITY_FIX);
    plainOnly(sup.err);
  });

  it("a commit Orchid makes with no identity fails with what to set, never git's lines", () => {
    noIdentityHome();
    const repo = freshRepo();
    const r = shellGit(realShell, ["commit", "-q", "--allow-empty", "-m", "x"], repo);
    expect(r).toMatchObject({ ok: false, kind: "no-identity", fix: IDENTITY_FIX });
    if (!r.ok) plainOnly(r.why);
    const run = runGit(["-C", repo, "commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo });
    expect(run).toMatchObject({ ok: false, kind: "no-identity", fix: IDENTITY_FIX });
  });

  it("setup's git init checks the identity before its first commit", () => {
    noIdentityHome();
    const dir = path.join(tempDir(), "proj");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "notes.txt"), "hi\n");
    const r = initRepository(realShell, dir);
    expect(r.error).toBeUndefined();
    expect(r.message).toContain("with no first commit yet: git has no name and email to commit with");
    plainOnly(r.message);
    expect(firstRunProblem(dir)).toContain(IDENTITY_FIX);
  });

  it("an agent's clone gets the name and email the main checkout commits with", () => {
    noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    raw(repo, "add", "-A");
    raw(repo, "commit", "-q", "-m", "first");
    const place = addStreamWorktree(repo, "s1", "s1", "HEAD");
    expect(raw(place, "config", "--local", "user.name")).toBe("Test");
    expect(raw(place, "config", "--local", "user.email")).toBe("test@example.com");
  });
});

describe("the shared git runner on an unborn HEAD (#489 sweep)", () => {
  // Every read of HEAD git can fail on in a repository with no commits, in each spelling git uses.
  const READS: string[][] = [
    ["rev-parse", "--verify", "HEAD^{commit}"],
    ["rev-parse", "HEAD"],
    ["rev-parse", "--short", "HEAD"],
    ["rev-parse", "HEAD~1"],
    ["log", "-1"],
    ["log", "-1", "HEAD"],
    ["rev-list", "--count", "HEAD"],
    ["rev-list", "main..HEAD"],
    ["diff", "HEAD"],
    ["show", "HEAD"],
    ["cat-file", "-e", "HEAD^{commit}"],
    ["ls-tree", "HEAD"],
    ["merge-base", "HEAD", "HEAD"],
    ["cat-file", "-p", "HEAD:README.md"],
  ];

  it.each(READS.map((a) => [a.join(" "), a]))("git %s: UnbornHead, a plain sentence without the command line", (_name, args) => {
    noIdentityHome();
    const repo = freshRepo();
    let thrown: unknown;
    try {
      execGit(["-C", repo, ...(args as string[])], { cwd: repo, encoding: "utf8" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnbornHead);
    expect(isUnborn(thrown)).toBe(true);
    expect((thrown as Error).message).toBe(`orchid-full has no commits yet, and Orchid needs one to start. Run: ${FIRST_COMMIT}`);
    expect((thrown as UnbornHead).branch).toBe("refs/heads/main");
    const run = runGit(["-C", repo, ...(args as string[])], { cwd: repo });
    expect(run).toMatchObject({ ok: false, kind: "unborn" });
  });

  it("making a place from HEAD (the orchestrator's, a stream's) stops with UnbornHead, not git's command line", () => {
    noIdentityHome();
    const repo = freshRepo();
    expect(() => addStreamWorktree(repo, "s1", "s1", "HEAD")).toThrow(UnbornHead);
  });

  it("leaves every other failure and every quiet answer as it was", () => {
    noIdentityHome();
    const repo = freshRepo();
    // A quiet "no" is still the answer a caller named.
    expect(runGit(["-C", repo, "rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo, answers: [1] })).toMatchObject({ ok: true, status: 1 });
    // A revision that is not HEAD is git's own failure.
    expect(() => execGit(["-C", repo, "rev-parse", "--verify", "nope^{commit}"], { cwd: repo, encoding: "utf8" })).toThrow(/Needed a single revision/);
    // With commits, a bad revision next to HEAD is not "no commits yet".
    setIdentity(repo);
    raw(repo, "add", "-A");
    raw(repo, "commit", "-q", "-m", "first");
    let thrown: unknown;
    try {
      execGit(["-C", repo, "rev-parse", "--verify", "HEAD~5"], { cwd: repo, encoding: "utf8" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown).not.toBeInstanceOf(UnbornHead);
  });

  it("the startup reads that ask about HEAD answer 'no commit' rather than fail", () => {
    noIdentityHome();
    const repo = freshRepo();
    expect(commitAt(repo, "HEAD")).toMatchObject({ ok: true, out: undefined });
    expect(readGitState(repo)).toEqual({ ok: true, out: {} });
  });
});

describe("a start that fails ends, says why once, and leaves nothing behind (#489)", () => {
  it("the daemon stops all it started, clears its lock and records one event", async () => {
    noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    // Past the CLI's first-run check (startDaemon called directly): the orchestrator's place can't be made from HEAD.
    const { startDaemon } = await import("../../src/daemon.js");
    const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
    await expect(startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), pollMs: 0, log: () => {} })).rejects.toThrow(UnbornHead);
    expect(existsSync(path.join(repo, ".orchid", "supervisor.json"))).toBe(false);
    const p = new Project(projectPaths(repo, testEnv({ HOME: process.env.HOME })), new PidSessionProbe(), { actor: "adopt" });
    try {
      const failed = p.ledger.listEvents({ kind: "orchid.start_failed" });
      expect(failed).toHaveLength(1);
      expect(failed[0]!.payload.error).toBe(`orchid-full has no commits yet, and Orchid needs one to start. Run: ${FIRST_COMMIT}`);
    } finally {
      p.close();
    }
    // No timer or database left open: test/setup-env.ts fails the test after this one if there were.
  });

  it("a child that can't start ends its keeper at once, with no restart", async () => {
    noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    raw(repo, "add", "-A");
    raw(repo, "commit", "-q", "-m", "first");
    const { runKeeper } = await import("../../src/update/keeper.js");
    const { EXIT_START } = await import("../../src/setup/setup-problem.js");
    const { programPath } = await import("../../src/fs/program.js");
    const { spawn } = await import("node:child_process");
    // A PATH with node and git only: the child finds no agent CLI, a failure before its daemon is up.
    const PATH = [path.dirname(process.execPath), path.dirname(programPath("git"))].join(path.delimiter);
    const [node, args] = orchidSourceArgs("supervise", "--no-discord", "--child");
    const env = { ...process.env, PATH, ORCHID_ENV_FILE: path.join(tempDir(), ".env") };
    let spawned = 0;
    let said = "";
    const started = Date.now();
    const code = await runKeeper({
      spawnChild: () =>
        new Promise((resolve) => {
          spawned++;
          const child = spawn(node, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
          child.stdout.on("data", (d) => (said += String(d)));
          child.stderr.on("data", (d) => (said += String(d)));
          child.on("exit", (c) => resolve(c));
        }),
      shell: realShell,
      root: repo,
      env,
      log: (t) => (said += `${t}\n`),
    });
    expect(code).toBe(EXIT_START);
    expect(spawned).toBe(1);
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(said).toContain("Orchid could not start");
    expect(said).toContain("the keeper does not restart it");
  }, budget(30_000, "starts a real keeper child process from source (tsx), twice the startup of one orchid command"));
});

describe("the rest of the first-run path (#489)", () => {
  it("setup ends with what is still needed, including git add -A, instead of 'Done'", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    const out: string[] = [];
    const shell = { run: (cmd: string, args: string[]) => (cmd === "which" || cmd === "where" ? { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" } : `${path.basename(cmd)} ${args.join(" ")}` === "claude auth status" ? { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" } : { code: 0, stdout: cmd.endsWith("git") ? "git version 2.45.0\n" : "2.1.211 (Claude Code)\n", stderr: "" }) };
    const code = await runCli(["setup", "--yes", "--no-plugin-install"], { cwd: repo, env: testEnv({ HOME: home, ORCHID_ENV_FILE: path.join(tempDir(), ".env") }), home, out: (s) => out.push(s), err: (s) => out.push(s), shell, echoRuns: false });
    const text = out.join("\n");
    expect(code).toBe(0);
    expect(text).not.toContain("Done. Start it here");
    expect(text).toContain(`Not ready to start yet. orchid-full has no commits yet`);
    expect(text).toContain(IDENTITY_FIX);
    expect(text).toContain(`Then run: ${FIRST_COMMIT}`);
    expect(text).toContain("Then start it here with: orchid supervise --no-discord");
    // Said once.
    expect(text.split("has no commits yet").length).toBe(2);
  });

  /**
   * #556, class: a message that promises a later step when an earlier exit can skip it ("Setup says
   * what to run when it ends", then an exit before the end). Guard: setup run from an empty folder to
   * each early exit still says the git name and email it promised, after the promise.
   */
  const shellWith = (loggedIn: boolean) => ({
    run: (cmd: string, args: string[], cwd?: string) => {
      if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (path.basename(cmd) === "git") return realShell.run(cmd, args, cwd ?? process.cwd());
      if (`${path.basename(cmd)} ${args.join(" ")}` === "claude auth status") return { code: 0, stdout: JSON.stringify({ loggedIn, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" };
      return { code: 0, stdout: "2.1.211 (Claude Code)\n", stderr: "" };
    },
  });
  const exits = [
    { exit: "no Claude login", argv: ["--no-discord"], answers: [], loggedIn: false, badConfig: false, listed: ["Fix Claude login (marked ✗ above).", "Then run `orchid setup` again; it installs"] },
    { exit: "a blocking machine check (a bad config)", argv: ["--no-discord"], answers: [], loggedIn: true, badConfig: true, listed: ["Fix Config (marked ✗ above).", "Then run `orchid setup` again."] },
    { exit: "a declined step (no such preset)", argv: ["--no-discord"], answers: ["nope"], loggedIn: true, badConfig: false, listed: ["Choose a preset that exists", "Then run `orchid setup` again."] },
    { exit: "a failed step (Discord)", argv: ["--discord", "--no-plugin-install"], answers: ["", "", "", "", "n", "123"], loggedIn: true, badConfig: false, listed: ['Discord: the application ID "123" is not 17 to 20 digits.', "Then run `orchid setup --discord` again."] },
  ];
  const setupTo = async (row: (typeof exits)[number], identity: boolean) => {
    const home = noIdentityHome();
    if (identity) writeFileSync(process.env.GIT_CONFIG_GLOBAL!, "[user]\n\tname = Owner\n\temail = owner@example.com\n");
    const dir = path.join(tempDir(), "empty");
    mkdirSync(dir);
    if (row.badConfig) writeFileSync(path.join(dir, "orchid.config.json"), JSON.stringify({ maxStreams: -1 }));
    const queue = ["y", ...row.answers];
    const out: string[] = [];
    const code = await runCli(["setup", ...row.argv], { cwd: dir, env: testEnv({ HOME: home, ORCHID_ENV_FILE: path.join(tempDir(), ".env") }), home, out: (s) => out.push(s), err: (s) => out.push(s), shell: shellWith(row.loggedIn), ask: async () => queue.shift() ?? "", echoRuns: false });
    return { code, text: out.join("\n") };
  };
  it.each(exits)("setup keeps its promise to say what to run, on every exit: $exit (#556)", async (row) => {
    const { code, text } = await setupTo(row, false);
    expect(code).toBe(1);
    expect(text).toContain(SAID_AT_THE_END);
    expect(text.lastIndexOf(IDENTITY_FIX)).toBeGreaterThan(text.indexOf(SAID_AT_THE_END));
    plainOnly(text);
  });

  /** #556, class: an exit 1 that reads as success, or says a failure twice. Guard: with git ready, every exit lists what stopped it, once, and never says Ready or Done. */
  it.each(exits)("every failed setup lists what stopped it once and never says Ready or Done: $exit (#556)", async (row) => {
    const { code, text } = await setupTo(row, true);
    expect(code).toBe(1);
    expect(text).not.toMatch(/\bReady\.|\bDone\./);
    const list = text.slice(text.lastIndexOf("Still to do:\n"));
    expect(text.lastIndexOf("Still to do:\n")).toBeGreaterThan(-1);
    for (const item of row.listed) expect(list).toContain(`  - ${item}`);
    // No line is said twice (the ✗ line above and the list), and doctor is named at most once.
    const lines = text.split("\n").filter((l) => l.trim());
    expect(lines.filter((l, i) => lines.indexOf(l) !== i)).toEqual([]);
    for (const [, said] of text.matchAll(/^(?:✗ [^:]+: |    fix: )(.+)$/gm)) expect(text.split(said!).length).toBe(2);
    expect(text.split("orchid doctor").length).toBeLessThanOrEqual(2);
    plainOnly(text);
  });

  it("Ctrl-C or the end of input at a prompt stops setup with what is left and exit 130 (#556)", async () => {
    // The real prompt: closing its input rejects with PromptClosed instead of never settling.
    const input = new PassThrough();
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    try {
      const asked = terminalAsk("Preset [default]: ");
      input.end();
      await expect(asked).rejects.toBeInstanceOf(PromptClosed);
    } finally {
      Object.defineProperty(process, "stdin", stdin);
    }
    // Setup closed at its second question: the list still prints, then one plain line, exit 130.
    const home = noIdentityHome();
    const dir = path.join(tempDir(), "empty");
    mkdirSync(dir);
    const queue = ["y"];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["setup", "--no-discord"], { cwd: dir, env: testEnv({ HOME: home, ORCHID_ENV_FILE: path.join(tempDir(), ".env") }), home, out: (s) => out.push(s), err: (s) => err.push(s), shell: shellWith(false), ask: async () => (queue.length ? queue.shift()! : Promise.reject(new PromptClosed())), echoRuns: false });
    expect(code).toBe(130);
    expect(err).toEqual(["Setup stopped."]);
    const text = out.join("\n");
    expect(text).toContain("Still to do:\n  - Fix Claude login (marked ✗ above).");
    expect(text.lastIndexOf(IDENTITY_FIX)).toBeGreaterThan(text.indexOf(SAID_AT_THE_END));
  });

  it("without a Claude login, setup still sets up the project, lists what is left once, and doctor says it too (#556)", async () => {
    const home = noIdentityHome();
    const dir = path.join(tempDir(), "empty");
    mkdirSync(dir);
    const out: string[] = [];
    const env = testEnv({ HOME: home, ORCHID_ENV_FILE: path.join(tempDir(), ".env") });
    const shell = shellWith(false);
    const queue = ["y"];
    const code = await runCli(["setup", "--no-discord"], { cwd: dir, env, home, out: (s) => out.push(s), err: (s) => out.push(s), shell, ask: async () => queue.shift() ?? "", echoRuns: false });
    const text = out.join("\n");
    expect(code).toBe(1);
    // The project step ran: .gitignore and hooks are written; the plugin install, which needs Claude Code, is left.
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain(".orchid/");
    expect(readFileSync(path.join(dir, ".claude", "settings.json"), "utf8")).toContain("orchid hook");
    expect(text).not.toContain("Install Orchid's Claude Code plugin");
    expect(text).toContain("Still to do:\n  - Fix Claude login (marked ✗ above).");
    expect(text.split("Claude Code is not logged in").length).toBe(2);
    expect(text).not.toContain("claude plugin install");
    expect(text).toContain("Then run `orchid setup` again; it installs Orchid's Claude Code plugin, which needs Claude Code.");
    expect(text.split(IDENTITY_FIX).length).toBe(2);
    expect(text).not.toMatch(/Done\.|Ready\./);

    const doc: string[] = [];
    await runCli(["doctor"], { cwd: dir, env, home, out: (s) => doc.push(s), err: (s) => doc.push(s), shell, echoRuns: false });
    expect(doc.join("\n")).toMatch(/✗ Commits: no commits yet.*\n    fix: Set them here: git config user\.name/);
    expect(doc.join("\n")).toContain("✓ Hooks");
  });

  it("doctor outside a git repository says so and names the command; a repository without a config still hears what git lacks (#556)", async () => {
    const home = noIdentityHome();
    const dir = tempDir();
    const doc: string[] = [];
    const env = testEnv({ HOME: home });
    const shell = shellWith(true);
    expect(await runCli(["doctor"], { cwd: dir, env, home, out: (s) => doc.push(s), err: (s) => doc.push(s), shell, echoRuns: false })).toBe(1);
    expect(doc.join("\n")).toContain("✗ Project: this folder is not in a git repository\n    fix: orchid setup (it offers to make this folder one), or cd into your project");
    const repo = freshRepo();
    const doc2: string[] = [];
    await runCli(["doctor"], { cwd: repo, env, home, out: (s) => doc2.push(s), err: (s) => doc2.push(s), shell, echoRuns: false });
    expect(doc2.join("\n")).toContain("✗ Commits: no commits yet");
    expect(doc2.join("\n")).toContain("✗ Project: no orchid.config.json");
  });

  it("the promise that setup says what to run at its end is made only by the module that keeps it (#556)", () => {
    const files = (readdirSync("src", { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    // Any wording of the promise: "says what to run when it ends", "says what is left at the end", ...
    const saying = files.filter((f) => /says what (?:to run|to do|is left)[^."`]*(?:when it ends|at the end)/i.test(readFileSync(path.join("src", f), "utf8")));
    expect(saying.map((f) => f.split(path.sep).join("/"))).toEqual(["setup/wizard.ts"]);
  });

  it("a plain git init on master: init says the branch, keeps it in Orchid's state, and nothing in the path assumes main", async () => {
    const home = noIdentityHome();
    const repo = path.join(tempDir(), "p");
    mkdirSync(repo);
    raw(repo, "init", "-q", "-b", "master");
    setIdentity(repo);
    const init = await orchid(repo, home, "init");
    expect(init.out).toContain(`p has no commits yet, and Orchid needs one to start. Run: ${FIRST_COMMIT}`);
    // Resolved (#497) and kept in .orchid, never written into the owner's config.
    expect(init.out).toContain("Orchid will land work on master (the branch this new repository is on).");
    expect((JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")) as { release: Record<string, unknown> }).release.branch).toBeUndefined();
    expect(readKept(repo)).toEqual({ branch: "master", source: "unborn" });
    const { loadConfig } = await import("../../src/config.js");
    const { baseOf } = await import("../../src/streams/landed.js");
    expect(baseOf(loadConfig(repo))).toBe("master");
    let thrown: unknown;
    try {
      execGit(["-C", repo, "rev-parse", "--verify", "HEAD^{commit}"], { cwd: repo, encoding: "utf8" });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as UnbornHead).branch).toBe("refs/heads/master");
    firstCommit(repo);
    expect(firstRunProblem(repo)).toBeUndefined();
  });

  it("init records no branch for a repository that already has one: the checked-out branch is not the base", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    firstCommit(repo);
    raw(repo, "checkout", "-q", "-b", "try-orchid");
    const init = await orchid(repo, home, "init");
    // The base is the branch the first commit was made on, not the checked-out try-orchid (#497).
    expect(init.out).toContain("Orchid will land work on main (the branch this repository's first commit was made on).");
    const written = JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")) as { release: Record<string, unknown> };
    expect(written.release.branch).toBeUndefined();
  });

  it("HEAD on a branch with no commits while other branches have some: switch, never a commit that starts a second history", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    firstCommit(repo);
    raw(repo, "checkout", "-q", "--orphan", "fresh");
    const want = "orchid-full is on fresh, which has no commits, while the repository has other branches that do, and Orchid needs a branch with commits to start. Check out one of them: git switch main";
    expect(firstRunProblem(repo)).toBe(want);
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain(want);
    expect(sup.err).not.toContain("git add -A");
    let thrown: unknown;
    try {
      execGit(["-C", repo, "rev-parse", "--verify", "HEAD^{commit}"], { cwd: repo, encoding: "utf8" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnbornHead);
    expect((thrown as Error).message).toBe(want);
    // A fetched remote's branch counts too: a clone of it has only origin/main, and HEAD on a branch with no commits.
    const clone = path.join(tempDir(), "orchid-full");
    raw(path.dirname(clone), "clone", "-q", "--no-checkout", repo, clone);
    expect(raw(clone, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("");
    expect(firstRunProblem(clone)).toContain("Check out one of them: git switch main");
  });
});

describe("which start failures Orchid retries (#489 review)", () => {
  it("a passing failure is a crash: the keeper restarts it, waiting longer each time, and it recovers", async () => {
    const { runKeeper, restartDelay } = await import("../../src/update/keeper.js");
    expect([1, 2, 3, 4, 5, 9].map(restartDelay)).toEqual([0, 2000, 4000, 8000, 16_000, 60_000]);
    // A ledger another Orchid held for a moment (the lease timed out), then released: exit 1 twice, then a run that ends cleanly.
    const exits = [1, 1, 0];
    const waits: number[] = [];
    const logs: string[] = [];
    const code = await runKeeper({ spawnChild: async () => exits.shift()!, shell: realShell, root: tempDir(), env: testEnv({ XDG_STATE_HOME: tempDir() }), log: (t) => logs.push(t), wait: async (ms) => void waits.push(ms) });
    expect(code).toBe(0);
    expect(exits).toEqual([]);
    expect(waits).toEqual([2000]);
    expect(logs.join("\n")).toContain("restarting (2) in 2 s");
  });

  it("a missing projects file is a setup problem, not a start failure or a crash", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord", "--projects", path.join(tempDir(), "missing.json"));
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain("No projects file at");
  });

  it("a daemon whose second project fails to start stops the first one's session too", async () => {
    noIdentityHome();
    const { tempRepo } = await import("../helpers.js");
    const good = tempRepo();
    const bad = freshRepo();
    setIdentity(bad);
    const { startDaemon } = await import("../../src/daemon.js");
    const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
    const runner = new FakeSessionRunner();
    await expect(startDaemon({ projects: [{ name: "good", root: good }, { name: "bad", root: bad }], runner, pollMs: 0, log: () => {} })).rejects.toThrow(UnbornHead);
    // The first project's orchestrator session had started; it is stopped with the rest.
    expect(runner.sessions.length).toBeGreaterThan(0);
    expect(runner.sessions.every((x) => x.closed)).toBe(true);
    for (const root of [good, bad]) {
      expect(existsSync(path.join(root, ".orchid", "supervisor.json"))).toBe(false);
      const p = new Project(projectPaths(root, testEnv({ HOME: process.env.HOME })), new PidSessionProbe(), { actor: "adopt" });
      try {
        expect(p.ledger.listEvents({ kind: "orchid.start_failed" })).toHaveLength(1);
      } finally {
        p.close();
      }
    }
  });
});

describe("#489 re-review: a logged-out CLI, and a stop during a restart wait", () => {
  /** A `claude` that answers `auth status` as 2.1.341 does when logged out: its JSON on stdout, exit 1. */
  function loggedOutClaude(stdout = JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" })): string {
    const dir = tempDir();
    const file = path.join(dir, "claude");
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${stdout}'\nexit 1\n`, { mode: 0o755 });
    return dir;
  }

  it.skipIf(process.platform === "win32")("reads the answer the CLI prints with exit 1, and keeps other failures failures", async () => {
    const { readAuthStatus, readAuthStatusAsync } = await import("../../src/supervisor/auth.js");
    const out = path.join(loggedOutClaude(), "claude");
    expect(readAuthStatus(out)).toEqual({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });
    expect(await readAuthStatusAsync(out)).toEqual({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });
    const garbled = path.join(loggedOutClaude("not json"), "claude");
    expect(() => readAuthStatus(garbled)).toThrow(/Command failed/);
    await expect(readAuthStatusAsync(garbled)).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32")("supervise with the CLI logged out stops with 70 and says to log in, never 'Command failed'", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    setIdentity(repo);
    firstCommit(repo);
    const { programPath } = await import("../../src/fs/program.js");
    const { EXIT_START } = await import("../../src/setup/setup-problem.js");
    vi.stubEnv("PATH", [loggedOutClaude(), path.dirname(process.execPath), path.dirname(programPath("git"))].join(path.delimiter));
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_START);
    expect(sup.err).toContain("Claude Code is not logged in. Run `claude` once and log in with your Claude account.");
    expect(sup.err).not.toMatch(/Command failed|discord/i);
  });

  it("a stop during the wait before a restart ends the keeper at once, with no new child", async () => {
    const { runKeeper } = await import("../../src/update/keeper.js");
    const stop = new AbortController();
    let spawned = 0;
    const started = Date.now();
    const code = await runKeeper({
      // Two crashes: the second restart waits 2 s; the stop comes 100 ms into it.
      spawnChild: async () => {
        spawned++;
        if (spawned === 2) setTimeout(() => stop.abort(), 100);
        return 1;
      },
      shell: realShell,
      root: tempDir(),
      env: testEnv({ XDG_STATE_HOME: tempDir() }),
      log: () => {},
      stop: stop.signal,
    });
    expect(code).toBe(0);
    expect(spawned).toBe(2);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("a child that exits after the stop is not started again", async () => {
    const { runKeeper } = await import("../../src/update/keeper.js");
    const stop = new AbortController();
    let spawned = 0;
    const code = await runKeeper({
      spawnChild: async () => {
        spawned++;
        stop.abort();
        return 1;
      },
      shell: realShell,
      root: tempDir(),
      env: testEnv({ XDG_STATE_HOME: tempDir() }),
      log: () => {},
      stop: stop.signal,
    });
    expect(code).toBe(0);
    expect(spawned).toBe(1);
  });
});
