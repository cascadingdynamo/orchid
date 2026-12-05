import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { landsOnBase } from "../../src/streams/landing.js";
import { addWorktree, git, tempRepo } from "../helpers.js";

/** The pre-tool-use hook refuses local landings on main where streams land through PRs (#45). */

async function bash(repo: string, cwd: string, command: string) {
  const out: string[] = [];
  const code = await runCli(["hook", "pre-tool-use"], {
    cwd: repo,
    env: {},
    out: (t) => out.push(t),
    err: () => undefined,
    stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name: "Bash", tool_input: { command } }),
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
});
