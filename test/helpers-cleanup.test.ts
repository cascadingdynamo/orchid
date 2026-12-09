import { describe, expect, it } from "vitest";
import { runCleanups, runOwnCleanups } from "./helpers.js";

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

  it("never runs a later test's cleanups from a cleanup that outlived its timeout", async () => {
    const shared: (() => void | Promise<void>)[] = [];
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    shared.push(() => void ran.push("first test, early"));
    shared.push(async () => {
      await gate;
      ran.push("first test, late");
    });
    await expect(runOwnCleanups(shared, 20)).rejects.toThrow(/took longer than/);
    expect(shared).toEqual([]);
    // The next test registers its own cleanup while the first test's slow one is still running.
    let laterRan = false;
    shared.push(() => void (laterRan = true));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual(["first test, late", "first test, early"]);
    expect(laterRan).toBe(false);
    expect(shared).toHaveLength(1);
  });
});
