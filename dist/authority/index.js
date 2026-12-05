/**
 * Authority: who is calling, and what only the owner may do. One module, so every CLI command,
 * Discord path, hook and ledger write asks the same question the same way
 * (docs/decisions/2026-12-05-one-authority-check.md).
 */
export { actor, discordActor, isAgentEnv, isOwner, OWNER, AGENT_MARKERS, tagWorkerCommand, UNCONFIRMED_VAR, untagWorkerCommand, workerTag } from "./actor.js";
export { ConfirmInDiscord, OWNER_ACTION_EVENT, OWNER_ONLY, ownerOnlyProblem, requireOwner, withOwnerActionLog } from "./owner-only.js";
export { askerTag, isReservedTag, ownerAnswered, RESERVED_TAG_PREFIXES } from "./tags.js";
export { contentAfter, editProblem, OWNER_CONFIG_KEYS, PROTECTED, PROTECTED_FILES, protectedChange, shellWriteProblem } from "./paths.js";
export { shellAuthorityProblem } from "./bash.js";
export { clearSupervisorLock, ensureSupervisorLock, LOCK_FILE, LOCK_SETTING, makeSupervisorLock, supervision, writeSupervisorLock } from "./supervised.js";
export { agentPath, insidePlaces, placeProblem, projectPlaces } from "./places.js";
export { osProcessView, processVerdict } from "./os.js";
