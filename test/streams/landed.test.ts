import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { gitWorkProbe, noteRunBase, streamStart, taskLanding, tasksInBranch } from "../../src/streams/landed.js";
import { git, tempDir, tempRepo } from "../helpers.js";

function run(ledger: Ledger, task: string, sha: string) {
  const r = ledger.startRun({ task_id: task, kind: "test", command: "npm test", cwd: "/r", commit_sha: sha, clean: true });
  ledger.finishRun(r.id, 0, 1);
}

/** A repo with an origin remote and a branch `orchid/parser` one commit ahead of main. */
function world() {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-q", "-b", "orchid/parser");
  git(repo, "commit", "-q", "--allow-empty", "-m", "feat: tokens");
  const onBranch = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "other", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "feat: elsewhere");
  const elsewhere = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  const ledger = new Ledger(":memory:");
  ledger.addStream({ id: "parser", branch: "orchid/parser" });
  return { repo, ledger, onBranch, elsewhere, probe: gitWorkProbe(repo, "origin", "main") };
}

describe("what a branch carries, and what has landed", () => {
  it("a PR carries done or verifying tasks with a commit on its branch, never planned ones", () => {
    const { ledger, onBranch, elsewhere, probe } = world();
    ledger.addTask({ id: "T1", title: "Tokens", status: "done", stream_id: "parser" });
    ledger.addTask({ id: "T2", title: "Errors", status: "verifying", stream_id: "parser" });
    ledger.addTask({ id: "T3", title: "Split", status: "ready", stream_id: "parser" });
    ledger.addTask({ id: "T4", title: "Done elsewhere", status: "done", stream_id: "parser" });
    ledger.addTask({ id: "T5", title: "No runs", status: "done", stream_id: "parser" });
    run(ledger, "T1", onBranch);
    run(ledger, "T2", onBranch);
    run(ledger, "T4", elsewhere);
    expect(tasksInBranch(ledger, "parser", probe).map((t) => t.id)).toEqual(["T1", "T2", "T5"]);
    expect(tasksInBranch(ledger, "parser").map((t) => t.id)).toEqual(["T1", "T2", "T4", "T5"]);
  });

  it("a done task lands when its commit reaches the remote main, its PR merges, or its stream is merged", () => {
    const { repo, ledger, onBranch, probe } = world();
    const t = ledger.addTask({ id: "T1", title: "Tokens", status: "done", stream_id: "parser" });
    run(ledger, "T1", onBranch);
    expect(taskLanding(ledger, t, { probe })).toEqual({ landed: false, branch: "orchid/parser", pr: undefined });
    // A merged PR lands it even when its commits are not on main: a squash merge makes new ones.
    expect(taskLanding(ledger, t, { probe, pr: { number: 7, merged: true, mergeCommitSha: "f00d" } })).toEqual({ landed: true, commit: "f00d" });
    expect(taskLanding(ledger, t, { pr: { number: 7, merged: true } }).landed).toBe(true);
    git(repo, "push", "-q", "origin", "orchid/parser:main");
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(true);
    ledger.updateStream("parser", { status: "merged" });
    expect(taskLanding(ledger, t).landed).toBe(true);
    expect(taskLanding(ledger, t, { pr: { number: 7, merged: true, mergeCommitSha: "f00d" } })).toEqual({ landed: true, commit: "f00d" });
  });

  it("a red run before the first commit names the branch point, which is on main already: that does not land the task", () => {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "-b", "orchid/tdd");
    const branchPoint = git(repo, "rev-parse", "HEAD");
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "tdd", branch: "orchid/tdd" });
    const t = ledger.addTask({ id: "T1", title: "Parser", status: "done", stream_id: "tdd" });
    const probe = gitWorkProbe(repo, "origin", "main");
    // TDD: the failing test runs before anything is committed, so HEAD is the branch point.
    const red = ledger.startRun({ task_id: "T1", kind: "test", command: "npm test", cwd: repo, commit_sha: branchPoint, clean: false });
    ledger.finishRun(red.id, 1, 1);
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: parser");
    run(ledger, "T1", git(repo, "rev-parse", "HEAD"));
    expect(taskLanding(ledger, t, { probe })).toEqual({ landed: false, branch: "orchid/tdd", pr: undefined });
    // Main moves on and the branch takes it in: the start point stays where the branch began.
    git(repo, "checkout", "-q", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "fix: elsewhere");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "orchid/tdd");
    git(repo, "merge", "-q", "--no-edit", "main");
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(false);
    // Once the branch is on main, the task's own commit is too.
    git(repo, "push", "-q", "origin", "orchid/tdd:main");
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(true);
  });
});

describe("commits main already had are not a task's work", () => {
  /** A stream whose branch has no commits of its own, fast-forwarded to a main another stream moved. */
  function fastForwarded() {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "branch", "orchid/ff");
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "ff", branch: "orchid/ff" });
    const probe = gitWorkProbe(repo, "origin", "main");
    // The issue sync sees the branch first and records where it starts.
    streamStart(ledger, "ff", probe);
    // Another stream lands on main; the sync fast-forwards this branch to it.
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: other stream");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "branch", "-f", "orchid/ff", "main");
    return { repo, ledger, head: git(repo, "rev-parse", "main") };
  }

  function redRun(ledger: Ledger, repo: string, task: string, sha: string) {
    const r = ledger.startRun({ task_id: task, kind: "test", command: "npm test", cwd: repo, commit_sha: sha, clean: true });
    noteRunBase(ledger, r.id, sha, repo, {});
    ledger.finishRun(r.id, 1, 1);
  }

  it("a red run on a fast-forwarded branch does not land the task", () => {
    const { repo, ledger, head } = fastForwarded();
    const t = ledger.addTask({ id: "T1", title: "Parser", status: "done", stream_id: "ff" });
    redRun(ledger, repo, "T1", head);
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") })).toEqual({ landed: false, branch: "orchid/ff", pr: undefined });
    // A merged PR does not overrule it either: the task never made a commit.
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main"), pr: { number: 3, merged: true } }).landed).toBe(false);
  });

  it("a task with no stream whose only run was on main's commit has not landed; its own pushed commit has", () => {
    const { repo, ledger, head } = fastForwarded();
    const t = ledger.addTask({ id: "T2", title: "Loose", status: "done" });
    redRun(ledger, repo, "T2", head);
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(false);
    git(repo, "commit", "-q", "--allow-empty", "-m", "fix: loose");
    const own = git(repo, "rev-parse", "HEAD");
    const r = ledger.startRun({ task_id: "T2", kind: "test", command: "npm test", cwd: repo, commit_sha: own, clean: true });
    noteRunBase(ledger, r.id, own, repo, {});
    ledger.finishRun(r.id, 0, 1);
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(false);
    git(repo, "push", "-q", "origin", "main");
    expect(taskLanding(ledger, t, { probe: gitWorkProbe(repo, "origin", "main") }).landed).toBe(true);
  });
});
