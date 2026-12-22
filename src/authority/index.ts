/**
 * Authority: who is calling, and what only the owner may do. One module, so every CLI command,
 * Discord path, hook and ledger write asks the same question the same way
 * (docs/decisions/2026-12-05-one-authority-check.md).
 */
export { actor, callerOf, isAgentLabel, isReservedTag, AGENT_LABEL, ORCHID_SUPERVISOR_ASKER, OWNER_LABEL_VAR, ROLE_IDS, SESSION_KEY_VAR, RESERVED_NAMES, RESERVED_TAG_PREFIXES, runsIn, discordActor, isAgentEnv, isOwner, OWNER, AGENT_MARKERS, tagWorkerCommand, UNCONFIRMED_VAR, untagWorkerCommand, workerTag, type Actor, type ActorKind, type AgentRow, type BoundCaller, type CallerSource, type SessionRecord, type Where, type WorkerIds } from "./actor.js";
export { forgetAllSessions, forgetSession, recordedSessions, recordSession, sessionRecord, type RecordStore } from "./session-record.js";
export { ConfirmInDiscord, OWNER_ACTION_EVENT, OWNER_DECISIONS_REFUSED, OWNER_ONLY, ownerOnlyProblem, requireOwner, requireOwnerDecision, withOwnerActionLog, type OwnerOnlyAction } from "./owner-only.js";
export { requireIdentityEdit, requireReviewRegistrar, sessionHolder } from "./review-gate.js";
export { askerTag, ownerAnswered } from "./tags.js";
export { AGENT_STATE, contentAfter, editProblem, OWNER_CONFIG_KEYS, PROTECTED_FILES, isProtectedPath, protectedChange, protectedUnder, real, shellWriteProblem, tryReal, UnresolvablePath, type EditRequest } from "./paths.js";
export { everyProblem, shellAuthorityProblem, shellAuthorityProblems, unreadableLine, type ShellScope } from "./bash.js";
export { DEFAULT_ROADMAP, ownerDirection, ownerFiles, roadmapPath, roadmapRel, type OwnerFiles } from "./owner-files.js";
export { checkAfterEdit, EDIT_RESTORED, KEEP_BEFORE_MAX, keepBeforeEdit } from "./after-edit.js";
export { clearSupervisorLock, ensureSupervisorLock, LOCK_FILE, LOCK_SETTING, makeSupervisorLock, supervision, writeSupervisorLock, type Supervision, type SupervisorLock } from "./supervised.js";
export { agentPath, insidePlaces, placeProblem, projectPlaces } from "./places.js";
export { osProcessView, processVerdict, type ProcessVerdict, type ProcessView } from "./os.js";
export { contentOf, historyOf, namedFiles, onlyDeletes, placeOf, unnamedLoss, destructiveCommand, destructiveRisk, gitWorkState, type DestructiveKind, type DestructiveScope, type DestructiveVerdict, type PlaceState, type WorkState } from "./destructive.js";
export { ALLOW, APPROVAL_WAIT_MS, approvalMessage, approvalRecord, approvalTag, askProblem, awaitApproval, changedMessage, leftOver, sessionGone, takesOver, ENDED, DENY, normalizeCommand, requestApproval, type ApprovalAsk, type ApprovalState } from "./approval.js";
export { applyUndo, getUndoPoint, restoreAt, saveUndoPoint, useApproval, type UndoPoint } from "./undo.js";
export { UNSANDBOXED_BADGE, agentCacheDir, agentSandboxConfig, checksRoot, credentialJudge, credentialPath, credentialPaths, CREDENTIAL_PATHS, writeDeniedPath, writeDeniedPaths, DEFAULT_AGENT_SANDBOX, defaultDomains, installHelp, sandboxPlan, sandboxSupport, sessionCacheDir, worktreesRoot, type AgentSandboxConfig, type SessionSandbox, type SandboxMode, type SandboxPlan, type SandboxSettings, type SandboxSupport } from "./sandbox.js";
