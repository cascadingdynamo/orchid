import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BASE_ENV, BASE_PIN, baseBranchProblem, baseMoved, baseNotice, describeBase, holdBase, keepBase, readKept, releaseHeldBase, resolveBaseBranch } from "../../src/git/base-branch.js";
import { OwnerWatch } from "../../src/authority/watch.js";
import { clearSupervisorLock, writeSupervisorLock } from "../../src/authority/supervised.js";
import { idleState } from "../../src/actors/idle.js";
import { loadConfig, projectBase } from "../../src/config.js";
import { baseOf } from "../../src/streams/landed.js";
import { initProject } from "../../src/init.js";
import { git, tempDir, testProject } from "../helpers.js";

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

/** The ways the reflog gives no evidence of the main line, each with master and feat/x (checked out). */
const NO_EVIDENCE: Record<string, () => string> = {
  "expired reflogs": () => {
    const repo = repoOn("master", { commit: true });
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    return repo;
  },
  "an orphan branch with a first commit of its own (gh-pages)": () => {
    const repo = repoOn("master", { commit: true });
    git(repo, "switch", "-q", "--orphan", "gh-pages");
    git(repo, "commit", "-q", "--allow-empty", "-m", "pages");
    git(repo, "switch", "-q", "-c", "feat/x", "master");
    return repo;
  },
  "a clone with no origin/HEAD": () => {
    const from = repoOn("master", { commit: true });
    const repo = path.join(tempDir(), "clone");
    execFileSync("git", [...PINNED, "clone", "-q", from, repo]);
    git(repo, "remote", "set-head", "origin", "-d");
    git(repo, "switch", "-q", "-c", "feat/x");
    return repo;
  },
  "reflogs turned off": () => {
    const repo = path.join(tempDir(), "repo");
    execFileSync("git", [...PINNED, "-c", "init.defaultBranch=master", "-c", "core.logAllRefUpdates=false", "init", "-q", repo]);
    git(repo, "config", "core.logAllRefUpdates", "false");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "switch", "-q", "-c", "feat/x");
    return repo;
  },
};

