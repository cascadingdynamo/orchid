import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchRoot } from "../../src/git/scratch.js";
import { inReleaseTree, removeReleaseTree, sweepReleaseTrees } from "../../src/release/tree.js";
import { realShell } from "../../src/update/update.js";
import { git, NO_SUCH_PID, tempDir, tempRepo, writeGitFile } from "../helpers.js";

/**
 * Release trees live in Orchid's scratch folder (#239) and link the checkout's node_modules in (a junction on
 * Windows, where CI runs these natively). Removing one must never reach through that link, and the
 * sweep of a killed run's leftovers must touch nothing but a dead run's own folder.
 */

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A pid that is certainly gone (test/helpers.ts). */
const deadPid = () => NO_SUCH_PID;

/** Packages to link to: a folder with one file in it. */
function packages(): string {
  const dir = path.join(tempDir(), "node_modules");
  mkdirSync(path.join(dir, "dep"), { recursive: true });
  writeFileSync(path.join(dir, "dep", "index.js"), "module.exports = 42;\n");
  return dir;
}
const intact = (pkgs: string) => expect(readFileSync(path.join(pkgs, "dep", "index.js"), "utf8")).toContain("42");

/**
 * A folder in the scratch folder named `name`. With `repo`, its wt is a worktree of that repository,
 * as a release makes it; without, a plain folder. A wt/node_modules junction to `pkgs` when given.
 */
function folder(name: string, pkgs?: string, repo?: string): string {
  const dir = path.join(scratchRoot(), name);
  made.push(dir);
  if (repo) git(repo, "worktree", "add", "-q", "--detach", path.join(dir, "wt"), "HEAD");
  else mkdirSync(path.join(dir, "wt"), { recursive: true });
  if (pkgs) symlinkSync(pkgs, path.join(dir, "wt", "node_modules"), "junction");
  return dir;
}
const suffix = () => Math.random().toString(36).slice(2, 8).padEnd(6, "x");

