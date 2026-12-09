import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";

/** One rule for a stream's depends_on, in the ledger (#317 class 5). */
describe("stream dependencies", () => {
  function ledger(): Ledger {
    const l = new Ledger(":memory:");
    l.addStream({ id: "a" });
    l.addStream({ id: "b", depends_on: ["a"] });
    l.addStream({ id: "c", depends_on: ["b"] });
    return l;
  }

  it("refuses an unknown stream, naming it", () => {
    const l = ledger();
    expect(() => l.updateStream("a", { depends_on: ["nope"] })).toThrow(/Stream a can't depend on nope: there is no stream nope/);
    expect(() => l.addStream({ id: "d", depends_on: ["nope"] })).toThrow(/nope/);
    expect(l.getStream("d")).toBeUndefined();
  });

  it("refuses a stream depending on itself", () => {
    expect(() => ledger().updateStream("a", { depends_on: ["a"] })).toThrow(/Stream a can't depend on itself/);
  });

  it("refuses a cycle, naming the path", () => {
    const l = ledger();
    expect(() => l.updateStream("a", { depends_on: ["b"] })).toThrow("Stream a can't depend on b: b already depends on a (b → a).");
    expect(() => l.updateStream("a", { depends_on: ["c"] })).toThrow("(c → b → a)");
    expect(l.getStream("a")!.depends_on).toEqual([]);
  });

  it("accepts valid dependencies and an empty list clears them", () => {
    const l = ledger();
    l.addStream({ id: "d" });
    expect(l.updateStream("d", { depends_on: ["a", "c"] }).depends_on).toEqual(["a", "c"]);
    expect(l.updateStream("d", { depends_on: [] }).depends_on).toEqual([]);
  });

  it("only the ledger writes a stream's depends_on", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(name) && !full.includes(`${path.sep}ledger${path.sep}`) && /UPDATE\s+streams|INSERT\s+INTO\s+streams/i.test(readFileSync(full, "utf8"))) hits.push(full);
      }
    };
    walk(path.join(__dirname, "../../src"));
    expect(hits).toEqual([]);
  });
});
