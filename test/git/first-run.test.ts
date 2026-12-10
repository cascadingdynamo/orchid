import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { initRepository } from "../../src/cli/setup.js";
import { addStreamWorktree } from "../../src/git/admin.js";
import { execGit, runGit } from "../../src/git/daemon-git.js";
import { firstRun, firstRunProblem, hasIdentity } from "../../src/git/first-run.js";
import { commitAt } from "../../src/git/gate-read.js";
import { readGitState } from "../../src/git/git-state.js";
import { isUnborn, UnbornHead } from "../../src/git/process.js";
import { FIRST_COMMIT, IDENTITY_FIX } from "../../src/git/unborn.js";
import { EXIT_CONFIG } from "../../src/setup/setup-problem.js";
import { realShell, shellGit } from "../../src/update/update.js";
import { OWNER } from "../../src/authority/index.js";
import { applyIntent, askIntent, foundInRepo, getIntent, intentTag } from "../../src/direction/intent.js";
import { getPurpose } from "../../src/direction/purpose.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { PidSessionProbe } from "../../src/ledger/reconcile.js";
import { stubHome, tempDir, testEnv } from "../helpers.js";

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
    expect(firstRun(repo)).toEqual({ unborn: true, noIdentity: false });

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
    const sup = await orchid(repo, home, "supervise", "--no-keeper", "--no-discord");
    expect(sup.code).toBe(EXIT_CONFIG);
    expect(sup.err).toContain(IDENTITY_FIX);
    plainOnly(sup.err);

    // Doing what it said is enough: identity set, the first commit made, nothing more to say.
    setIdentity(repo);
    execFileSync("sh", ["-c", FIRST_COMMIT], { cwd: repo, stdio: "ignore" });
    expect(firstRunProblem(repo)).toBeUndefined();
  });

  it("fixing it and running the same commands again keeps every answer: nothing is asked again or lost", async () => {
    const home = noIdentityHome();
    const repo = freshRepo();
    expect((await orchid(repo, home, "init")).code).toBe(0);
    // The owner answers the purpose question before the first run.
    const open = () => new Project(projectPaths(repo, testEnv({ HOME: home })), new PidSessionProbe(), { actor: "adopt" });
    let p = open();
    const asked = askIntent(p.ledger, "orchid-full", foundInRepo(repo));
    expect(asked.asked.length).toBe(3);
    const purpose = p.ledger.listQuestions().find((q) => q.agent_id === intentTag("purpose"))!;
    p.ledger.answerQuestion(purpose.id, "Make widgets scriptable.", OWNER);
    const before = { questions: p.ledger.listQuestions(), tasks: p.ledger.listTasks() };
    p.close();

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
    execFileSync("sh", ["-c", FIRST_COMMIT], { cwd: repo, stdio: "ignore" });
    expect((await orchid(repo, home, "init")).out).not.toContain("no commits yet");
    expect(firstRunProblem(repo)).toBeUndefined();
    p = open();
    try {
      // Every row is as it was: the answer kept, nothing asked again.
      expect(p.ledger.listQuestions()).toEqual(before.questions);
      expect(p.ledger.listTasks()).toEqual(before.tasks);
      expect(askIntent(p.ledger, "orchid-full", foundInRepo(repo)).asked).toEqual([]);
      // And the answer is applied as the running daemon's approvals pass applies it.
      expect(applyIntent(p.ledger, path.join(repo, "ROADMAP.md"), "approvals").map((a) => a.kind)).toEqual(["purpose"]);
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
