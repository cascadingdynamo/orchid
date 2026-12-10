import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BASE_PIN, baseBranchProblem, baseMoved, describeBase, resolveBaseBranch } from "../../src/git/base-branch.js";
import { loadConfig, projectBase } from "../../src/config.js";
import { baseOf } from "../../src/streams/landed.js";
import { initProject } from "../../src/init.js";
import { git, tempDir } from "../helpers.js";

// #497: the base branch is resolved once (config, then the remote's HEAD, then the repository's
// own branch), never assumed to be main.

const PINNED = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];

/** A fresh repository whose first branch is `branch`, set explicitly (never the machine's init.defaultBranch). */
function repoOn(branch: string, o: { commit: boolean }): string {
  const repo = path.join(tempDir(), "repo");
  execFileSync("git", [...PINNED, "-c", `init.defaultBranch=${branch}`, "init", "-q", repo]);
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.eol", "lf");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  if (o.commit) {
    writeFileSync(path.join(repo, "README.md"), "test\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
  }
  return repo;
}

/** A remote whose default branch (its HEAD) is `branch`, fetched into `repo` with origin/HEAD set, as a clone has it. */
function remoteWithHead(repo: string, branch: string): void {
  const bare = path.join(tempDir(), "remote.git");
  execFileSync("git", [...PINNED, "-c", `init.defaultBranch=${branch}`, "init", "-q", "--bare", bare]);
  const seed = repoOn(branch, { commit: true });
  git(seed, "push", "-q", bare, `HEAD:refs/heads/${branch}`);
  git(repo, "remote", "add", "origin", bare);
  git(repo, "fetch", "-q", "origin");
  git(repo, "remote", "set-head", "origin", "-a");
}

const writeConfig = (repo: string, config: object) => writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));

