import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { prepareSecretsFile } from "../setup/env.js";
import { agentCacheDir, awaitApproval, deniedMessage, gitWorkState, sandboxPlan, saveUndoPoint, waitingMessage, worktreesRoot, type ApprovalAsk, type SandboxPlan, type SandboxSupport, type SessionSandbox, type WorkState } from "../authority/index.js";
import { backupNow, clonePlaces, pruneBackups, snapshotChanges, snapshotWorktree, worktreeBranch, worktreeHead } from "../backup/index.js";
import { agentReach, projectWritable, type PlanInput } from "../authority/sandbox.js";
import { latestSnapshots } from "../backup/index.js";
import { agentPlaceOf } from "../git/daemon-git.js";
import type { OrchidConfig } from "../config.js";
import { ensureOrchestratorPlace } from "../git/admin.js";
import { lastVerified } from "../authority/real-base.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { orchidRoot } from "../update/update.js";
import { readLoaded } from "../skills/skills.js";

/**
 * The supervisor's side of the agent sandbox, the snapshots and the owner's per-command yes:
 * what it sets up before a session starts, and what it does around each tool call.
 */

export { MODE_SETTING, modeBadge, UNSANDBOXED_BADGE } from "../authority/sandbox.js";

/**
 * What every session's sandbox plan is made from (#317): the project, its config, and the plugin folders
 * the last session reported loading, shown to commands so a skill's scripts run (#264, #266).
 */
export function sandboxInput(root: string, config: OrchidConfig, support: SandboxSupport, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env): PlanInput {
  const plugins = ledger ? readLoaded(ledger)?.plugins.map((p) => p.path) : undefined;
  return { root, config: config.agentSandbox, base: baseOf(config), remote: remoteOf(config), support, orchidRoot: orchidRoot(), env, plugins };
}

/**
 * The sandbox plan for the project, made the one way every session and command gets it: the
 * orchestrator's plan, its refresh and each worker's (with its own `session`). The secrets file is
 * made first when it is not there (prepareSecretsFile, #303 review B3), so the sandbox has a real
 * file to mask: for a read-deny path that is not there it mounts nothing. The plan is built from
 * sandboxInput, so none of them drops the loaded plugins (#296). Nothing else in src/ asks for a
 * plan: guards in test/setup/secrets-file-ready.test.ts and test/supervisor/session-start.test.ts.
 */
export function planSandbox(root: string, config: OrchidConfig, support: SandboxSupport, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env, session?: SessionSandbox): SandboxPlan {
  const extraWrite = config.agentSandbox.extraWrite ?? [];
  prepareSecretsFile(env, undefined, agentReach(root, projectWritable(root, extraWrite)));
  return sandboxPlan({ ...sandboxInput(root, config, support, ledger, env), session });
}

/** Set the project up for a sandboxed session and say how agents will run. */
export function prepareSandbox(root: string, config: OrchidConfig, support: SandboxSupport, ledger?: Ledger, env: NodeJS.ProcessEnv = process.env): SandboxPlan {
  const plan = planSandbox(root, config, support, ledger, env);
  if (plan.mode !== "sandboxed") return plan;
  for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  // With a forge, the place starts from main as last verified with it (#89); the daemon verifies
  // before starting the supervisor and on every land pass.
  const verified = ledger && (config.github?.repo || config.forge) ? lastVerified(ledger) : undefined;
  ensureOrchestratorPlace(root, baseOf(config), remoteOf(config), verified);
  // The plan reads the disk (pointers, packed-refs): read it again now that it is set up.
  return planSandbox(root, config, support, ledger, env);
}

/**
 * One worker session's sandbox (#106): it writes only its own place, cache and temp folder, and of
 * the daemon's sockets reaches only its own. The folders it writes are made first (bubblewrap
 * ignores a missing allowWrite path).
 */
export function workerSandbox(root: string, config: OrchidConfig, support: SandboxSupport, session: SessionSandbox, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env): SandboxPlan {
  // Through planSandbox like every other plan, so the secrets file is there before each worker's sandbox too.
  const plan = planSandbox(root, config, support, ledger, env, session);
  if (plan.mode !== "refused") for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  if (plan.mode === "restricted") mkdirSync(session.tmp, { recursive: true });
  return hideOtherCaches(plan, root, session.cache);
}

