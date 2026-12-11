import { writeFileSync } from "node:fs";
import { budget } from "../time-budget.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { FakeSessionProbe, tempRepo, testProject } from "../helpers.js";
import { buildHistory } from "./history-ledger.js";

/** Tokens as the investigation counted them (#247): characters over four. */
const tokens = (text: string) => Math.round(text.length / 4);

function setup(history: number) {
  const repo = tempRepo();
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const project = testProject(repo, new FakeSessionProbe({ "worker-a1": "live", "worker-a2": "live", "worker-a3": "live" }), { now: () => new Date(clock.t) });
  const shape = buildHistory(project, repo, history, clock);
  const config = loadConfig(repo);
  // Once to warm what a first call fills (module loads, reconcile's first records).
  const prompt = buildOrchestratorPrompt(project, config, { discord: true });
  return { project, shape, prompt, build: () => buildOrchestratorPrompt(project, config, { discord: true }), snapshot: () => project.snapshot() };
}

/** The fastest of `runs` calls, in ms: the least disturbed by whatever else the machine runs. */
function fastest(fn: () => unknown, runs = 3): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

describe("the fresh orchestrator's prompt stays bounded as history grows (#247)", () => {
  it("is the same size within 5% or 500 tokens, and takes about as long, at 50 and 5,000 finished tasks", () => {
    const small = setup(50);
    const large = setup(5000);
    expect(large.project.ledger.listTasks().length).toBeGreaterThan(5000);
    const diff = Math.abs(tokens(large.prompt) - tokens(small.prompt));
    expect(diff).toBeLessThanOrEqual(Math.max(500, tokens(small.prompt) * 0.05));

    // Interleaved, so both sizes see the same load; the old full-table build took ~25 times as long at 5,000.
    const time = { smallPrompt: Infinity, largePrompt: Infinity, smallSnapshot: Infinity, largeSnapshot: Infinity };
    for (let i = 0; i < 5; i++) {
      time.smallPrompt = Math.min(time.smallPrompt, fastest(small.build, 1));
      time.largePrompt = Math.min(time.largePrompt, fastest(large.build, 1));
      time.smallSnapshot = Math.min(time.smallSnapshot, fastest(small.snapshot, 1));
      time.largeSnapshot = Math.min(time.largeSnapshot, fastest(large.snapshot, 1));
    }
    expect(time.largePrompt).toBeLessThan(time.smallPrompt * 3 + 25);
    expect(time.largeSnapshot).toBeLessThan(time.smallSnapshot * 3 + 25);
  }, budget(300_000, "builds the prompt from ledgers of 50 and 5,000 finished tasks"));
});

/**
 * `CONTEXT_MEASURE=50,10000,50000 CONTEXT_MEASURE_OUT=<file> npx vitest run test/orchestrator/prompt-size.test.ts`
 * writes the table for the PR to <file>.
 */
const sizes = process.env.CONTEXT_MEASURE?.split(",").map(Number);

describe.runIf(sizes)("prompt size measurement (#247)", () => {
  it("prints the prompt size and build times per history size", () => {
    const rows = sizes!.map((n) => {
      const m = setup(n);
      const [promptMs, snapshotMs] = [fastest(m.build), fastest(m.snapshot)];
      return `| ${n.toLocaleString("en-US")} | ${tokens(m.prompt).toLocaleString("en-US")} | ${m.prompt.length.toLocaleString("en-US")} | ${Math.round(promptMs)} ms | ${Math.round(snapshotMs)} ms |`;
    });
    const table = ["| history tasks | prompt tokens | prompt chars | buildOrchestratorPrompt | snapshot() |", "|---|---|---|---|---|", ...rows].join("\n");
    writeFileSync(process.env.CONTEXT_MEASURE_OUT ?? path.join(os.tmpdir(), "orchid-prompt-size.md"), table + "\n");
  }, budget(3_600_000, "a report run by hand over many history sizes, skipped in the suite"));
});
