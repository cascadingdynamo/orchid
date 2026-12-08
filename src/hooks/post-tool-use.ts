import { ownerNotesText, seeAgentImage, takeOwnerNotes } from "../ledger/agent-images.js";
import { countSpikeCall } from "../streams/spike.js";
import type { HookContext, HookPayload, HookResult } from "./handlers.js";

/**
 * The agent side of #91, kept apart from handlers.ts so PreToolUse can change freely. PostToolUse,
 * installed for Read only, records a picture a stream agent (a subagent, named by `agent_id`)
 * opened, for its stream's thread. The owner's replies there ride on PreToolUse, which already
 * runs before every tool call, so they never wait for a Read.
 */
export function postToolUse(payload: HookPayload, ctx: HookContext): HookResult {
  const agent = streamAgent(payload, ctx);
  const file = payload.tool_input?.file_path;
  if (agent && payload.tool_name === "Read" && typeof file === "string") {
    try {
      seeAgentImage(ctx.project.ledger, ctx.project.paths.dir, ctx.config, agent, file);
    } catch (err) {
      // Showing a picture is a courtesy: it never gets in the agent's way.
      ctx.project.ledger.logEvent("image.seen_failed", { agent: agent.id, error: (err as Error).message }, "hook");
    }
  }
  return { exitCode: 0 };
}

function streamAgent(payload: HookPayload, ctx: HookContext) {
  return payload.agent_id ? ctx.project.ledger.listAgents().find((a) => a.session_id === payload.agent_id) : undefined;
}

/**
 * PreToolUse with the owner's waiting notes for this agent added as context, and, for an agent on
 * a spike, the one notice that the spike reached its budget (src/streams/spike.ts). A refused
 * call, or one whose output is not Orchid's JSON, keeps the notes waiting for the next call and
 * is not counted.
 */
export function withOwnerNotes(pre: (payload: HookPayload, ctx: HookContext) => HookResult): (payload: HookPayload, ctx: HookContext) => HookResult {
  return (payload, ctx) => {
    const result = pre(payload, ctx);
    const agent = result.exitCode === 0 ? streamAgent(payload, ctx) : undefined;
    if (!agent) return result;
    let out: { hookSpecificOutput?: Record<string, unknown> } = {};
    try {
      out = result.stdout ? JSON.parse(result.stdout) : {};
    } catch {
      return result;
    }
    if (out.hookSpecificOutput?.permissionDecision === "deny") return result;
    const notes = takeOwnerNotes(ctx.project.ledger, agent.id);
    const budget = ctx.config.spikes ? countSpikeCall(ctx.project.ledger, ctx.config.spikes.budget, agent, ctx.config.hookCommand) : undefined;
    if (!notes.length && !budget) return result;
    const spec = out.hookSpecificOutput ?? {};
    const context = [spec.additionalContext, notes.length ? ownerNotesText(notes) : undefined, budget].filter(Boolean).join("\n");
    return { ...result, stdout: JSON.stringify({ ...out, hookSpecificOutput: { ...spec, hookEventName: "PreToolUse", additionalContext: context } }) };
  };
}