describe("the base branch resolver (#497)", () => {
  const cases = ["main", "master", "trunk"].flatMap((branch) => [true, false].map((commit) => ({ branch, commit })));

  it.each(cases)("a fresh repository on $branch (commit: $commit) lands on $branch, with no config and no remote", ({ branch, commit }) => {
    const repo = repoOn(branch, { commit });
    expect(resolveBaseBranch(repo)).toEqual({ branch, source: commit ? "only-branch" : "unborn", remote: "origin" });
    expect(baseOf(loadConfig(repo))).toBe(branch);
    // Releases keep their old default where main exists, else take the base.
    expect(loadConfig(repo).release.branch).toBe(branch);
    expect(baseBranchProblem(repo, projectBase(repo))).toBeUndefined();
  });

  it.each(cases)("a repository on $branch (commit: $commit) with a remote whose default is develop lands on develop", ({ branch, commit }) => {
    const repo = repoOn(branch, { commit });
    remoteWithHead(repo, "develop");
    expect(resolveBaseBranch(repo)).toEqual({ branch: "develop", source: "remote", remote: "origin" });
    expect(baseOf(loadConfig(repo))).toBe("develop");
    expect(loadConfig(repo).release.branch).toBe(branch === "main" && commit ? "main" : "develop");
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

  it("explicit config wins: merge.base over release.branch over the remote and HEAD; an explicit merge.base does not move releases", () => {
    const repo = repoOn("main", { commit: true });
    git(repo, "branch", "trunk");
    remoteWithHead(repo, "develop");
    writeConfig(repo, { merge: { base: "trunk" }, release: { branch: "stable" } });
    expect(projectBase(repo)).toMatchObject({ branch: "trunk", source: "merge.base" });
    expect(baseOf(loadConfig(repo))).toBe("trunk");
    expect(loadConfig(repo).release.branch).toBe("stable");
    writeConfig(repo, { release: { branch: "stable" } });
    expect(projectBase(repo)).toMatchObject({ branch: "stable", source: "release.branch" });
    expect(baseOf(loadConfig(repo))).toBe("stable");
    writeConfig(repo, { merge: { base: "trunk" } });
    // As before #497: releases stay on main while main exists.
    expect(loadConfig(repo).release.branch).toBe("main");
    const noMain = repoOn("master", { commit: true });
    writeConfig(noMain, { merge: { base: "master" } });
    expect(loadConfig(noMain).release.branch).toBe("master");
  });

  it.each(["master", "trunk"])("a main checkout on %s switched to a feature branch still lands on %s, the branch of the first commit", (branch) => {
    const repo = repoOn(branch, { commit: true });
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: x");
    expect(resolveBaseBranch(repo)).toMatchObject({ branch, source: "first-commit" });
  });

  it("with no evidence of the main line it is unsure: a problem listing the branches, the usual names first, never kept", () => {
    const repo = repoOn("trunk", { commit: true });
    git(repo, "branch", "zeta");
    git(repo, "switch", "-q", "-c", "feat/x");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    const b = resolveBaseBranch(repo);
    expect(b).toMatchObject({ source: "unsure", on: "feat/x", candidates: ["trunk", "feat/x", "zeta"] });
    const problem = baseBranchProblem(repo, b);
    expect(problem).toBe(`Orchid can't tell which branch is this repository's main line, so it won't land work here yet. Its branches: trunk, feat/x (checked out), zeta. Name the one work lands on in orchid.config.json as "merge": {"base": "<branch>"}, then start Orchid again.`);
    expect(problem).not.toMatch(/"base": "feat/);
    expect(baseNotice(b)).toBeUndefined();
    mkdirSync(path.join(repo, ".orchid"));
    expect(keepBase(repo, b)).toBe(false);
    expect(existsSync(path.join(repo, BASE_PIN))).toBe(false);
  });

  it.each(Object.keys(NO_EVIDENCE))("%s: unsure, a problem naming master first and feat/x as checked out, with no feature-branch suggestion", (name) => {
    const repo = NO_EVIDENCE[name]!();
    const b = resolveBaseBranch(repo);
    expect(b.source).toBe("unsure");
    const problem = baseBranchProblem(repo, b);
    expect(problem).toMatch(/^Orchid can't tell which branch is this repository's main line, so it won't land work here yet\. Its branches: master, feat\/x \(checked out\)/);
    expect(problem).not.toMatch(/"base": "feat/);
  });

  it("an existing project that landed on main keeps main after the upgrade, and is told once how to switch", () => {
    const repo = repoOn("main", { commit: true });
    remoteWithHead(repo, "develop");
    mkdirSync(path.join(repo, ".orchid"));
    writeFileSync(path.join(repo, ".orchid", "orchid.db"), "");
    const b = projectBase(repo);
    expect(b).toMatchObject({ branch: "main", source: "kept-main", git: "develop" });
    expect(baseOf(loadConfig(repo))).toBe("main");
    expect(baseNotice(b)).toBe('Orchid keeps landing work on main, as it did before; git names develop as this repository\'s main line. To land work on develop, set "merge": {"base": "develop"} in orchid.config.json.');
    // Kept at start, so the notice is said once.
    expect(keepBase(repo, b)).toBe(true);
    expect(projectBase(repo)).toMatchObject({ branch: "main", source: "kept-main" });
    expect(baseNotice(projectBase(repo))).toBeUndefined();
  });

  it.each(["main", "s1"])("an existing project with no evidence of its main line keeps main with %s checked out: no problem, one notice (#497)", (on) => {
    const repo = repoOn("main", { commit: true });
    git(repo, "branch", "s1");
    git(repo, "branch", "s2");
    git(repo, "switch", "-q", on);
    git(repo, "reflog", "expire", "--expire=now", "--all");
    mkdirSync(path.join(repo, ".orchid"));
    writeFileSync(path.join(repo, ".orchid", "orchid.db"), "");
    const b = projectBase(repo);
    expect(b).toMatchObject({ branch: "main", source: "kept-main" });
    expect(baseBranchProblem(repo, b)).toBeUndefined();
    expect(baseNotice(b)).toBe('Orchid keeps landing work on main, as it did before; git can\'t tell which branch is this repository\'s main line. To land work on another branch, set "merge": {"base": "<branch>"} in orchid.config.json.');
    expect(keepBase(repo, b)).toBe(true);
    expect(baseNotice(projectBase(repo))).toBeUndefined();
    expect(baseOf(loadConfig(repo))).toBe("main");
  });

  it("loadConfig writes nothing; the kept answer is written only when asked (daemon start, init), then read instead of git", () => {
    const repo = repoOn("master", { commit: true });
    mkdirSync(path.join(repo, ".orchid"));
    expect(baseOf(loadConfig(repo))).toBe("master");
    expect(existsSync(path.join(repo, BASE_PIN))).toBe(false);
    expect(keepBase(repo, projectBase(repo))).toBe(true);
    expect(readFileSync(path.join(repo, BASE_PIN), "utf8")).toBe('{"branch":"master","source":"only-branch"}\n');
    remoteWithHead(repo, "develop");
    expect(baseOf(loadConfig(repo))).toBe("master");
    expect(existsSync(path.join(repo, "orchid.config.json"))).toBe(false);
    // The daemon says so at start, with what to set to follow it.
    expect(baseMoved(repo, projectBase(repo))).toBe(
      'git now names develop (the default branch of origin). Orchid keeps landing work on master, the branch it found first. To land work on develop, set "merge": {"base": "develop"} in orchid.config.json.',
    );
    writeConfig(repo, { merge: { base: "develop" } });
    expect(baseOf(loadConfig(repo))).toBe("develop");
    expect(baseMoved(repo, projectBase(repo))).toBeUndefined();
  });

  it("says which branch work lands on and why", () => {
    expect(describeBase({ branch: "master", source: "unborn", remote: "origin" })).toBe("Orchid will land work on master (the branch this new repository is on).");
    expect(describeBase({ branch: "master", source: "first-commit", remote: "origin" })).toBe("Orchid will land work on master (the branch this repository's first commit was made on).");
    expect(describeBase({ branch: "develop", source: "remote", remote: "origin" })).toBe("Orchid will land work on develop (the default branch of origin).");
    expect(describeBase({ branch: "trunk", source: "merge.base", remote: "origin" })).toBe("Orchid will land work on trunk (merge.base in orchid.config.json).");
  });

  it.each([true, false])("reports a config that names a branch the repository lacks, saying exactly what to change (commit: %s)", (commit) => {
    const repo = repoOn("master", { commit });
    writeConfig(repo, { merge: { base: "main" } });
    expect(baseBranchProblem(repo, projectBase(repo))).toBe(
      'merge.base in orchid.config.json names main, but this repository has no branch main; it is on master. If main is on origin, fetch it first (git fetch origin). To land work on master, set "merge": {"base": "master"} in orchid.config.json, then start Orchid again. Orchid never renames branches.',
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

  it("reports a detached HEAD with no evidence, and says what to do", () => {
    const repo = repoOn("trunk", { commit: true });
    git(repo, "switch", "-q", "--detach");
    // While the reflog still names the first commit's branch, that answers.
    expect(projectBase(repo)).toMatchObject({ branch: "trunk", source: "first-commit" });
    git(repo, "branch", "other");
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

describe("while a supervisor runs, the base is the daemon's (#497, #89)", () => {
  it("held and passed to sessions: moving origin/HEAD and deleting the kept file moves nothing, and the watch puts it back with one alert", () => {
    const repo = repoOn("main", { commit: true });
    remoteWithHead(repo, "main");
    git(repo, "push", "-q", "origin", "main:refs/heads/s1");
    git(repo, "fetch", "-q", "origin");
    const p = testProject(repo);
    try {
      const base = projectBase(repo);
      expect(keepBase(repo, base)).toBe(true);
      holdBase(repo, base.branch);
      const watch = new OwnerWatch(p.ledger, repo, { remote: "origin", base: base.branch });
      watch.start();
      try {
        // An agent: point origin/HEAD at its stream and delete the kept answer.
        git(repo, "remote", "set-head", "origin", "s1");
        rmSync(path.join(repo, BASE_PIN));
        // The daemon's own reads, and a session's hook (passed ORCHID_BASE), still land on main.
        expect(baseOf(loadConfig(repo))).toBe("main");
        const session = { [BASE_ENV]: "main", ORCHID_ROOT: repo };
        releaseHeldBase(repo);
        expect(resolveBaseBranch(repo, {}, session)).toMatchObject({ branch: "main", source: "daemon" });
        holdBase(repo, base.branch);
        const found = watch.check();
        expect(found.map((f) => f.what)).toEqual([".orchid/base-branch.json (the base branch Orchid lands work on) deleted"]);
        expect(readKept(repo)).toEqual({ branch: "main", source: "remote" });
        expect(watch.check()).toEqual([]);
      } finally {
        watch.stop();
      }
    } finally {
      releaseHeldBase(repo);
      p.close();
    }
  });
});

describe("orchid init and the base branch (#497)", () => {
  it.each(["master", "trunk", "main"])("says which branch a fresh unborn %s repository lands on, keeps it in Orchid's state, and writes no branch into the config", (branch) => {
    const repo = repoOn(branch, { commit: false });
    const report = initProject({ root: repo, plugin: false, lsp: false });
    expect(report.base).toEqual([`Orchid will land work on ${branch} (the branch this new repository is on).`]);
    const written = JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8"));
    expect(written.merge?.base).toBeUndefined();
    expect(written.release?.branch).toBeUndefined();
    expect(readKept(repo)).toEqual({ branch, source: "unborn" });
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

  it("asks when it can't tell, with the same problem the daemon stops on, and keeps nothing", () => {
    const repo = NO_EVIDENCE["expired reflogs"]!();
    const report = initProject({ root: repo, plugin: false, lsp: false });
    expect(report.base).toEqual([baseBranchProblem(repo, projectBase(repo))]);
    expect(report.base[0]).toMatch(/Its branches: master, feat\/x \(checked out\)/);
    expect(readKept(repo)).toBeUndefined();
  });

  it("while a supervisor runs, init keeps nothing (no forgery alert, no Idle), and the next start keeps the answer", () => {
    const repo = repoOn("master", { commit: true });
    initProject({ root: repo, plugin: false, lsp: false });
    rmSync(path.join(repo, BASE_PIN));
    const p = testProject(repo);
    try {
      writeSupervisorLock(p.paths.dir, { discord: false });
      const watch = new OwnerWatch(p.ledger, repo, { remote: "origin", base: "master" });
      watch.start();
      try {
        const report = initProject({ root: repo, plugin: false, lsp: false });
        expect(report.base).toEqual(["Orchid will land work on master (this repository's only branch).", "Orchid is running here, so this takes effect when it restarts."]);
        expect(readKept(repo)).toBeUndefined();
        expect(watch.check()).toEqual([]);
        expect(idleState(p.ledger)).toBeUndefined();
      } finally {
        watch.stop();
        clearSupervisorLock(p.paths.dir);
      }
      // The next start (as the daemon does at start) keeps it.
      expect(keepBase(repo, projectBase(repo))).toBe(true);
      expect(readKept(repo)).toEqual({ branch: "master", source: "only-branch" });
    } finally {
      p.close();
    }
  });
});

/**
 * No "main" (or "master") literal stands in for the base branch outside the resolver: every
 * caller reads baseOf. Allowed: uses that are not the base branch, each with its reason.
 */
describe("source guard: the base branch is never a literal (#497)", () => {
  const ALLOWED: Record<string, { count: number; why: string }> = {
    "src/git/base-branch.ts": { count: 3, why: "the resolver's own last resort (UNRESOLVED_BASE), and the usual main-line names it lists first when it asks" },
    "src/ledger/state.ts": { count: 1, why: "the main checkout's name in the worktree list" },
    "src/cli/undo.ts": { count: 1, why: '"main" names the main checkout as a worktree' },
    "src/dashboard-page.ts": { count: 1, why: "the HTML <main> element" },
    "src/measure/run.ts": { count: 1, why: "a scratch measurement repository Orchid makes and owns" },
    "src/update/update.ts": { count: 2, why: "Orchid's own install repository follows its origin/main, not a project's base" },
  };
  const root = path.resolve(import.meta.dirname, "../..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  // A bare name ("main"), a full ref (refs/heads/main), or a remote's copy (origin/main, ${remote}/master).
  const LITERAL = /(["'`])(main|master)\1|refs\/heads\/(main|master)\b|[\w}]\/(main|master)["'`]/g;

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
