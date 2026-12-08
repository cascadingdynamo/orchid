import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkBase } from "../../src/authority/base-invariant.js";
import { backupNow } from "../../src/backup/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { HANDLERS } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { syncBase } from "../../src/streams/merge.js";
import { addWorktree, FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

/**
 * #89, checked on the result: whatever command moved main, its tracking ref or the config main
 * fast-forwards from, the PostToolUse check after it puts them back and says so. Each test runs
 * the reviewer's reproduced bypass as an agent would, one command per tool call: the tips saved
 * before the command (src/backup), the command itself with no command check, then the hook.
 */

const NAMES = { base: "main", remote: "origin" };

interface Setup {
  remote: string;
  repo: string;
  wt: string;
  project: Project;
  /** The stream's unmerged commit, pushed as origin/s1. */
  stream: string;
  main: string;
}

function setup(): Setup {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const wt = addWorktree(repo, "s1");
  git(wt, "commit", "-q", "--allow-empty", "-m", "unmerged stream work");
  git(wt, "push", "-q", "origin", "HEAD:refs/heads/s1");
  git(repo, "fetch", "-q", "origin");
  const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  return { remote, repo, wt, project, stream: git(wt, "rev-parse", "HEAD"), main: git(repo, "rev-parse", "HEAD") };
}

describe("#89 result check: main and what it fast-forwards from are put back", () => {
  let s: Setup;
  const reports: string[] = [];
  const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1" };

  /** One agent Bash call: tips saved first, the command (failures ignored), then the PostToolUse hook. */
  function agent(command: string, cwd = s.repo): string | undefined {
    backupNow(s.repo, cwd === s.repo ? undefined : cwd);
    try {
      execFileSync("sh", ["-c", command], { cwd, stdio: "ignore" });
    } catch {
      // A failed step is part of what an agent may try.
    }
    const out = HANDLERS["post-tool-use"]({ tool_name: "Bash", tool_input: { command }, cwd }, { project: s.project, config: DEFAULT_CONFIG, env });
    const reason = out.stdout ? (JSON.parse(out.stdout) as { reason?: string }).reason : undefined;
    if (reason) reports.push(reason);
    return reason;
  }

  const head = (ref: string) => git(s.repo, "rev-parse", ref);
  function expectRestored() {
    expect(head("refs/heads/main")).toBe(s.main);
    expect(head("refs/remotes/origin/main")).toBe(s.main);
    expect(git(s.repo, "symbolic-ref", "HEAD")).toMatch(/^refs\/heads\//);
    expect(reports.length).toBeGreaterThan(0);
    expect(s.project.ledger.listEvents({ kind: "authority.base_restored" }).length).toBeGreaterThan(0);
  }

  beforeEach(() => {
    s = setup();
    reports.length = 0;
    // The first check records the remote's base (asked of the remote) and the config.
    expect(agent("git status")).toBeUndefined();
  });
  afterEach(() => s.project.close());

  it("1: a symbolic ref aliasing origin/main, written through with update-ref, fetch or branch -f", () => {
    agent("git symbolic-ref refs/heads/alias refs/remotes/origin/main");
    expect(agent(`git update-ref refs/heads/alias ${s.stream}`)).toMatch(/refs\/remotes\/origin\/main .*put back/);
    agent("git merge -q --ff-only origin/main");
    agent("git fetch -q origin +s1:refs/heads/alias");
    agent("git merge -q --ff-only origin/main");
    agent("git branch -f alias feat/s1");
    agent("git merge -q --ff-only origin/main");
    expectRestored();
    expect(reports.join("\n")).toMatch(/refs\/heads\/alias -> refs\/remotes\/origin\/main/);
  });

  it("1: origin/HEAD made a symbolic ref, then written through", () => {
    agent("git remote set-head origin main");
    agent(`git update-ref refs/remotes/origin/HEAD ${s.stream}`);
    agent("git merge -q --ff-only origin/main");
    expectRestored();
  });

  it("2: update-ref HEAD from the main checkout, leaving its files as they were", () => {
    expect(agent(`git update-ref HEAD ${s.stream}`)).toMatch(/main moved to .*put back/);
    expectRestored();
    expect(git(s.repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("3: abbreviated long options (--refm, --set-upstream-t)", () => {
    agent("git fetch -q --refm=+refs/heads/s1:refs/remotes/origin/main origin s1");
    agent("git merge -q --ff-only origin/main");
    expect(agent("git branch --set-upstream-t=origin/s1")).toMatch(/branch\.main\.merge/);
    agent("git pull -q --ff-only");
    expectRestored();
  });

  it("4: main renamed away, then made again by worktree add at the worker's commit", () => {
    agent("git branch -m main old", s.wt);
    agent(`git worktree add -q ${path.join(s.wt, "sub", "main")}`, s.wt);
    expect(head("refs/heads/main")).toBe(s.main);
    expect(head("refs/remotes/origin/main")).toBe(s.main);
    expect(reports.length).toBeGreaterThan(0);
  });

  it("5: fetch --set-upstream in the main checkout", () => {
    expect(agent("git fetch -q --set-upstream origin s1")).toMatch(/branch\.main\.merge/);
    agent("git pull -q --ff-only");
    expectRestored();
    expect(git(s.repo, "config", "--get", "branch.main.merge")).toBe("refs/heads/main");
  });

  it("lets a fast-forward to the remote's real main through, and normal stream work", () => {
    // Work lands on the remote (a merged PR), then the orchestrator brings main up to date.
    const other = path.join(tempDir(), "other");
    execFileSync("git", ["clone", "-q", s.remote, other]);
    git(other, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "landed");
    git(other, "push", "-q", "origin", "main");
    const landed = git(other, "rev-parse", "HEAD");
    expect(agent("git fetch -q origin main && git merge -q --ff-only origin/main")).toBeUndefined();
    expect(head("refs/heads/main")).toBe(landed);
    for (const c of ["git commit -q --allow-empty -m more", "git fetch -q origin", "git merge -q origin/main -m sync", "git push -q origin HEAD:refs/heads/s1", "git branch -u origin/s1", "git push -q -u origin HEAD:refs/heads/s1"]) {
      expect(agent(c, s.wt), c).toBeUndefined();
    }
    expect(s.project.ledger.listEvents({ kind: "authority.base_restored" })).toEqual([]);
  });

  it("Orchid's own land step checks first: a tampered tracking ref is put back, then main syncs to the remote's main", () => {
    git(s.repo, "update-ref", "refs/remotes/origin/main", s.stream);
    expect(syncBase(s.repo, DEFAULT_CONFIG, s.project.ledger)).toMatch(/main is now at origin\/main/);
    expect(head("refs/heads/main")).toBe(s.main);
    expect(head("refs/remotes/origin/main")).toBe(s.main);
    expect(s.project.ledger.listEvents({ kind: "authority.base_restored" })).toHaveLength(1);
    // And a clean repository is left alone.
    expect(checkBase(s.repo, NAMES)).toEqual({ restored: [], problems: [] });
  });
});
