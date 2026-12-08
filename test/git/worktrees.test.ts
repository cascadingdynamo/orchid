import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GitWorktreeSource, mainRepoRoot, parseWorktreePorcelain } from "../../src/git/worktrees.js";
import { addWorktree, tempRepo } from "../helpers.js";

describe("parseWorktreePorcelain", () => {
  it("parses main, branch, detached and prunable entries", () => {
    const out = [
      "worktree /r/main",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree /r/feat",
      "HEAD bbb",
      "branch refs/heads/feat/x",
      "",
      "worktree /r/det",
      "HEAD ccc",
      "detached",
      "",
      "worktree /r/gone",
      "HEAD ddd",
      "branch refs/heads/gone",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");
    const wts = parseWorktreePorcelain(out);
    expect(wts.map((w) => [w.path, w.branch, w.main, w.detached, w.prunable])).toEqual([
      ["/r/main", "main", true, false, false],
      ["/r/feat", "feat/x", false, false, false],
      ["/r/det", undefined, false, true, false],
      ["/r/gone", "gone", false, false, true],
    ]);
  });

  it("returns nothing for empty output", () => {
    expect(parseWorktreePorcelain("")).toEqual([]);
  });
});

describe("GitWorktreeSource", () => {
  it("lists the main and linked worktrees of a real repo", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const list = new GitWorktreeSource(repo).list();
    expect(list.map((w) => w.path)).toEqual([repo, wt]);
    expect(list[1]!.branch).toBe("feat/wt-a");
  });
});

describe("mainRepoRoot", () => {
  it("finds the main worktree from a subdirectory and from a linked worktree", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-b");
    const sub = path.join(wt, "deep", "dir");
    mkdirSync(sub, { recursive: true });
    expect(mainRepoRoot(repo)).toBe(repo);
    expect(mainRepoRoot(sub)).toBe(repo);
  });

  it("keeps git's own reason when the folder is a repository git cannot read", () => {
    const repo = tempRepo();
    execFileSync("git", ["-C", repo, "config", "core.repositoryformatversion", "99"]);
    expect(() => mainRepoRoot(repo)).toThrow(/Expected git repo version <= 1, found 99/);
    expect(() => mainRepoRoot(repo)).not.toThrow(/Not in a git repository/);
  });

  it("says plainly when the folder is not in a repository", () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "orchid-norepo-")));
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    try {
      expect(() => mainRepoRoot(dir)).toThrow(/^Not in a git repository: /);
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    }
  });
});
