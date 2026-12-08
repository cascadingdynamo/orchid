import { ownerNotesText, seeAgentImage, takeOwnerNotes } from "../ledger/agent-images.js";
import { isAgentEnv } from "../authority/actor.js";
import { aheadOfVerified, baseNames, lastVerified } from "../authority/real-base.js";
import type { HookContext, HookPayload, HookResult } from "./handlers.js";

/**
 * The agent side of #91, kept apart from handlers.ts so PreToolUse can change freely. PostToolUse,
 * installed for Read only, records a picture a stream agent (a subagent, named by `agent_id`)
 * opened, for its stream's thread. The owner's replies there ride on PreToolUse, which already
 * runs before every tool call, so they never wait for a Read.
 *
 * After an Orchid agent's Bash command it also looks early for #89: main or its tracking ref in
 * the main repository moved past the head Orchid last verified with the forge
 * (src/authority/real-base.ts). Local and cheap; it reports and changes nothing. The guarantee is
 * the forge check before Orchid starts from or publishes main.
 */
export function postToolUse(payload: HookPayload, ctx: HookContext): HookResult {
  // Only Orchid's agents: the owner's own sessions may have the hooks installed too.
  if (payload.tool_name === "Bash") return isAgentEnv(ctx.env) ? afterBash(payload, ctx) : { exitCode: 0 };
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

const REPORTED = "base.ahead_reported";

/** One report per state of the base refs past the verified head: the agent sees it once, the ledger records it. */
function afterBash(payload: HookPayload, ctx: HookContext): HookResult {
  const { ledger } = ctx.project;
  const verified = lastVerified(ledger);
  const ahead = verified ? aheadOfVerified(ctx.project.paths.root, baseNames(ctx.config), verified) : undefined;
  if (!ahead) {
    if (ledger.getSetting(REPORTED)) ledger.setSetting(REPORTED, "");
    return { exitCode: 0 };
  }
  if (ledger.getSetting(REPORTED) === ahead) return { exitCode: 0 };
  ledger.setSetting(REPORTED, ahead);
  ledger.logEvent("authority.base_moved", { ahead, verified, command: String(payload.tool_input?.command ?? "").slice(0, 300), agent: payload.agent_id ?? ctx.env.ORCHID_ROLE ?? null }, "hook");
  const { base } = baseNames(ctx.config);
  const reason = `${ahead}. That is past the ${base} Orchid last confirmed on the forge. If it is not on the forge's ${base}, Orchid won't land, merge, sync, release or start streams until it is reset to the forge's ${base}; Orchid doesn't move it back. Don't move ${base} or its tracking ref in the main repository: work lands only through a stream's PR.`;
  // Claude Code shows a PostToolUse block's reason to the agent (the command has already run).
  return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason }) };
}
