import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/**
 * One rule in several places (#317, class 5): every Claude session Orchid starts, the orchestrator's
 * and each worker's, gets its options from one builder, so a feature wired into one is wired into all.
 */
describe("one way to start a session (#317)", () => {
  it("starts every session with the options sessionStartOptions builds", () => {
    const calls = files(SRC).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\brunner\.start\(\s*([A-Za-z_$][\w$]*)?/g)].map((m) => ({ file: rel(f), builder: m[1] })));
    // The orchestrator's start and the worker pool's: the guard is not vacuous.
    expect(calls.map((c) => c.file).sort()).toEqual(["supervisor/supervisor.ts", "supervisor/workers.ts"]);
    expect(calls.filter((c) => c.builder !== "sessionStartOptions")).toEqual([]);
  });

  it("builds every supervisor sandbox plan from sandboxInput, so each sees the loaded plugins", () => {
    // One sandboxPlan call (planSandbox's, which makes the secrets file first, #303), built from
    // sandboxInput; the orchestrator's plan, its refresh and each worker's all go through it.
    const calls = files(path.join(SRC, "supervisor")).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\bsandboxPlan\(\s*(\{\s*\.\.\.)?([A-Za-z_$][\w$]*)?/g)].map((m) => ({ file: rel(f), from: m[2] })));
    expect(calls).toEqual([{ file: "supervisor/sandboxing.ts", from: "sandboxInput" }]);
    const users = files(path.join(SRC, "supervisor")).filter((f) => /\b(planSandbox|prepareSandbox|workerSandbox)\(/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(users).toEqual(["supervisor/sandboxing.ts", "supervisor/supervisor.ts", "supervisor/workers.ts"]);
  });
});
