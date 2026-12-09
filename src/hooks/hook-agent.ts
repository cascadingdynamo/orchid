import { actor, sessionRecord, supervision, type Actor } from "../authority/index.js";
import type { Agent } from "../ledger/ledger.js";
import type { HookContext, HookPayload } from "./handlers.js";

/**
 * Who a hook runs for, from the one authority function (src/authority/actor.ts): the CLI's
 * resolved caller when the hook came through `orchid hook`, else the same answer from the
 * session record, the ledger and the place. Never from the role or ids in the environment alone.
 */
export function hookCaller(ctx: HookContext): Actor {
  if (ctx.caller) return ctx.caller();
  const { ledger, paths } = ctx.project;
  return actor(
    { env: ctx.env },
    {
      agents: () => ledger?.listAgents() ?? [],
      root: paths.root,
      cwd: ctx.cwd ?? process.cwd(),
      record: (s) => (ledger ? sessionRecord(ledger, s) : undefined),
      supervised: () => !!paths.dir && supervision(paths.dir).running,
    },
  );
}

/**
 * The ledger agent a hook runs for: a subagent by its `agent_id` (Claude Code's own id for it), or
 * a worker in a session of its own (#106) as the caller resolves it. Undefined for the orchestrator
 * and for an agent Orchid does not know.
 */
export function hookAgent(payload: HookPayload, ctx: HookContext): Agent | undefined {
  if (payload.agent_id) return ctx.project.ledger.listAgents().find((a) => a.session_id === payload.agent_id);
  const who = hookCaller(ctx);
  return who.kind === "worker" && who.agent ? ctx.project.ledger.getAgent(who.agent) : undefined;
}
