import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { homedir } from "node:os";
import { expandPath, landsOnBase, runsStreamMerge } from "../../src/streams/landing.js";
import { addWorktree, git, tempRepo } from "../helpers.js";

/** The pre-tool-use hook refuses local landings on main where streams land through PRs (#45). */

async function bash(repo: string, cwd: string, command: string, extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const code = await runCli(["hook", "pre-tool-use"], {
    cwd: repo,
    env: {},
    out: (t) => out.push(t),
    err: () => undefined,
    stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name: "Bash", tool_input: { command }, ...extra }),
  });
  expect(code).toBe(0);
  const text = out.join("\n");
  const parsed = text ? (JSON.parse(text) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }) : {};
  return { decision: parsed.hookSpecificOutput?.permissionDecision, reason: parsed.hookSpecificOutput?.permissionDecisionReason ?? "" };
}

function repoWithCi(config: Record<string, unknown> = {}) {
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, ...config }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ci");
  return repo;
}

describe("refusing local landings on main", () => {
  it("AC4: refuses git merge into main and git push to main in a repo with a remote and CI", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    for (const [cwd, command] of [
      [repo, "git merge feat/parser"],
      [repo, "git merge --no-ff -m 'land it' feat/parser"],
      [wt, `cd ${repo} && git merge feat/parser`],
      [wt, `git -C ${repo} merge feat/parser`],
      [wt, "git push origin main"],
      [wt, "git push origin HEAD:main"],
      [wt, "git push -f origin feat/parser:refs/heads/main"],
      [repo, "git push"],
      [repo, "git push origin HEAD"],
      [wt, "git push --all origin"],
    ] as const) {
      const r = await bash(repo, cwd, command);
      expect(r.decision, command).toBe("deny");
      expect(r.reason).toContain("orchid stream pr <stream>");
      expect(r.reason).toContain("orchid stream merge <stream>");
    }
  });

  it("AC4: allows a stream's own merges and pushes, and bringing main up to date", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    for (const [cwd, command] of [
      [wt, "git merge main"],
      [wt, "git push origin feat/parser"],
      [wt, "git push"],
      [repo, "git merge --ff-only origin/main"],
      [repo, "git merge --abort"],
      [repo, "git push origin --tags"],
      [repo, "git status"],
    ] as const) {
      expect((await bash(repo, cwd, command)).decision, command).toBeUndefined();
    }
  });

  it("AC4: allows them when the config switch is off, or with no remote and CI", async () => {
    const off = repoWithCi({ merge: { requirePr: false } });
    expect((await bash(off, off, "git merge feat/x")).decision).toBeUndefined();
    expect((await bash(off, off, "git push origin main")).decision).toBeUndefined();
    const local = tempRepo();
    expect((await bash(local, local, "git push origin main")).decision).toBeUndefined();
  });

  it("reads the branch a merge lands on from where it runs", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    expect(landsOnBase("git merge feat/x", repo, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase("git merge main", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase(`npm test && cd ${repo} && git merge feat/x`, wt, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase("git push origin --delete main", wt, "main", "origin")).toBe("git push origin --delete main");
    expect(landsOnBase("git push origin --delete feat/x", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git push origin v1:refs/heads/trunk", wt, "trunk", "origin")).toBe("git push origin v1:refs/heads/trunk");
  });

  it("AC4: refuses the other ways of moving main: pull, rebase, reset, cherry-pick, ref moves, @", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    git(wt, "commit", "-q", "--allow-empty", "-m", "work on x");
    for (const [cwd, command] of [
      [repo, "git pull . feat/x"],
      [repo, "git pull origin feat/x"],
      [repo, "git pull --ff-only origin feat/x"],
      [repo, "git rebase feat/x"],
      [repo, "git reset --hard feat/x"],
      [repo, "git cherry-pick abc123"],
      [repo, "git push origin @"],
      [wt, "git branch -f main feat/x"],
      [wt, "git update-ref refs/heads/main feat/x"],
      [wt, "git checkout -B main feat/x"],
      [wt, "git fetch . feat/x:main"],
      [wt, "git rebase feat/x main"],
    ] as const) {
      expect(landsOnBase(command, cwd, "main", "origin"), command).toBeDefined();
    }
    for (const [cwd, command] of [
      [repo, "git reset --hard origin/main"],
      [repo, "git reset HEAD README.md"],
      [repo, "git rebase --abort"],
      [wt, "git pull"],
      [wt, "git rebase main"],
      [wt, "git fetch origin main:main"],
      [wt, "git branch -f other feat/x"],
    ] as const) {
      expect(landsOnBase(command, cwd, "main", "origin"), command).toBeUndefined();
    }
  });

  it("AC4: finds git inside wrappers, groups, sh -c, aliases and git's own options", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    git(repo, "config", "alias.m", "merge");
    const refused = [
      `orchid run build --task X -- git -C ${repo} merge feat/x`,
      "orchid run build --task X -- git push origin HEAD:main",
      "npm run orchid -- run build -- git push origin main",
      `sh -c "git -C ${repo} merge feat/x"`,
      `bash -lc 'cd ${repo} && git merge feat/x'`,
      `eval "git push origin main"`,
      `env git -C ${repo} merge feat/x`,
      "env -u ORCHID_ROLE FOO=1 git push origin main",
      "command git push origin main",
      "timeout 60 git push origin main",
      "nohup git push origin main",
      "/usr/bin/git push origin main",
      `(cd ${repo}; git merge feat/x)`,
      "{ git push origin main; }",
      "git \\\npush origin main",
      "git -c alias.p=push p origin HEAD:main",
      `GIT_DIR=${repo}/.git git merge feat/x`,
      `git --git-dir=${repo}/.git --work-tree=${repo} merge feat/x`,
      `git --work-tree ${repo} --git-dir ${repo}/.git merge feat/x`,
      `git -C ${repo} m feat/x`,
      "echo $(git push origin main)",
    ];
    for (const command of refused) expect(landsOnBase(command, wt, "main", "origin"), command).toBeDefined();
    for (const command of [`git commit -m "wip; git push origin main"`, `echo 'git push origin main'`, "git log --merges main", `printf "%s" "git merge x" | cat`]) {
      expect(landsOnBase(command, repo, "main", "origin"), command).toBeUndefined();
    }
  });

  it("AC4: lets everyday commands through (table)", () => {
    const repo = tempRepo();
    git(repo, "commit", "-q", "--allow-empty", "-m", "second");
    const wt = addWorktree(repo, "x");
    const allowed: [string, string][] = [
      [repo, "git pull"],
      [repo, "git pull --ff-only"],
      [repo, "git pull --ff-only origin main"],
      [repo, "git merge -X theirs origin/main"],
      [repo, "git merge --ff-only origin/main"],
      [repo, "git rebase origin/main"],
      [repo, "git reset --soft HEAD~1"],
      [repo, "git reset --hard HEAD~1"],
      [repo, "git reset --hard origin/main"],
      [repo, "git status"],
      [repo, "git log main"],
      [repo, "git diff main...HEAD"],
      [repo, "git fetch origin"],
      [repo, "git stash"],
      [repo, `git commit -m "wip; git push origin main"`],
      [repo, "git push origin --tags"],
      [repo, "git push origin v1.0.0"],
      [wt, "git rebase --onto origin/main main"],
      [wt, "git rebase -X ours main"],
      [wt, `git rebase --exec "npm test" main`],
      [wt, "git branch -f old main"],
      [wt, "git merge main"],
      [wt, "git merge -m 'sync main' main"],
      [wt, "git rebase origin/main"],
      [wt, "git cherry-pick abc123"],
      [wt, "git checkout -b other main"],
      [wt, "git switch -c other main"],
      [wt, "git fetch origin main:main"],
      [wt, "git push origin feat/x"],
      [wt, "git push -u origin HEAD"],
      [wt, "git push"],
      [wt, "git pull"],
      [wt, "orchid run test --task T -- npm test"],
    ];
    for (const [cwd, command] of allowed) expect(landsOnBase(command, cwd, "main", "origin"), command).toBeUndefined();
  });

  it("AC4: expands ~ and $HOME, and treats an unknown $VAR path as possibly main", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    expect(expandPath("/x", "~/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "~")).toBe(homedir());
    expect(expandPath("/x", "$HOME/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "${HOME}/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "b")).toBe("/x/b");
    expect(landsOnBase("cd $SOMEWHERE && git merge feat/x", wt, "main", "origin")).toBeDefined();
    expect(landsOnBase(`git -C "$TOP" merge feat/x`, wt, "main", "origin")).toBeDefined();
    expect(landsOnBase("cd $SOMEWHERE && git status", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase(`git -C "$TOP" push origin feat/x`, wt, "main", "origin")).toBeUndefined();
  });

  it("AC4: reads push targets from -c, the remote's saved push config, and push.default=upstream", () => {
    const a = tempRepo();
    const wtA = addWorktree(a, "x");
    expect(landsOnBase("git -c remote.origin.push=HEAD:main push origin", wtA, "main", "origin")).toBeDefined();
    git(a, "config", "remote.origin.push", "refs/heads/feat/x:refs/heads/main");
    expect(landsOnBase("git push origin", wtA, "main", "origin")).toBeDefined();
    expect(landsOnBase("git push", wtA, "main", "origin")).toBeDefined();

    const b = tempRepo();
    const wtB = addWorktree(b, "x");
    git(b, "config", "push.default", "upstream");
    git(b, "config", "branch.feat/x.merge", "refs/heads/main");
    expect(landsOnBase("git push", wtB, "main", "origin")).toBeDefined();
    git(b, "config", "branch.feat/x.merge", "refs/heads/feat/x");
    expect(landsOnBase("git push", wtB, "main", "origin")).toBeUndefined();
  });

  it("AC4: walks $( ) and backticks inside double quotes", () => {
    const repo = tempRepo();
    expect(landsOnBase(`echo "$(git merge feat/x)"`, repo, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase('echo "`git push origin main`"', repo, "main", "origin")).toBe("git push origin main");
    expect(landsOnBase(`echo "$(git status)"`, repo, "main", "origin")).toBeUndefined();
  });

  it("AC4: fails closed where nesting is too deep: a self-calling alias, or eval upon eval", async () => {
    const repo = tempRepo();
    git(repo, "config", "alias.x", "!git x");
    git(repo, "config", "alias.y", "y");
    const started = Date.now();
    expect(landsOnBase("git x", repo, "main", "origin")).toMatch(/nested too deep/);
    expect(landsOnBase("git y", repo, "main", "origin")).toMatch(/nested too deep/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(landsOnBase("eval eval eval eval eval eval eval git status", repo, "main", "origin")).toMatch(/nested too deep/);
    expect(landsOnBase("eval eval git status", repo, "main", "origin")).toBeUndefined();
    const ci = repoWithCi();
    git(ci, "config", "alias.x", "!git x");
    const r = await bash(ci, ci, "git x");
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("too deeply to check");
  });

  it("recognises orchid run through node and its built CLI", () => {
    expect(runsStreamMerge("node /opt/orchid/dist/cli.js stream merge s", "/")).toBe(true);
    expect(runsStreamMerge("node dist/cli/main.js stream merge s", "/")).toBe(true);
    expect(runsStreamMerge("node scripts/build.js stream merge s", "/")).toBe(false);
  });

  it("AC2: refuses orchid stream merge from a worker however it is wrapped", async () => {
    const repo = repoWithCi();
    const worker = await bash(repo, repo, "orchid run build --task X -- env -u ORCHID_ROLE orchid stream merge parser", { agent_id: "sub-1" });
    expect(worker.decision).toBe("deny");
    expect(worker.reason).toContain("workers do not merge streams");
    expect((await bash(repo, repo, `bash -c "npm run orchid -- stream merge parser"`, { agent_id: "sub-1" })).decision).toBe("deny");
    expect((await bash(repo, repo, `git commit -m "orchid stream merge docs"`, { agent_id: "sub-1" })).decision).toBeUndefined();
    expect((await bash(repo, repo, "orchid stream merge parser")).decision).toBeUndefined();
  });
});