describe("removing a release tree", () => {
  it("removes the folder and leaves the linked packages intact", () => {
    const pkgs = packages();
    const dir = folder(`orchid-release-${deadPid()}-${suffix()}`, pkgs);
    writeFileSync(path.join(dir, "wt", "file.txt"), "x");
    removeReleaseTree(dir);
    expect(existsSync(dir)).toBe(false);
    intact(pkgs);
  });

  it("leaves the linked packages intact when the run's own tree is removed, also when the run throws", () => {
    const root = tempRepo();
    const pkgs = packages();
    let parent = "";
    const link = (dir: string) => {
      parent = path.dirname(dir);
      symlinkSync(pkgs, path.join(dir, "node_modules"), "junction");
      return [];
    };
    inReleaseTree({ shell: realShell, root, from: "HEAD", write: link }, () => undefined);
    expect(path.basename(parent)).toMatch(new RegExp(`^orchid-release-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(path.dirname(parent)).toBe(scratchRoot());
    expect(existsSync(parent)).toBe(false);
    intact(pkgs);
    expect(() =>
      inReleaseTree({ shell: realShell, root, from: "HEAD", write: link }, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(parent)).toBe(false);
    intact(pkgs);
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });
});

describe("sweeping release trees left by killed runs", () => {
  it("removes a dead run's tree without reaching through its packages link", () => {
    const pkgs = packages();
    const repo = tempRepo();
    const dead = folder(`orchid-release-${deadPid()}-${suffix()}`, pkgs, repo);
    sweepReleaseTrees(realShell, repo);
    expect(existsSync(dead)).toBe(false);
    intact(pkgs);
    expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("removes a dead run's tree whose worktree record was already pruned", () => {
    const repo = tempRepo();
    const dead = folder(`orchid-release-${deadPid()}-${suffix()}`, undefined, repo);
    rmSync(path.join(repo, ".git", "worktrees"), { recursive: true, force: true });
    sweepReleaseTrees(realShell, repo);
    expect(existsSync(dead)).toBe(false);
  });

  // #292: every release on the machine sweeps the one scratch folder. Another repository's dead tree
  // (another project's, or another test's, made a moment ago) is not this run's to remove: removing
  // it under a `git worktree add` in progress failed that with "not a git repository".
  it("leaves another repository's dead tree alone", () => {
    const other = tempRepo();
    const theirs = folder(`orchid-release-${deadPid()}-${suffix()}`, packages(), other);
    sweepReleaseTrees(realShell, tempRepo());
    expect(existsSync(path.join(theirs, "wt", ".git"))).toBe(true);
    expect(git(path.join(theirs, "wt"), "rev-parse", "HEAD")).toBe(git(other, "rev-parse", "HEAD"));
    // Its own repository's next release clears it.
    sweepReleaseTrees(realShell, other);
    expect(existsSync(theirs)).toBe(false);
  });

  it("leaves a dead run's folder alone while its tree is not there yet", () => {
    const making = folder(`orchid-release-${deadPid()}-${suffix()}`);
    sweepReleaseTrees(realShell, tempRepo());
    expect(existsSync(path.join(making, "wt"))).toBe(true);
  });

  // #303 review: a run killed before its `git worktree add` made anything leaves an empty folder;
  // once it is an hour old no add can still be under way, so it goes.
  it("removes a dead run's folder with nothing in it once it is over an hour old, not before", () => {
    const old = new Date(Date.now() - 61 * 60 * 1000);
    const aged = path.join(scratchRoot(), `orchid-release-${deadPid()}-${suffix()}`);
    const young = path.join(scratchRoot(), `orchid-release-${deadPid()}-${suffix()}`);
    for (const d of [aged, young]) {
      mkdirSync(d);
      made.push(d);
    }
    utimesSync(aged, old, old);
    const alive = path.join(scratchRoot(), `orchid-release-${process.pid}-${suffix()}`);
    mkdirSync(alive);
    made.push(alive);
    utimesSync(alive, old, old);
    sweepReleaseTrees(realShell, tempRepo());
    expect(existsSync(aged)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(alive)).toBe(true);
  });

  it.runIf(process.platform !== "win32")("never follows a link in the scratch folder named like a release tree", () => {
    const repo = tempRepo();
    // A real tree of this repository, elsewhere, reached through a link of the release shape.
    const elsewhere = path.join(tempDir(), "victim");
    git(repo, "worktree", "add", "-q", "--detach", path.join(elsewhere, "wt"), "HEAD");
    const link = path.join(scratchRoot(), `orchid-release-${deadPid()}-${suffix()}`);
    symlinkSync(elsewhere, link);
    made.push(link);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const empty = path.join(tempDir(), "empty");
    mkdirSync(empty);
    const emptyLink = path.join(scratchRoot(), `orchid-release-${deadPid()}-${suffix()}`);
    symlinkSync(empty, emptyLink);
    made.push(emptyLink);
    utimesSync(empty, old, old);
    sweepReleaseTrees(realShell, repo);
    expect(existsSync(path.join(elsewhere, "wt", ".git"))).toBe(true);
    expect(existsSync(empty)).toBe(true);
  });

  // A pruned record is compared where it really leads: a tree made through a linked path to the
  // repository (macOS's /var is /private/var) is still this repository's.
  it.runIf(process.platform !== "win32")("knows its own tree whose pruned record was written through a link", () => {
    const repo = tempRepo();
    const via = path.join(tempDir(), "via");
    symlinkSync(path.dirname(repo), via);
    const dead = folder(`orchid-release-${deadPid()}-${suffix()}`, undefined, repo);
    const id = readFileSync(path.join(dead, "wt", ".git"), "utf8").trim().split("/").pop()!;
    writeGitFile(path.join(dead, "wt", ".git"), `gitdir: ${path.join(via, path.basename(repo), ".git", "worktrees", id)}\n`);
    rmSync(path.join(repo, ".git", "worktrees"), { recursive: true, force: true });
    sweepReleaseTrees(realShell, repo);
    expect(existsSync(dead)).toBe(false);
  });

  it("keeps a live run's tree", () => {
    const live = folder(`orchid-release-${process.pid}-${suffix()}`, packages());
    sweepReleaseTrees(realShell, tempRepo());
    expect(existsSync(path.join(live, "wt"))).toBe(true);
  });

  it("never touches a folder of another shape, whatever its pid file or age says", () => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    // The old shape with no pid, young and old; the old shape naming a dead pid; near misses.
    const young = folder(`orchid-release-${suffix()}`);
    const aged = folder(`orchid-release-${suffix()}`);
    utimesSync(aged, old, old);
    const withPid = folder(`orchid-release-${suffix()}`);
    writeFileSync(path.join(withPid, "pid"), String(deadPid()));
    const others = [`orchid-release-${deadPid()}-${suffix()}x`, `orchid-release-${deadPid()}`, `orchid-release-x${deadPid()}-${suffix()}`, `other-${deadPid()}-${suffix()}`].map((n) => folder(n));
    sweepReleaseTrees(realShell, tempRepo());
    for (const dir of [young, aged, withPid, ...others]) expect(existsSync(path.join(dir, "wt"))).toBe(true);
  });
});
