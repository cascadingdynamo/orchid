/**
 * Authority: who is calling, and what only the owner may do. One module, so every CLI command,
 * Discord path, hook and ledger write asks the same question the same way
 * (docs/decisions/2026-12-05-one-authority-check.md).
 */
export { actor, discordActor, isAgentEnv, isOwner, OWNER, AGENT_MARKERS, tagWorkerCommand, UNCONFIRMED_VAR, untagWorkerCommand, workerTag, type Actor, type ActorKind, type Where, type WorkerIds } from "./actor.js";
export { ConfirmInDiscord, OWNER_ONLY, ownerOnlyProblem, requireOwner, type OwnerOnlyAction } from "./owner-only.js";
export { askerTag, isReservedTag, ownerAnswered, RESERVED_TAG_PREFIXES } from "./tags.js";
export { contentAfter, editProblem, OWNER_CONFIG_KEYS, PROTECTED, PROTECTED_FILES, shellWriteProblem, type EditRequest } from "./paths.js";
export { shellAuthorityProblem, type ShellScope } from "./bash.js";
export { clearSupervisorLock, LOCK_FILE, supervision, writeSupervisorLock, type Supervision, type SupervisorLock } from "./supervised.js";