describe("the base branch resolver (#497)", () => {
  const cases = ["main", "master", "trunk"].flatMap((branch) => [true, false].map((commit) => ({ branch, commit })));

  it.each(cases)("a fresh repository on $branch (commit: $commit) lands on $branch, with no config and no remote", ({ branch, commit }) => {
    const repo = repoOn(branch, { commit });
    expect(resolveBaseBranch(repo)).toEqual({ branch, source: "head", remote: "origin" });
    expect(baseOf(loadConfig(repo))).toBe(branch);
    expect(loadConfig(repo).release.branch).toBe(branch);
    expect(baseBranchProblem(repo, projectBase(repo))).toBeUndefined();
  });

  it.each(cases)("a repository on $branch (commit: $commit) with a remote whose default is develop lands on develop", ({ branch, commit }) => {
    const repo = repoOn(branch, { commit });
    remoteWithHead(repo, "develop");
    expect(resolveBaseBranch(repo)).toEqual({ branch: "develop", source: "remote", remote: "origin" });
    expect(baseOf(loadConfig(repo))).toBe("develop");
    expect(baseBranchProblem(repo, projectBase(repo))).toBeUndefined();
  });

  it("reads the remote release.remote names", () => {
    const repo = repoOn("master", { commit: true });
    remoteWithHead(repo, "develop");
    git(repo, "remote", "rename", "origin", "upstream");
    writeConfig(repo, { release: { remote: "upstream" } });
    expect(projectBase(repo)).toEqual({ branch: "develop", source: "remote", remote: "upstream" });
    expect(baseOf(loadConfig(repo))).toBe("develop");
  });

  it("explicit config wins: merge.base over release.branch over the remote and HEAD; releases follow merge.base", () => {
    const repo = repoOn("master", { commit: true });
    remoteWithHead(repo, "develop");
    writeConfig(repo, { merge: { base: "trunk" }, release: { branch: "stable" } });
    expect(projectBase(repo)).toMatchObject({ branch: "trunk", source: "merge.base" });
    expect(baseOf(loadConfig(repo))).toBe("trunk");
    // An explicit release.branch is the owner's: kept.
    expect(loadConfig(repo).release.branch).toBe("stable");
    writeConfig(repo, { release: { branch: "stable" } });
    expect(projectBase(repo)).toMatchObject({ branch: "stable", source: "release.branch" });
    expect(baseOf(loadConfig(repo))).toBe("stable");
    writeConfig(repo, { merge: { base: "trunk" } });
    // Landing and releases gate on one branch: release.branch follows merge.base when it is not set.
    expect(loadConfig(repo).release.branch).toBe("trunk");
  });

  it.each(["master", "trunk"])("a main checkout on %s switched to a feature branch still lands on %s, the branch of the first commit", (branch) => {
    const repo = repoOn(branch, { commit: true });
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: x");
    expect(resolveBaseBranch(repo)).toMatchObject({ branch, source: "head" });
  });

  it("with no reflog that names the first commit's branch, the branch HEAD is on", () => {
    const repo = repoOn("master", { commit: true });
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    expect(resolveBaseBranch(repo)).toMatchObject({ branch: "feat/x", source: "head" });
  });

  it("keeps the first answer in Orchid's own state, not the config: a later checkout or remote HEAD does not move it (#89)", () => {
    const repo = repoOn("master", { commit: true });
    mkdirSync(path.join(repo, ".orchid"));
    expect(baseOf(loadConfig(repo))).toBe("master");
    expect(JSON.parse(readFileSync(path.join(repo, BASE_PIN), "utf8"))).toEqual({ branch: "master", source: "head" });
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    remoteWithHead(repo, "develop");
    // An origin/HEAD pointed at a stream's branch is not followed either.
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(baseOf(loadConfig(repo))).toBe("master");
    expect(existsSync(path.join(repo, "orchid.config.json"))).toBe(false);
    // The daemon says so at start, with what to set to follow it.
    expect(baseMoved(repo, projectBase(repo))).toBe(
      'git now names develop (the default branch of origin). Orchid keeps landing work on master, the branch it found first. To land work on develop, set "merge": {"base": "develop"} in orchid.config.json.',
    );
    // Explicit config still wins over the kept answer.
    writeConfig(repo, { merge: { base: "develop" } });
    expect(baseOf(loadConfig(repo))).toBe("develop");
    expect(baseMoved(repo, projectBase(repo))).toBeUndefined();
  });

  it("outside a project (no .orchid folder) nothing is kept: git is read each time", () => {
    const repo = repoOn("trunk", { commit: true });
    expect(baseOf(loadConfig(repo))).toBe("trunk");
    expect(existsSync(path.join(repo, BASE_PIN))).toBe(false);
  });

  it("says which branch work lands on and why", () => {
    expect(describeBase({ branch: "master", source: "head", remote: "origin" })).toBe("Orchid will land work on master (this repository's own branch).");
    expect(describeBase({ branch: "develop", source: "remote", remote: "origin" })).toBe("Orchid will land work on develop (the default branch of origin).");
    expect(describeBase({ branch: "trunk", source: "merge.base", remote: "origin" })).toBe("Orchid will land work on trunk (merge.base in orchid.config.json).");
  });

  it.each([true, false])("reports a config that names a branch the repository lacks, saying exactly what to change (commit: %s)", (commit) => {
    const repo = repoOn("master", { commit });
    writeConfig(repo, { merge: { base: "main" } });
    expect(baseBranchProblem(repo, projectBase(repo))).toBe(
      'merge.base in orchid.config.json names main, but this repository has no branch main; it is on master. To land work on master, set "merge": {"base": "master"} in orchid.config.json, then start Orchid again. Orchid never renames branches.',
    );
    writeConfig(repo, { release: { branch: "main" } });
    expect(baseBranchProblem(repo, projectBase(repo))).toMatch(/^release\.branch in orchid\.config\.json names main, .*set "release": \{"branch": "master"\} in orchid\.config\.json/);
    // A branch that exists only as the remote's copy is no mismatch.
    if (commit) {
      remoteWithHead(repo, "main");
      writeConfig(repo, { merge: { base: "main" } });
      expect(baseBranchProblem(repo, projectBase(repo))).toBeUndefined();
    }
    // Nothing was renamed.
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("master");
  });

  it("reports a detached HEAD with no config and no remote, and says what to do", () => {
    const repo = repoOn("trunk", { commit: true });
    git(repo, "switch", "-q", "--detach");
    // While the reflog still names the first commit's branch, that answers.
    expect(projectBase(repo)).toMatchObject({ branch: "trunk", source: "head" });
    git(repo, "reflog", "expire", "--expire=now", "--all");
    expect(projectBase(repo).source).toBe("none");
    expect(baseBranchProblem(repo, projectBase(repo))).toMatch(/^This repository's HEAD is detached, so Orchid can't tell which branch to land work on\./);
  });

  it("outside a git repository: no problem of its own, and the last resort", () => {
    const dir = tempDir();
    expect(projectBase(dir).source).toBe("none");
    expect(baseBranchProblem(dir, projectBase(dir))).toBeUndefined();
  });
});

