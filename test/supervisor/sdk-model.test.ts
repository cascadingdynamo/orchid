import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { modelEventOf } from "../../src/supervisor/sdk.js";

const sys = (m: Record<string, unknown>) => ({ type: "system", session_id: "s", uuid: "u", ...m }) as unknown as SDKMessage;
const fallback = (m: Record<string, unknown> = {}) =>
  sys({ subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", original_model: "claude-fable-1", fallback_model: "claude-opus-4-8", request_id: null, api_refusal_category: "cyber", content: "", ...m });

describe("modelEventOf: what Claude Code says about the session's model (#256)", () => {
  it("init names the model the session runs on", () => {
    expect(modelEventOf(sys({ subtype: "init", model: "claude-opus-5-5" }))).toEqual({ type: "running", model: "claude-opus-5-5" });
    expect(modelEventOf(sys({ subtype: "init" }))).toBeUndefined();
  });

  it("a session-scope refusal fallback is a decline that went on with the fallback model", () => {
    expect(modelEventOf(fallback({ scope: "session" }))).toEqual({ type: "declined", from: "claude-fable-1", to: "claude-opus-4-8", category: "cyber" });
    // Older CLIs send no scope: the session's own.
    expect(modelEventOf(fallback())).toEqual({ type: "declined", from: "claude-fable-1", to: "claude-opus-4-8", category: "cyber" });
    expect(modelEventOf(fallback({ api_refusal_category: undefined }))).toMatchObject({ category: null });
  });

  it("a local-scope fallback was a subagent's request: the session's model is unchanged", () => {
    expect(modelEventOf(fallback({ scope: "local" }))).toBeUndefined();
  });

  it("revert, no longer sent, means back on the original model", () => {
    expect(modelEventOf(fallback({ direction: "revert" }))).toEqual({ type: "running", model: "claude-fable-1" });
  });

  it("no fallback is a decline that ended the turn", () => {
    expect(modelEventOf(sys({ subtype: "model_refusal_no_fallback", original_model: "claude-fable-1", request_id: null, api_refusal_category: "bio", content: "" }))).toEqual({ type: "declined", from: "claude-fable-1", category: "bio" });
  });

  it("other messages say nothing about the model", () => {
    expect(modelEventOf(sys({ subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 1 } }))).toBeUndefined();
    expect(modelEventOf({ type: "assistant" } as unknown as SDKMessage)).toBeUndefined();
  });
});
