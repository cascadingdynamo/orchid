import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deal, flatten, removeDir, runCleanups, tempDir } from "./helpers.js";

describe("runCleanups", () => {
  it("runs every cleanup, last registered first, even when one throws, then throws the first error", async () => {
    const ran: string[] = [];
    const list: (() => void | Promise<void>)[] = [
      () => void ran.push("a"),
      async () => {
        ran.push("b");
        throw new Error("b failed");
      },
      () => {
        ran.push("c");
        throw new Error("c failed");
      },
    ];
    await expect(runCleanups(list)).rejects.toThrow("c failed");
    expect(ran).toEqual(["c", "b", "a"]);
    expect(list).toEqual([]);
  });

  it("resolves when every cleanup succeeds", async () => {
    const ran: number[] = [];
    await runCleanups([() => void ran.push(1), async () => void ran.push(2)]);
    expect(ran).toEqual([2, 1]);
  });
});

describe("removeDir on a tree deeper than a path may be long (round 20)", () => {
  it("flattens a folder copied into itself to two levels, keeping every file, so any OS can remove it", () => {
    const top = tempDir();
    // `cp -r .. docs` on macOS: docs/docs/docs/..., each holding a file. Built with short renames only.
    mkdirSync(path.join(top, "docs"));
    writeFileSync(path.join(top, "docs", "f"), "x");
    for (let i = 0; i < 300; i++) {
      mkdirSync(path.join(top, "n"));
      writeFileSync(path.join(top, "n", "f"), "x");
      renameSync(path.join(top, "docs"), path.join(top, "n", "docs"));
      renameSync(path.join(top, "n"), path.join(top, "docs"));
    }
    flatten(top);
    const depth = (dir: string): number => Math.max(0, ...readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => 1 + depth(path.join(dir, e.name))));
    expect(depth(top)).toBe(1);
    expect(readdirSync(top).length).toBe(301);
    removeDir(top);
    expect(existsSync(top)).toBe(false);
  });
});

describe("deal (round 21)", () => {
  it("deals every item once, round-robin, into slices of at most the size", () => {
    const items = Array.from({ length: 53 }, (_, i) => i);
    const slices = deal(items, 10);
    expect(slices).toHaveLength(6);
    expect(slices.every((s) => s.length <= 10)).toBe(true);
    expect(slices.flat().sort((a, b) => a - b)).toEqual(items);
    expect(slices[0]!.slice(0, 2)).toEqual([0, 6]);
    expect(deal([], 5)).toEqual([[]]);
  });
});
