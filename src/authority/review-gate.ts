import type { Actor, AgentRow } from "./actor.js";
import { requireOwner } from "./owner-only.js";

/** The agent other than `self` that `session` already names (as its session or its id): two would make `actor` ambiguous. */
export function sessionHolder(agents: AgentRow[], session: string, self?: string): AgentRow | undefined {
  return agents.find((a) => a.id !== self && (a.session_id === session || a.id === session));
}

/**
 * Who may register a checking agent: a blind reviewer (`orchid agent register --review <stream>`,
 * #110), a verifier (`--verify <task>`) or a reproducer (`--reproduce <task>`, #433). The owner or
 * the orchestrator, as `whoHere` names them (the ledger and the place, not only the environment).
 * A worker never does: it would check its own work. A shell without an agent's variables while
 * Orchid runs agents is `unconfirmed` and asks the owner in Discord, as owner-only commands do.
 *
 * The checking agent must be a fresh agent: an `--id` that is the caller's own session, or that already
 * names another agent (by id or session), is refused, since `actor` would then take the caller, or
 * that agent, for the checker. Only the owner passes `--session`: the orchestrator's checker gets
 * its session from Claude Code's SubagentStart when it starts (src/hooks/handlers.ts), so the
 * orchestrator can't pick a session it then runs under itself.
 */
export function requireReviewRegistrar(who: Actor, agents: AgentRow[], asked: { id?: string; session?: string }): void {
  if (who.kind !== "orchestrator") requireOwner(who, "review.register");
  if (asked.session && who.kind !== "owner")
    throw new Error("--session is for the owner: a checking agent's session comes from its first command (Claude Code's SubagentStart), never from the agent that registers it. Leave it out.");
  for (const [flag, value] of [
    ["--session", asked.session],
    ["--id", asked.id],
  ] as const) {
    if (!value) continue;
    if (who.session && value === who.session) throw new Error(`${flag} ${value} is your own session: a checking agent is a fresh agent with a session of its own.`);
    const taken = sessionHolder(agents, value);
    if (taken) throw new Error(`${flag} ${value} already belongs to ${taken.id}: a checking agent is a fresh agent with an id and session of its own.`);
  }
}

/**
 * Who may change an agent's session or worktree (`orchid agent update`): the owner or the
 * orchestrator. They are what `actor` names a worker by, so a worker that could move them could
 * hand its session to another agent (a blind reviewer of its own stream, say) and act as it. A
 * reviewer's binding keeps the identity it was registered with anyway (src/streams/blind-review.ts).
 */
export function requireIdentityEdit(who: Actor): void {
  if (who.kind !== "orchestrator") requireOwner(who, "agent.identity");
}
