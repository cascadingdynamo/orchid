import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { awaitApproval, deniedMessage, gitWorkState, sandboxPlan, saveUndoPoint, waitingMessage, worktreesRoot, type ApprovalAsk, type SandboxPlan, type SandboxSupport, type WorkState } from "../authority/index.js";
import { backupNow, pruneBackups, snapshotChanges, worktreeBranch, worktreeHead } from "../backup/index.js";
import type { OrchidConfig } from "../config.js";
import { ADMIN_DIR, prepareRepoForSandbox, relocateAdmin } from "../git/admin.js";
import { checkWorktreePath } from "../git/check-worktree.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { orchidRoot } from "../update/update.js";

/**
 * The supervisor's side of the agent sandbox, the snapshots and the owner's per-command yes:
 * what it sets up before a session starts, and what it does around each tool call.
 */

/** Where the ledger keeps the mode the current session runs in, for `orchid status`, Discord and doctor. */
export const MODE_SETTING = "sandbox.mode";

/** The lasting label for agents running without the OS sandbox. */
import { UNSANDBOXED_BADGE } from "../authority/sandbox.js";
export { UNSANDBOXED_BADGE };

/** Move the admin folders of worktrees Orchid's agents use out of .git/worktrees (src/git/admin.ts). */
function relocateAll(root: string): void {
  const common = path.join(root, ".git", "worktrees");
  let names: string[] = [];
  try {
    names = readdirSync(common);
  } catch {
    return;
  }
  const into = path.join(worktreesRoot(root), ADMIN_DIR);
  const places = [worktreesRoot(root), path.dirname(checkWorktreePath(root, "x"))];
  for (const n of names) {
    try {
      const gitdir = readFileSync(path.join(common, n, "gitdir"), "utf8").trim();
      const wt = path.dirname(gitdir);
      if (places.some((p) => path.dirname(wt) === p) && existsSync(wt)) relocateAdmin(root, wt, into);
    } catch {
      // A link already (relocated), or a broken record: git worktree prune's business.
    }
  }
}

/** Set the project up for a sandboxed session and say how agents will run. */
export function prepareSandbox(root: string, config: OrchidConfig, support: SandboxSupport): SandboxPlan {
  const plan = sandboxPlan({ root, config: config.agentSandbox, base: baseOf(config), remote: remoteOf(config), support, orchidRoot: orchidRoot() });
  if (plan.mode !== "sandboxed") return plan;
  prepareRepoForSandbox(root, baseOf(config), remoteOf(config));
  for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  relocateAll(root);
  // The plan reads the disk (pointers, packed-refs): read it again now that it is set up.
  return sandboxPlan({ root, config: config.agentSandbox, base: baseOf(config), remote: remoteOf(config), support, orchidRoot: orchidRoot() });
}

/** One line for status and Discord, or undefined when sandboxed. */
export function modeBadge(ledger: Ledger): string | undefined {
  const mode = ledger.getSetting(MODE_SETTING);
  return mode === "restricted" ? UNSANDBOXED_BADGE : mode === "refused" ? "Unsandboxed: agents stopped" : undefined;
}

/** Snapshot an agent's place before its command and say what is uncommitted there. Fails closed. */
export function before(root: string, place: string, config: OrchidConfig, onError: (err: Error) => void): { state: WorkState; snapshot?: string } {
  try {
    const snap = backupNow(root, place, { maxFileMb: config.backups.maxFileMb });
    const head = worktreeHead(root, place);
    return { state: gitWorkState(root, { head, branch: worktreeBranch(place), changed: snap ? snapshotChanges(root, snap.commit) : [] }), snapshot: snap?.ref };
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
