import type { Actor } from "./actor.js";

/**
 * A question's `agent_id` says who asked. Orchid's own questions carry a tag ("selfcheck:T1",
 * "plan:T7", "landing:web") that gates look up to find the owner's yes. An agent that could
 * pick such a tag could ask a question that looks like Orchid's and, before this module, answer
 * it too. So an agent's question always carries the agent's own identity, never a tag.
 */

/** The prefixes of Orchid's own question tags, for the docs and the refusal. Any tag with a `:` is reserved. */
export const RESERVED_TAG_PREFIXES = [
  "selfcheck:", "closecheck:", "close_verify:", "plan:", "landing:", "land:", "spec:", "regression:", "maintenance-poll:",
  "goal:", "purpose:", "followups:", "repro:", "heal:", "release:", "schedule:", "archive:", "skill-proposal:",
  "decision-merge:", "orchid-update:", "ratchet:", "gates:", "approval:", "owner-action:", "intent:", "piece:",
] as const;

/** Names that are not an agent's to use. */
const RESERVED_NAMES = new Set(["supervisor", "owner", "orchid", "hook", "github", "daemon"]);

/** Whether a question tag is Orchid's own: it has a `:` (every Orchid tag does) or a reserved name. */
export function isReservedTag(tag: string): boolean {
  const t = tag.trim().toLowerCase();
  return t.includes(":") || RESERVED_NAMES.has(t) || t.startsWith("owner");
}

/**
 * The tag a new question from `who` carries. The owner may name any asker; an agent's question
 * carries its own identity, and naming a reserved tag is refused. So is an identity that is
 * itself a reserved tag (#295 review): an agent's label can come from ORCHID_ACTOR, which a
 * program it runs can set, or from a ledger agent registered under any id. Orchid's own askers
 * ("heal:T7", "approval:3") come only from its call sites, never from a caller's input.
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
