import { describe, expect, it } from "vitest";
import { resultEvent } from "../../src/supervisor/sdk.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";

describe("turn cost (#142)", () => {
  it("carries the SDK result's total_cost_usd as costUsd", () => {
    const ok = resultEvent({ subtype: "success", total_cost_usd: 0.42, usage: { input_tokens: 10, output_tokens: 5 } }, false);
    expect(ok).toEqual({ type: "turn_end", ok: true, tokens: 15, costUsd: 0.42 });
    const failed = resultEvent({ subtype: "error_during_execution", total_cost_usd: 1.5 }, false);
    expect(failed).toMatchObject({ type: "turn_end", ok: false, costUsd: 1.5, error: "error_during_execution" });
    const limited = resultEvent({ subtype: "success", total_cost_usd: 2 }, true);
    expect(limited).toMatchObject({ ok: false, rateLimited: true, costUsd: 2 });
  });

  it("leaves costUsd out when the result has none", () => {
    expect(resultEvent({ subtype: "success" }, false)).toEqual({ type: "turn_end", ok: true, tokens: undefined });
    expect(resultEvent({ subtype: "success", total_cost_usd: Number.NaN }, false)).not.toHaveProperty("costUsd");
  });

  it("the fake session reports a cost on each turn it is given", async () => {
    const runner = new FakeSessionRunner((_m, s) => {
      s.cost = 0.25;
    });
    const s = runner.start({ cwd: "/r", sessionId: "s1", systemPromptAppend: "", firstMessage: "hi", env: {} });
    const it = s.events[Symbol.asyncIterator]();
    expect((await it.next()).value).toMatchObject({ type: "init" });
    expect((await it.next()).value).toEqual({ type: "turn_end", ok: true, costUsd: 0.25 });
    s.close();
  });
});
