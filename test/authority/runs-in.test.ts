import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runsIn } from "../../src/authority/index.js";
import { addWorktree, tempRepo } from "../helpers.js";

/**
 * runsIn pins a blind reviewer's commands to the worktree it had when it was bound
 * (src/streams/blind-review.ts). It must not match a sibling whose name starts the same, and it
 * follows links and `..` to where they lead, never comparing paths as text.
 */
describe("runsIn: a call runs inside the checkout at a worktree", () => {
  const places = () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt");
    const wt2 = addWorktree(repo, "wt2");
    mkdirSync(path.join(wt, "src"), { recursive: true });
    return { repo, wt, wt2 };
  };

  it("matches the worktree and folders inside it, never a sibling named wt2", () => {
    const { repo, wt, wt2 } = places();
    expect(runsIn(wt, wt)).toBe(true);
    expect(runsIn(path.join(wt, "src"), wt)).toBe(true);
    expect(runsIn(wt2, wt)).toBe(false);
    expect(runsIn(wt, wt2)).toBe(false);
    expect(runsIn(repo, wt)).toBe(false);
    // No place, or no worktree recorded, matches nothing.
    expect(runsIn(undefined, wt)).toBe(false);
    expect(runsIn(wt, null)).toBe(false);
    expect(runsIn(path.join(wt, "missing"), wt)).toBe(false);
  });

  it("follows a symlink to where it leads", () => {
    const { wt, wt2 } = places();
    // A link into the reviewer's worktree is the reviewer's worktree (the call really runs there).
    const into = path.join(wt2, "to-reviewer");
    symlinkSync(wt, into);
    expect(runsIn(into, wt)).toBe(true);
    expect(runsIn(into, wt2)).toBe(false);
    // A link named like the reviewer's worktree, leading to the worker's, is the worker's.
    const lookalike = path.join(path.dirname(wt), "wt-link");
    symlinkSync(wt2, lookalike);
    expect(runsIn(wt2, lookalike)).toBe(true);
    expect(runsIn(lookalike, wt)).toBe(false);
  });

  it("reads `..` as the OS does, not as text", () => {
    const { wt, wt2 } = places();
    expect(runsIn(path.join(wt2, "..", "wt"), wt)).toBe(true);
    expect(runsIn(`${wt}${path.sep}..${path.sep}wt2`, wt)).toBe(false);
    expect(runsIn(wt, `${wt2}${path.sep}..${path.sep}wt`)).toBe(true);
    expect(runsIn(path.join(wt, "src", ".."), wt)).toBe(true);
  });
});
