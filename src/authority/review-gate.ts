import type { Actor, AgentRow } from "./actor.js";
import { requireOwner } from "./owner-only.js";

/**
 * Who may register a blind reviewer (`orchid agent register --review <stream>`, #110): the owner or
 * the orchestrator, as `whoHere` names them (the ledger and the place, not only the environment).
 * A worker never does: it would pass its own work. A shell without an agent's variables while
 * Orchid runs agents is `unconfirmed` and asks the owner in Discord, as owner-only commands do.
 *
 * The reviewer must be a fresh agent: a `--session` or `--id` that is the caller's own session, or
 * that already names another agent (by id or session), is refused, since `actor` would then take
 * the caller, or that agent, for the reviewer.
 */
export function requireReviewRegistrar(who: Actor, agents: AgentRow[], asked: { id?: string; session?: string }): void {
  if (who.kind !== "orchestrator") requireOwner(who, "review.register");
  for (const [flag, value] of [
    ["--session", asked.session],
    ["--id", asked.id],
  ] as const) {
    if (!value) continue;
    if (who.session && value === who.session) throw new Error(`${flag} ${value} is your own session: a blind reviewer is a fresh agent with a session of its own.`);
    const taken = agents.find((a) => a.id === value || a.session_id === value);
    if (taken) throw new Error(`${flag} ${value} already belongs to ${taken.id}: a blind reviewer is a fresh agent with an id and session of its own.`);
  }
}
