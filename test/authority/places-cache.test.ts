import { appendFileSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insidePlaces, projectPlaces, worktreeLists, worktreeListStamp } from "../../src/authority/places.js";
import { forgetStampCaches } from "../../src/fs/stamp-cache.js";
import { addWorktree, git, tempDir, tempRepo } from "../helpers.js";

/**
 * The places the daemon acts in for an agent are a gate (#324; #317 class 3): the worktree list
 * behind them is kept only while every file it is read from is unchanged, never on a timer. Each
 * test moves the clock ahead so the answer is kept (a stamp is trusted two seconds after its newest
 * time), then changes what an agent could change on disk, and the next answer must change.
 */
function clockAhead(): void {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now() + 60_000);
}

/** Wait past the filesystem's timestamp tick, so the next write lands in a later one. */
function nextTick(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

afterEach(() => {
  vi.useRealTimers();
  forgetStampCaches();
});

describe("the project's places are kept only while git's worktree records are unchanged (#324)", () => {
  it("keeps the listing, and sees a worktree added and one removed at the next ask", () => {
    const repo = tempRepo();
    const a = addWorktree(repo, "a");
    clockAhead();
    expect(projectPlaces(repo)).toContain(a);
    expect(worktreeLists.size).toBe(1);
    expect(projectPlaces(repo)).toContain(a);
    nextTick();
    const b = addWorktree(repo, "b");
    expect(projectPlaces(repo)).toContain(b);
    nextTick();
    git(repo, "worktree", "remove", "--force", a);
    const after = projectPlaces(repo);
    expect(after).not.toContain(a);
    expect(insidePlaces(b, after)).toBe(true);
  });

  it("sees a worktree's gitdir file rewritten to the same size with its old mtime put back", () => {
    const repo = tempRepo();
    const a = addWorktree(repo, "a");
    const gitdirFile = path.join(repo, ".git", "worktrees", "a", "gitdir");
    const before = readFileSync(gitdirFile, "utf8");
    // A place outside the project, its record the same size as the real one where the lengths allow.
    const base = tempDir();
    const forged = path.join(base, "x".repeat(Math.max(1, before.length - 1 - base.length - "/.git".length - 1)), ".git");
    clockAhead();
    expect(projectPlaces(repo)).toContain(a);
    expect(worktreeLists.size).toBe(1);
    const { mtime } = statSync(gitdirFile);
    nextTick();
    // Rewritten in place (same inode), the mtime put back: only the ctime tells.
    writeFileSync(gitdirFile, `${forged}\n`);
    utimesSync(gitdirFile, mtime, mtime);
    expect(statSync(gitdirFile).size).toBe(Buffer.byteLength(before));
    expect(projectPlaces(repo)).not.toContain(a);
  });

  it("keeps nothing when the repository's config includes other files", () => {
    const repo = tempRepo();
    addWorktree(repo, "a");
    appendFileSync(path.join(repo, ".git", "config"), "[include]\n\tpath = other.conf\n");
    clockAhead();
    expect(worktreeListStamp(repo)).toBeUndefined();
    projectPlaces(repo);
    expect(worktreeLists.size).toBe(0);
  });

  it("keeps nothing for a folder that is not a repository, and lists one made there", () => {
    const dir = tempDir();
    clockAhead();
    expect(projectPlaces(dir)).toEqual([dir]);
    expect(worktreeLists.size).toBe(0);
    git(dir, "init", "-q");
    expect(projectPlaces(dir)).toEqual([dir, dir]);
  });
});