/**
 * Other workers' caches and temp folders stay unread: the agents' cache folder is hidden and only the
 * session's own is shown again, so one made after this session started is hidden too.
 * TODO(#106 step 6): fold into sandboxPlan once #226's changes to sandbox.ts have landed.
 */
function hideOtherCaches(plan: SandboxPlan, root: string, own: string): SandboxPlan {
  const fs = plan.settings?.filesystem;
  if (!fs) return plan;
  const all = agentCacheDir(root);
  return { ...plan, settings: { ...plan.settings!, filesystem: { ...fs, denyRead: [...new Set([...fs.denyRead, all])], allowRead: [...new Set([...fs.allowRead, own])] } } };
}

/** Snapshot an agent's place before its command and say what is uncommitted there. Fails closed. */
/** Tools that can change files: before each, every agent place is snapshotted. */
export const WRITING_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"];

export function before(root: string, place: string, config: OrchidConfig, onError: (err: Error) => void): { state: WorkState; snapshot?: string } {
  try {
    // Read fresh for every command: the destructive-command checks judge against it.
    const head = worktreeHead(root, place);
    // One listing of the latest snapshots serves every place in this pass (#193).
    const latest = latestSnapshots(root);
    const snap = backupNow(root, place, { maxFileMb: config.backups.maxFileMb, head, latest });
    // Every other agent's place too (unchanged ones store nothing): agents share one sandbox, so one
    // can delete another's place; what it held a moment before is kept.
    for (const other of clonePlaces(root).values()) {
      if (path.resolve(other) === path.resolve(place)) continue;
      try {
        snapshotWorktree(root, other, { maxFileMb: config.backups.maxFileMb, latest });
      } catch (err) {
        onError(err as Error);
      }
    }
    // Commits and branches are read where they are: the clone (through its mirror), or the main repository.
    const repo = agentPlaceOf(place) ? place : root;
    return { state: gitWorkState(repo, { head, branch: worktreeBranch(place), changed: snap ? snapshotChanges(root, snap.commit) : [] }), snapshot: snap?.ref };
  } catch (err) {
    onError(err as Error);
    // Without a snapshot Orchid cannot tell what a delete loses, so every delete asks.
    return { state: gitWorkState(root, { changed: [{ path: "*", status: "A" }] }) };
  }
}

/**
 * Ask the owner about one command and wait. A yes to a destructive command saves an undo point
 * first; the returned message tells the agent how it went.
 */
export async function approve(ledger: Ledger, root: string, ask: ApprovalAsk & { place: string }, options: { waitMs?: number; pollMs?: number } = {}): Promise<{ allow: true } | { allow: false; message: string }> {
  const state = await awaitApproval(ledger, ask, options);
  if (state.status === "pending") return { allow: false, message: waitingMessage(ask, state.question) };
  if (state.status === "denied") return { allow: false, message: deniedMessage(ask, state.question) };
  if (ask.kind === "destructive") {
    const point = saveUndoPoint(ledger, root, { id: state.question.id, command: ask.command, cwd: ask.cwd, agent: ask.agent, place: ask.place });
    ledger.logEvent("approval.used", { question: state.question.id, undo: point.id }, "supervisor");
    return { allow: true };
  }
  ledger.logEvent("approval.used", { question: state.question.id }, "supervisor");
  return { allow: true };
}

/** Timed snapshots of every worktree agents work in, and the daily prune. */
export function backupTick(ledger: Ledger, root: string, config: OrchidConfig, now = new Date()): number {
  const places = new Set<string>();
  for (const a of ledger.listAgents()) if (a.worktree_path && (a.status === "running" || a.status === "queued")) places.add(a.worktree_path);
  for (const s of ledger.listStreams?.() ?? []) if (s.worktree && s.status !== "merged") places.add(s.worktree);
  let n = 0;
  for (const p of places) {
    if (!existsSync(p)) continue;
    if (backupNow(root, p, { now, maxFileMb: config.backups.maxFileMb })?.stored) n++;
  }
  const day = now.toISOString().slice(0, 10);
  if (ledger.getSetting("backups.pruned") !== day) {
    pruneBackups(root, config.backups.retentionDays, now);
    ledger.setSetting("backups.pruned", day);
  }
  return n;
}
