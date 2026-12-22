import { afterEach, expect, it, vi } from "vitest";
import { testLedger } from "../helpers.js";
import { play, type Fault } from "./review-world.js";

afterEach(() => vi.useRealTimers());

it("GUARD: over random histories a merge is never offered under a review, never held for nothing, and every hold ends by its own advice (#710)", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const faults: Fault[] = [];
  for (let seed = 1; seed <= 250; seed++) faults.push(...play(testLedger(":memory:"), seed));
  const count = (i: string) => faults.filter((f) => f.invariant === i).length;
  expect(faults, `${["I1", "I2", "I3", "I4", "I5", "I6", "over-hold"].map((i) => `${i}: ${count(i)}`).join(", ")} of 250. First: seed ${faults[0]?.seed}: ${faults[0]?.what}`).toEqual([]);
});
