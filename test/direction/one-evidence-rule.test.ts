import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { admissionFor, FROZEN_AFTER_ADMISSION, type AdmissionFacts } from "../../src/direction/serves.js";
import { Ledger } from "../../src/ledger/ledger.js";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const RULE = "direction/evidence.ts";
const text = (f: string) => readFileSync(path.join(SRC, f), "utf8");

/** The body of function `name` in `source`, from its signature to the next top-level declaration. */
function body(source: string, name: string): string {
  const start = source.search(new RegExp(`function ${name}\\(`));
  expect(start, name).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + 1);
  const end = rest.search(/\n(?:export )?(?:function|const|interface|type) /);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("one rule decides what proves a failure (#317 class 5, #314)", () => {
  it("defines the rule only in src/direction/evidence.ts: no second proof rule anywhere", () => {
    // The two rules #314 found (serves.ts bugProof and provesFailure) are gone; nothing else defines one.
    const second = files(SRC).filter((f) => rel(f) !== RULE && /\bfunction\s+(whyNotEvidence|failureEvidence)\b|\b(provesFailure|bugProof)\b/.test(readFileSync(f, "utf8")));
    expect(second.map(rel)).toEqual([]);
  });

  it("has admission and bug proof call the rule, and read no run as proof themselves", () => {
    const serves = text("direction/serves.ts");
    for (const fn of ["judgeServes", "admissionFor"]) expect(body(serves, fn), fn).toMatch(/\bfailureEvidence\(/);
    // Reading a run's exit code, its hits or its flakiness here would be a second rule.
    expect(serves).not.toMatch(/\bgetRun\(|\bbugHits\(|\bisFlaky\(|\bexit_code\b|\.clean\b/);
  });

  it("lets only Orchid's own forge read mark a run as forge CI: the mark is written by ci sync alone and read by the rule alone", () => {
    const readers = files(SRC).filter((f) => rel(f) !== RULE && /run\.forge:/.test(readFileSync(f, "utf8")));
    expect(readers.map(rel)).toEqual([]);
    const markers = files(SRC).filter((f) => rel(f) !== RULE && /\bmarkForgeRun\(/.test(readFileSync(f, "utf8")));
    expect(markers.map(rel)).toEqual(["cli/app.ts"]);
    const app = text("cli/app.ts");
    const calls = [...app.matchAll(/\bmarkForgeRun\(/g)];
    expect(calls).toHaveLength(1);
    // ...inside `orchid ci sync`, after it asked the forge.
    const ciSync = app.slice(app.indexOf('.command("sync")'), app.indexOf('.command("reuse")'));
    expect(ciSync).toMatch(/checkRuns\(sha\)[\s\S]*markForgeRun\(/);
  });
});

describe("what admission read is decided before it and frozen after it (#286 D2, #317)", () => {
  it("lists every fact admissionFor reads about the admitted task as frozen after admission", () => {
    // At run time: every key admissionFor reads from the facts it is given.
    const read = new Set<string>();
    const facts = new Proxy({ kind: "normal", serves: { kind: "bug", ref: "run:1" }, parent: "P1" } as AdmissionFacts, {
      get(target, key) {
        read.add(String(key));
        return Reflect.get(target, key);
      },
    });
    const ledger = new Ledger(":memory:");
    try {
      admissionFor(ledger, { root: "/nonexistent", config: DEFAULT_CONFIG }, facts);
    } finally {
      ledger.close();
    }
    expect(read.size).toBeGreaterThan(0);
    for (const key of read) expect(FROZEN_AFTER_ADMISSION as readonly string[], key).toContain(key);
    // In the source: every `facts.<name>` the function names, on any path.
    const named = [...body(text("direction/serves.ts"), "admissionFor").matchAll(/\bfacts\.(\w+)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const key of named) expect(FROZEN_AFTER_ADMISSION as readonly string[], key).toContain(key);
    // ...and nothing else about the task reaches it: it takes the facts, not the task's id.
    expect(text("direction/serves.ts")).toMatch(/function admissionFor\(ledger: Ledger, ctx: EvidenceContext, facts: AdmissionFacts\)/);
  });
});
