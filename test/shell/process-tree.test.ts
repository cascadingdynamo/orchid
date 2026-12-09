import { describe, expect, it } from "vitest";
import { descendantsOf, descendantsOfAll, type WinProcess } from "../../src/shell/process-tree.js";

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

  it("takes no child started after the killed one ended, however close: its id may already be another's", () => {
    // 70 started 50 ms after git ended, 71 a second before git started: neither is git's.
    const all = [p(20, 10, 5_000), p(70, 10, 8_050), p(71, 10, 3_000), p(72, 10, 8_000)];
    expect(descendantsOf(all, 10, 4_000, 8_000).sort()).toEqual([20, 72]);
  });

  it("finds, from several killed processes, the children each started before its kill", () => {
    // The second look after the kill: 20 and 40 were killed at 9_000; 25 started under 20 before that, 45 under a reused 40 after.
    const all = [p(25, 20, 8_500), p(26, 25, 8_600), p(45, 40, 9_500), p(20, 1, 9_800)];
    const roots = [
      { pid: 20, startedAt: 5_000, endedAt: 9_000 },
      { pid: 40, startedAt: 7_000, endedAt: 9_000 },
    ];
    // 20 itself, alive under the same id (a reuse, or a kill that failed), is never one of its own descendants.
    expect(descendantsOfAll(all, roots).map((x) => x.pid).sort()).toEqual([25, 26]);
  });

  it("never loops on a cycle of reused ids", () => {
    const all = [p(20, 10, 5_000), p(30, 20, 5_500), p(20, 30, 5_600)];
    expect(descendantsOf(all, 10, 4_000, 8_000).sort()).toEqual([20, 30]);
  });
});
