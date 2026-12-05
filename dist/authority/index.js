/**
 * Authority: who is calling, and what only the owner may do. One module, so every CLI command,
 * Discord path, hook and ledger write asks the same question the same way
 * (docs/decisions/2026-12-05-one-authority-check.md).
 */
export { actor, discordActor, isAgentEnv, isOwner, OWNER, AGENT_MARKERS } from "./actor.js";
export { OWNER_ONLY, ownerOnlyProblem, requireOwner } from "./owner-only.js";
export { askerTag, isReservedTag, ownerAnswered, RESERVED_TAG_PREFIXES } from "./tags.js";
export { contentAfter, editProblem, OWNER_CONFIG_KEYS, PROTECTED_FILES } from "./paths.js";
