import { describe, expect, it } from "vitest";
import { runCleanups } from "./helpers.js";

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