describe("orchid init and the base branch (#497)", () => {
  it.each(["master", "trunk", "main"])("says which branch a fresh unborn %s repository lands on, and writes no branch into the config", (branch) => {
    const repo = repoOn(branch, { commit: false });
    const report = initProject({ root: repo, plugin: false, lsp: false });
    expect(report.base).toEqual([`Orchid will land work on ${branch} (this repository's own branch).`]);
    const written = JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8"));
    expect(written.merge?.base).toBeUndefined();
    expect(written.release?.branch).toBeUndefined();
    expect(baseOf(loadConfig(repo))).toBe(branch);
  });

  it("names the remote's default branch, and keeps an existing config as it is while reporting its mismatch", () => {
    const repo = repoOn("master", { commit: true });
    remoteWithHead(repo, "develop");
    expect(initProject({ root: repo, plugin: false, lsp: false }).base).toEqual(["Orchid will land work on develop (the default branch of origin)."]);
    const other = repoOn("master", { commit: true });
    writeConfig(other, { merge: { base: "main" } });
    const report = initProject({ root: other, plugin: false, lsp: false });
    expect(report.base).toEqual([expect.stringContaining('set "merge": {"base": "master"} in orchid.config.json')]);
    expect(JSON.parse(readFileSync(path.join(other, "orchid.config.json"), "utf8"))).toEqual({ merge: { base: "main" } });
  });
});

/**
 * No "main" (or "master") literal stands in for the base branch outside the resolver: every
 * caller reads baseOf. Allowed: uses that are not the base branch, each with its reason.
 */
describe("source guard: the base branch is never a literal (#497)", () => {
  const ALLOWED: Record<string, { count: number; why: string }> = {
    "src/git/base-branch.ts": { count: 1, why: "the resolver's own last resort (UNRESOLVED_BASE)" },
    "src/ledger/state.ts": { count: 1, why: "the main checkout's name in the worktree list" },
    "src/cli/undo.ts": { count: 1, why: '"main" names the main checkout as a worktree' },
    "src/dashboard-page.ts": { count: 1, why: "the HTML <main> element" },
    "src/measure/run.ts": { count: 1, why: "a scratch measurement repository Orchid makes and owns" },
  };
  const root = path.resolve(import.meta.dirname, "../..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  const LITERAL = /(["'`])(main|master)\1/g;

  it("finds each literal only where it is allowed", () => {
    const found: Record<string, number> = {};
    for (const file of files(path.join(root, "src"))) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      // Code only: a comment may name a branch as an example.
      const code = readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l));
      const n = code.reduce((sum, l) => sum + [...l.matchAll(LITERAL)].length, 0);
      if (n) found[rel] = n;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.count])));
  });

  it("no git init names the branch outside the allowed scratch repository", () => {
    for (const file of files(path.join(root, "src"))) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (rel === "src/measure/run.ts") continue;
      expect(readFileSync(file, "utf8"), rel).not.toMatch(/"init",[^)\n]*"(-b|--initial-branch)|git init -b /);
    }
  });
});
