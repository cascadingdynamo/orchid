import type { Agent } from "../ledger/ledger.js";
import type { HookContext, HookPayload } from "./handlers.js";

/**
 * The ledger agent a hook runs for: a subagent by its `agent_id`, or a worker in a session of its
 * own (#106) by that session, which Orchid started with ORCHID_ROLE=worker and recorded as the
 * agent's session_id. Undefined for the orchestrator and for an agent Orchid does not know.
 */
export function hookAgent(payload: HookPayload, ctx: HookContext): Agent | undefined {
  const session = payload.agent_id ?? (ctx.env.ORCHID_ROLE === "worker" ? payload.session_id : undefined);
  return session ? ctx.project.ledger.listAgents().find((a) => a.session_id === session) : undefined;
}
