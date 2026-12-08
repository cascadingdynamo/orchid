import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchRoot } from "../../src/git/scratch.js";
import { inReleaseTree, removeReleaseTree, sweepReleaseTrees } from "../../src/release/tree.js";
import { realShell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * Release trees live in Orchid's scratch folder (#239) and link the checkout's node_modules in (a junction on
 * Windows, where CI runs these natively). Removing one must never reach through that link, and the
 * sweep of a killed run's leftovers must touch nothing but a dead run's own folder.
 */

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A pid that is certainly gone: a process that has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

/** Packages to link to: a folder with one file in it. */
function packages(): string {
  const dir = path.join(tempDir(), "node_modules");
  mkdirSync(path.join(dir, "dep"), { recursive: true });
  writeFileSync(path.join(dir, "dep", "index.js"), "module.exports = 42;\n");
  return dir;
}
const intact = (pkgs: string) => expect(readFileSync(path.join(pkgs, "dep", "index.js"), "utf8")).toContain("42");

/** A folder in the scratch folder named `name`, with a wt/node_modules junction to `pkgs` when given. */
function folder(name: string, pkgs?: string): string {
  const dir = path.join(scratchRoot(), name);
  mkdirSync(path.join(dir, "wt"), { recursive: true });
  made.push(dir);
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
    const dead = folder(`orchid-release-${deadPid()}-${suffix()}`, pkgs);
    sweepReleaseTrees(realShell, tempRepo());
    expect(existsSync(dead)).toBe(false);
    intact(pkgs);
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
