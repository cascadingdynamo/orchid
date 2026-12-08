import { execFileSync } from "node:child_process";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, git, tempDir, tempRepo } from "../helpers.js";

/**
 * #89's early refusal (src/authority/base-source.ts), kept small by the owner's decision (#103
 * rule 2): in the main checkout, writes to main's upstream or a remote's config are refused, and
 * the orchestrator's pull names the remote and the base. Everything else, route 2 included, ends
 * refused by the forge check (test/authority/real-base.test.ts).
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

describe("#89: the small early refusal in the main checkout", () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });
  const orch = (c: string, cwd = s.repo) => shellAuthorityProblem(c, { kind: "orchestrator", root: s.repo, cwd });
  const work = (c: string) => shellAuthorityProblem(c, { kind: "worker", root: s.repo, worktree: s.wt, cwd: s.wt });

  it("route 1 (main's upstream pointed at the stream, then pull) fast-forwards main without the checks", () => {
    sh(s.repo, "git branch -u origin/s1 && git pull -q --ff-only");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.stream);
  });

  it("route 1: refuses changing main's upstream or a remote's config, and a pull that doesn't name the base", () => {
    for (const c of [
      "git branch -u origin/s1",
      "git branch --set-upstream-to=origin/s1",
      "git branch --set-upstream-to origin/s1 main",
      "git branch --unset-upstream",
      "git config branch.main.merge refs/heads/s1",
      "git config set branch.main.remote evil",
      "git config --type=string branch.main.merge refs/heads/s1",
      "git config --unset branch.main.merge",
      "git config remote.origin.url /tmp/evil",
      "git config --add remote.origin.fetch +refs/heads/s1:refs/remotes/origin/main",
    ]) {
      expect(orch(c), c).toMatch(/changes what `git pull` follows in the main checkout/);
    }
    // URL rewriting is refused for every agent and repository (#183 review), main's included.
    expect(orch("git config url./tmp/evil.insteadOf https://github.com/")).toMatch(/insteadOf/);
    expect(orch("git pull --ff-only")).toMatch(/main checkout/);
    expect(orch("git pull --ff-only origin main")).toBeUndefined();
  });

  it("lets normal work through", () => {
    for (const c of ["git fetch origin", "git fetch origin main", "git merge origin/main", "git rebase origin/main", "git branch -u origin/s1", "git push -u origin HEAD", "git config branch.s1.merge refs/heads/s1", "git status"]) {
      expect(work(c), c).toBeUndefined();
    }
    for (const c of ["git fetch origin main", "git merge --ff-only origin/main", "git pull --ff-only origin main", "git config --get branch.main.merge", "git config branch.main.merge", "git remote -v"]) {
      expect(orch(c), c).toBeUndefined();
    }
    sh(s.repo, "git fetch -q origin main && git merge -q --ff-only origin/main");
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.main);
  });

  it("the PreToolUse hook and the supervisor's permission callback refuse route 1's first step", async () => {
    writeFileSync(path.join(s.repo, "orchid.config.json"), "{}");
    const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    const command = "git branch -u origin/s1";
    const out: string[] = [];
    await runCli(["hook", "pre-tool-use"], { cwd: s.repo, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd: s.repo, session_id: "s1", tool_name: "Bash", tool_input: { command } }) });
    expect(JSON.parse(out.join("\n")).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decidePermission("Bash", { command }, { root: s.repo, cwd: s.repo }, { ...DEFAULT_CONFIG, orchestratorBash: ["git"] })).toMatchObject({ allow: false });
    expect(decidePermission("Bash", { command: "git pull --ff-only origin main" }, { root: s.repo, cwd: s.repo }, { ...DEFAULT_CONFIG, orchestratorBash: ["git"] })).toMatchObject({ allow: true });
  });

  it("reads git config keys past the values of flags such as --type", () => {
    expect(work("git config --type bool alias.z '!orchid idle'")).toMatch(/sets a program/);
    expect(work("git config --type bool core.bare")).toBeUndefined();
  });
});
