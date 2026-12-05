import { ownerNotesText, seeAgentImage, takeOwnerNotes } from "../ledger/agent-images.js";
import type { HookContext, HookPayload, HookResult } from "./handlers.js";

/**
 * PostToolUse, for stream agents (subagents, named by `agent_id`), installed for Read only: a
 * picture the agent opened is recorded for its stream's thread (#91), and the owner's replies
 * there reach the agent next to that Read's result. Kept apart from handlers.ts so PreToolUse can
 * change freely.
 */
export function postToolUse(payload: HookPayload, ctx: HookContext): HookResult {
  if (!payload.agent_id) return { exitCode: 0 };
  const { ledger } = ctx.project;
  const agent = ledger.listAgents().find((a) => a.session_id === payload.agent_id);
  if (!agent) return { exitCode: 0 };
  const file = payload.tool_input?.file_path;
  if (payload.tool_name === "Read" && typeof file === "string") {
    try {
      seeAgentImage(ledger, ctx.project.paths.dir, ctx.config, agent, file);
    } catch (err) {
      // Showing a picture is a courtesy: it never gets in the agent's way.
      ledger.logEvent("image.seen_failed", { agent: agent.id, error: (err as Error).message }, "hook");
    }
  }
  const notes = takeOwnerNotes(ledger, agent.id);
  if (!notes.length) return { exitCode: 0 };
  return { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: ownerNotesText(notes) } }) };
}
