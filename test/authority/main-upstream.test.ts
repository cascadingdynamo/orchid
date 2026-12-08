import { execFileSync } from "node:child_process";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { landsOnBase } from "../../src/streams/landing.js";
import { addWorktree, git, tempDir, tempRepo } from "../helpers.js";

/**
 * #89: each command was allowed on its own, but together they fast-forwarded main onto a
 * stream's unmerged commit. Route 1 points main's upstream at the stream (`git branch -u
 * origin/s1`), then `git pull --ff-only` follows it; route 2 writes the stream's commit into
 * main's tracking ref (`git fetch origin s1:refs/remotes/origin/main`), then
 * `git merge --ff-only origin/main` follows that. Both shell checks (the authority check every
 * agent's command passes, and the main-landing hook) now refuse what moves main or the ref it
 * fast-forwards from.
 */

interface Setup {
  repo: string;
  wt: string;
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
  return { repo, wt, stream: git(wt, "rev-parse", "HEAD"), main: git(repo, "rev-parse", "HEAD") };
}

/** Runs a shell command the way an agent would (no checks), for showing what the route does. */
const sh = (cwd: string, command: string) => execFileSync("sh", ["-c", command], { cwd, stdio: "ignore" });

describe("#89: main cannot be fast-forwarded onto a stream's unmerged commit", () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });
  const orch = (c: string, cwd = s.repo) => shellAuthorityProblem(c, { kind: "orchestrator", root: s.repo, cwd });
  const work = (c: string) => shellAuthorityProblem(c, { kind: "worker", root: s.repo, worktree: s.wt, cwd: s.wt });
  const lands = (c: string, cwd = s.repo) => landsOnBase(c, cwd, "main", "origin", { repo: s.repo });

  it("route 1 (main's upstream pointed at the stream, then pull) fast-forwards main without the checks", () => {
    sh(s.repo, "git branch -u origin/s1 && git pull -q --ff-only");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.stream);
  });

  it("route 1: both checks refuse changing main's upstream, and the hook refuses a pull that follows a changed one", () => {
    for (const c of ["git branch -u origin/s1", "git branch --set-upstream-to=origin/s1", "git branch --set-upstream-to origin/s1 main", "git branch -u origin/s1 main", "git config branch.main.merge refs/heads/s1"]) {
      expect(orch(c), c).toMatch(/main/);
      expect(lands(c), c).toBeDefined();
    }
    // The pull itself: the authority check wants the base named; the hook reads main's upstream.
    expect(orch("git pull --ff-only")).toMatch(/main checkout/);
    expect(lands("git pull --ff-only")).toBeUndefined();
    git(s.repo, "branch", "-u", "origin/s1");
    expect(lands("git pull --ff-only")).toBeDefined();
    expect(lands("git pull")).toBeDefined();
    expect(lands("git pull origin")).toBeDefined();
    expect(lands("git merge --ff-only @{u}")).toBeDefined();
    expect(lands("git merge --ff-only @{upstream}")).toBeDefined();
    expect(orch("git pull --ff-only origin main")).toBeUndefined();
  });

  it("route 2 (the stream fetched into main's tracking ref, then merge) fast-forwards main without the checks", () => {
    sh(s.repo, "git fetch -q origin s1:refs/remotes/origin/main && git merge -q --ff-only origin/main");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.stream);
  });

  it("route 2: both checks refuse fetching another branch into main's tracking ref or main, from the main checkout or a worktree", () => {
    for (const c of [
      "git fetch origin s1:refs/remotes/origin/main",
      "git fetch origin +s1:refs/remotes/origin/main",
      "git fetch origin s1:main",
      "git fetch origin s1:refs/heads/main",
      "git fetch origin main:refs/remotes/origin/main s1:refs/remotes/origin/main",
      "git fetch . feat/s1:refs/remotes/origin/main",
      "git fetch origin s1:origin/main",
      "git fetch --refmap=+refs/heads/s1:refs/remotes/origin/main origin s1",
    ]) {
      expect(orch(c), c).toMatch(/main/);
      expect(work(c), c).toMatch(/main/);
      expect(lands(c), c).toBeDefined();
      expect(lands(c, s.wt), c).toBeDefined();
    }
  });

  it("route 2 by a shadowing ref: a branch or tag named origin/main is refused, and the hook spots one already there", () => {
    for (const c of ["git branch origin/main feat/s1", "git tag origin/main feat/s1", "git update-ref refs/heads/origin/main HEAD", "git checkout -b origin/main"]) {
      expect(work(c), c).toMatch(/main/);
      expect(lands(c, s.wt), c).toBeDefined();
    }
    git(s.repo, "tag", "origin/main", s.stream);
    expect(lands("git merge --ff-only origin/main")).toBeDefined();
    expect(orch("git merge --ff-only origin/main")).toMatch(/refs\/remotes\/origin\/main/);
  });

  it("refuses the other ways of moving main or the ref it merges from (table)", () => {
    const refused = [
      "git update-ref refs/remotes/origin/main feat/s1",
      "git update-ref -d refs/remotes/origin/main",
      "git symbolic-ref refs/remotes/origin/main refs/heads/feat/s1",
      "git push . feat/s1:main",
      "git push . feat/s1:refs/remotes/origin/main",
      "git push origin feat/s1:refs/tags/main",
      "git push -u origin main:s1",
      "git branch -f main feat/s1",
      "git config --unset branch.main.merge",
      "git config set branch.main.remote evil",
      "git config --type=string branch.main.merge refs/heads/s1",
      "git config --rename-section branch.main branch.old",
      "git config remote.origin.url /tmp/evil",
      "git config --add remote.origin.fetch +refs/heads/s1:refs/remotes/origin/main",
      "git config url./tmp/evil.insteadOf https://github.com/",
      "git -c branch.main.merge=refs/heads/s1 pull --ff-only",
      "git -c remote.origin.url=/tmp/evil fetch origin",
      "git remote set-url origin /tmp/evil",
      "git remote set-branches origin s1",
      "git remote rename origin old",
      "git remote remove origin",
      "git remote add --mirror=fetch evil /tmp/evil",
      "git replace HEAD feat/s1",
      "git fast-import",
      "git worktree add -f /tmp/x main",
      "git switch --ignore-other-worktrees main",
    ];
    for (const c of refused) {
      expect(work(c), c).toBeDefined();
      expect(lands(c, s.wt), c).toBeDefined();
    }
  });

  it("lets normal stream work through both checks", () => {
    const allowed = [
      "git fetch origin",
      "git fetch origin main",
      "git fetch origin main:refs/remotes/origin/main",
      "git fetch origin +refs/heads/*:refs/remotes/origin/*",
      "git fetch origin s1",
      "git merge origin/main",
      "git merge --ff-only origin/main",
      "git rebase origin/main",
      "git branch -u origin/feat/s1",
      "git branch -u origin/s1 feat/s1",
      "git branch other",
      "git push -u origin HEAD",
      "git push -u origin feat/s1",
      "git push origin HEAD:refs/heads/s1",
      "git tag v1.0.0",
      "git config branch.feat/s1.merge refs/heads/s1",
      "git config --get branch.main.merge",
      "git config branch.main.merge",
      "git remote -v",
      "git remote add other /tmp/other",
      "git status",
    ];
    for (const c of allowed) {
      expect(work(c), c).toBeUndefined();
      expect(lands(c, s.wt), c).toBeUndefined();
    }
    // The orchestrator brings the main checkout up to date with landed work.
    for (const c of ["git fetch origin main", "git merge --ff-only origin/main", "git pull --ff-only origin main", "git fetch origin && git merge --ff-only origin/main"]) {
      expect(orch(c), c).toBeUndefined();
      expect(lands(c), c).toBeUndefined();
    }
    sh(s.repo, "git fetch -q origin main && git merge -q --ff-only origin/main");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.main);
  });

  it("a value Orchid cannot know in those places is refused", () => {
    for (const c of ["git branch -u $UP", "git config branch.main.merge $REF", "git fetch origin s1:$DST"]) {
      expect(orch(c), c).toBeDefined();
      expect(lands(c), c).toBeDefined();
    }
  });

  it("the PreToolUse hook and the supervisor's permission callback refuse both routes' first step", async () => {
    writeFileSync(path.join(s.repo, "orchid.config.json"), "{}");
    const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    for (const command of ["git branch -u origin/s1", "git fetch origin s1:refs/remotes/origin/main"]) {
      const out: string[] = [];
      await runCli(["hook", "pre-tool-use"], { cwd: s.repo, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd: s.repo, session_id: "s1", tool_name: "Bash", tool_input: { command } }) });
      expect(JSON.parse(out.join("\n")).hookSpecificOutput.permissionDecision, command).toBe("deny");
      expect(decidePermission("Bash", { command }, { root: s.repo, cwd: s.repo }, { ...DEFAULT_CONFIG, orchestratorBash: ["git"] }), command).toMatchObject({ allow: false });
    }
    expect(decidePermission("Bash", { command: "git pull --ff-only origin main" }, { root: s.repo, cwd: s.repo }, { ...DEFAULT_CONFIG, orchestratorBash: ["git"] })).toMatchObject({ allow: true });
  });

  it("reads git config keys past the values of flags such as --type", () => {
    expect(work("git config --type bool alias.z '!orchid idle'")).toMatch(/sets a program/);
    expect(work("git config --type=string branch.main.merge refs/heads/s1")).toMatch(/upstream/);
    expect(work("git config --type bool core.bare")).toBeUndefined();
  });
});
