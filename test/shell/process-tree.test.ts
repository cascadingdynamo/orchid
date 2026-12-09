import { describe, expect, it } from "vitest";
import { descendantsOf, type WinProcess } from "../../src/shell/process-tree.js";

/**
 * What a killed git left running, on Windows (#382 Windows CI): found by parent process id, since a
 * dead parent's children are not reparented there. A reused id must never match.
 */
describe("descendantsOf (Windows)", () => {
  const p = (pid: number, parent: number, started: number): WinProcess => ({ pid, parent, started });

  it("finds the killed process's children started while it ran, and all of theirs", () => {
    const all = [p(10, 1, 0), p(20, 10, 5_000), p(30, 20, 6_000), p(31, 30, 60_000), p(40, 10, 7_000), p(99, 2, 5_000)];
    expect(descendantsOf(all, 10, 4_000, 8_000).sort()).toEqual([20, 30, 31, 40]);
  });

  it("ignores a process whose parent id is a reuse: started before the killed one, or after it died", () => {
    // 50 ran under an earlier process with the same id; 60 under a later one, after git died (and 61 under it).
    const all = [p(50, 10, 1_000), p(20, 10, 5_000), p(60, 10, 20_000), p(61, 60, 21_000)];
    expect(descendantsOf(all, 10, 4_000, 8_000)).toEqual([20]);
  });

  it("never loops on a cycle of reused ids", () => {
    const all = [p(20, 10, 5_000), p(30, 20, 5_500), p(20, 30, 5_600)];
    expect(descendantsOf(all, 10, 4_000, 8_000).sort()).toEqual([20, 30]);
  });
});
