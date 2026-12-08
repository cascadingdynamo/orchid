import { isReservedTag, RESERVED_TAG_PREFIXES, type Actor } from "./actor.js";

/**
 * A question's `agent_id` says who asked. Orchid's own questions carry a tag ("selfcheck:T1",
 * "plan:T7", "landing:web") that gates look up to find the owner's yes. An agent that could
 * pick such a tag could ask a question that looks like Orchid's and, before this module, answer
 * it too. So an agent's question always carries the agent's own identity, never a tag. Which ids
 * are reserved is one rule, isReservedTag in actor.ts.
 */

/**
 * The tag a new question from `who` carries. The owner may name any asker; an agent's question
 * carries its own identity, and naming a reserved tag is refused. So is an identity that is
 * itself a reserved tag: a second layer, as actor() never gives a non-owner one and the ledger
 * registers no agent under one (#295 review, #317). Orchid's own askers ("heal:T7", "approval:3")
 * come only from its call sites, never from a caller's input.
 */
export function askerTag(who: Actor, requested?: string): string | undefined {
  if (who.kind === "owner") return requested;
  const refuse = (tag: string, fix: string) =>
    new Error(`"${tag}" is one of Orchid's own question tags (${RESERVED_TAG_PREFIXES.slice(0, 6).join(", ")} ...). ${fix}`);
  if (requested && isReservedTag(requested)) throw refuse(requested, "Leave out --agent: your question carries your own identity.");
  const own = who.agent ?? who.id;
  if (isReservedTag(own)) throw refuse(own, "An agent cannot ask under it: ask without ORCHID_ACTOR, from an agent registered under a plain id.");
  return own;
}

/** Whether an answer counts as the owner's: recorded as answered by the owner. */
export function ownerAnswered(q: { status: string; answered_by?: string | null } | undefined): boolean {
  return !!q && q.status === "answered" && q.answered_by === "owner";
}
