import { ownerNotesText, seeAgentImage, takeOwnerNotes } from "../ledger/agent-images.js";
import { isAgentEnv } from "../authority/actor.js";
import { baseCheckMessage, checkBase } from "../authority/base-invariant.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import type { HookContext, HookPayload, HookResult } from "./handlers.js";

/**
 * The agent side of #91, kept apart from handlers.ts so PreToolUse can change freely. PostToolUse,
 * installed for Read only, records a picture a stream agent (a subagent, named by `agent_id`)
 * opened, for its stream's thread. The owner's replies there ride on PreToolUse, which already
 * runs before every tool call, so they never wait for a Read.
 *
 * After every agent Bash command it also checks the result for #89: main, its tracking ref and
 * the config main fast-forwards from are as recorded, and what moved is put back
 * (src/authority/base-invariant.ts). It runs outside the sandbox, in every mode.
 */
export function postToolUse(payload: HookPayload, ctx: HookContext): HookResult {
  if (payload.tool_name === "Bash" && (isAgentEnv(ctx.env) || payload.agent_id)) return afterBash(payload, ctx);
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
 * PreToolUse with the owner's waiting notes for this agent added as context. A refused call, or one
 * whose output is not Orchid's JSON, keeps them waiting for the next call.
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
    if (!notes.length) return result;
    const spec = out.hookSpecificOutput ?? {};
    const context = [spec.additionalContext, ownerNotesText(notes)].filter(Boolean).join("\n");
    return { ...result, stdout: JSON.stringify({ ...out, hookSpecificOutput: { ...spec, hookEventName: "PreToolUse", additionalContext: context } }) };
  };
}

/** The result check after an agent's Bash command: one message to the agent, one event in the ledger. */
function afterBash(payload: HookPayload, ctx: HookContext): HookResult {
  const names = { base: baseOf(ctx.config), remote: remoteOf(ctx.config) };
  const check = checkBase(ctx.project.paths.root, names, { network: true });
  const message = baseCheckMessage(check, names);
  if (!message) return { exitCode: 0 };
  ctx.project.ledger.logEvent("authority.base_restored", { ...check, command: String(payload.tool_input?.command ?? "").slice(0, 300), agent: payload.agent_id ?? ctx.env.ORCHID_ROLE ?? null }, "hook");
  // Claude Code shows a PostToolUse block's reason to the agent (the command has already run).
  return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: message }) };
}
