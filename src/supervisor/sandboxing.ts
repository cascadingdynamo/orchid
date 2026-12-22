import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { prepareSecretsFile } from "../setup/env.js";
import { agentCacheDir, approvalMessage, askProblem, awaitApproval, gitWorkState, sandboxPlan, useApproval, worktreesRoot, type ApprovalAsk, type SandboxPlan, type SandboxSupport, type SessionSandbox, type WorkState } from "../authority/index.js";
import { backupDir, backupNow, clonePlaces, failureCategory, largeFiles, latestSnapshots, pruneBackups, snapshotChanges, snapshotWorktree, withBackupLease, worktreeBranch, worktreeHead, type FailureCategory } from "../backup/index.js";
import { agentReach, projectWritable, type PlanInput } from "../authority/sandbox.js";
import { prepareWorkerTmp, prepareWorkerTmpRoots, tmpFits, tmpLimit } from "../authority/worker-tmp.js";
import { agentPlaceOf } from "../git/daemon-git.js";
import { allowedHosts } from "../authority/network.js";
import type { OrchidConfig } from "../config.js";
import { ensureOrchestratorPlace } from "../git/admin.js";
import { lastVerified } from "../authority/real-base.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { orchidRoot } from "../update/update.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { readLoaded } from "../skills/skills.js";

/**
 * The supervisor's side of the agent sandbox, the snapshots and the owner's per-command yes:
 * what it sets up before a session starts, and what it does around each tool call.
 */

export { MODE_SETTING, modeBadge, UNSANDBOXED_BADGE } from "../authority/sandbox.js";

/**
 * What every session's sandbox plan is made from (#317): the project, its config, the hosts the owner
 * allowed (#596), and the plugin folders the session reported loading (`plugins`; before it has, the
 * last session's), shown to commands so a skill's scripts run (#264, #266).
 */
export function sandboxInput(root: string, config: OrchidConfig, support: SandboxSupport, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env, loaded?: string[]): PlanInput {
  const plugins = loaded ?? (ledger ? readLoaded(ledger)?.plugins.map((p) => p.path) : undefined);
  return { root, config: config.agentSandbox, base: baseOf(config), remote: remoteOf(config), support, orchidRoot: orchidRoot(), env, plugins, hosts: ledger ? allowedHosts(ledger) : [] };
}

/**
 * The sandbox plan for the project, made the one way every session and command gets it: the
 * orchestrator's plan, its refresh and each worker's (with its own `session`). The secrets file is
 * made first when it is not there (prepareSecretsFile, #303 review B3), so the sandbox has a real
 * file to mask: for a read-deny path that is not there it mounts nothing. The plan is built from
 * sandboxInput, so none of them drops the loaded plugins (#296). Nothing else in src/ asks for a
 * plan: guards in test/setup/secrets-file-ready.test.ts and test/supervisor/session-start.test.ts.
 */
export function planSandbox(root: string, config: OrchidConfig, support: SandboxSupport, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env, session?: SessionSandbox, plugins?: string[]): SandboxPlan {
  const extraWrite = config.agentSandbox.extraWrite ?? [];
  prepareSecretsFile(env, undefined, agentReach(root, projectWritable(root, extraWrite)));
  return sandboxPlan({ ...sandboxInput(root, config, support, ledger, env, plugins), session });
}

/** Set the project up for a sandboxed session and say how agents will run. */
export function prepareSandbox(root: string, config: OrchidConfig, support: SandboxSupport, ledger: Ledger, env: NodeJS.ProcessEnv = process.env): SandboxPlan {
  // Before any session's plan, so every plan hides workers' temp folders (#498).
  prepareWorkerTmpRoots();
  const plan = planSandbox(root, config, support, ledger, env);
  if (plan.mode !== "sandboxed") return plan;
  for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  // With a forge, the place starts from main as last verified with it (#89); the daemon verifies
  // before starting the supervisor and on every land pass.
  const verified = config.github?.repo || config.forge ? lastVerified(ledger) : undefined;
  ensureOrchestratorPlace(ledger, root, baseOf(config), remoteOf(config), verified);
  // The plan reads the disk (pointers, packed-refs): read it again now that it is set up.
  return planSandbox(root, config, support, ledger, env);
}

/**
 * One worker session's sandbox (#106): it writes only its own place, cache and temp folder, and of
 * the daemon's sockets reaches only its own. The folders it writes are made first (bubblewrap
 * ignores a missing allowWrite path). Its temp folder starts empty in a per-user root (#498); a
 * folder there that fails its check throws, with what to do.
 */
export function workerSandbox(root: string, config: OrchidConfig, support: SandboxSupport, session: SessionSandbox, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env): SandboxPlan {
  prepareWorkerTmpRoots();
  prepareWorkerTmp(session.tmp);
  const plan = workerPlan(root, config, support, session, ledger, env);
  if (plan.mode !== "refused") for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  if (plan.mode === "restricted") mkdirSync(session.tmp, { recursive: true });
  return plan;
}

/** A worker's plan alone, made again while it runs: its folders are already there, its temp folder in use. */
export function workerPlan(root: string, config: OrchidConfig, support: SandboxSupport, session: SessionSandbox, ledger: Ledger | undefined, env: NodeJS.ProcessEnv = process.env, plugins?: string[]): SandboxPlan {
  // Through planSandbox like every other plan, so the secrets file is there before each worker's sandbox too.
  return hideOtherCaches(planSandbox(root, config, support, ledger, env, session, plugins), root, session.cache);
}

/**
 * What Claude Code answers a tool call with when its sandbox is required and could not start: the whole
 * result, from its first character. Anchored, so a command's own output that quotes it (a failing
 * test, a log, text in the repository) is never taken for it: that output starts "Exit code N".
 */
export const SANDBOX_FAILED = /^(?:Error: )?Sandbox is required but failed to initialize: *([^\n]*)/;

/** Whether a Bash call's output is Claude Code's sandbox start failure (the same anchored match), for the hooks that see output only (#500). */
export function isSandboxFailure(output: string): boolean {
  return SANDBOX_FAILED.test(output.trimStart());
}

/**
 * What to tell when Claude Code's sandbox could not start for a session (#498): the cause, as far as
 * Orchid can tell it, and what to do. `tmp` is the session's TMPDIR, where the sandbox makes its
 * network bridge sockets (src/authority/worker-tmp.ts).
 */
export function sandboxStartFailure(who: "worker" | "orchestrator", error: string, tmp: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const long = tmp !== undefined && !tmpFits(tmp, platform);
  const bridge = /bridge/i.test(error);
  const cause = long
    ? `its temp folder ${tmp} leaves no room for the sandbox's sockets (${tmpLimit(platform)} bytes at most here)`
    : bridge
      ? `Claude Code could not start the sandbox's network bridge (socat) in ${tmp ?? "its temp folder"}`
      : "Claude Code could not start its sandbox";
  const again = who === "worker" ? "start the worker again" : "restart Orchid";
  const fix = long ? "Orchid chooses that folder, so this is a bug: report this message." : `Run \`orchid doctor\` to check the sandbox's programs (bubblewrap and socat on Linux), then ${again}.`;
  const subject = who === "worker" ? "its sandbox" : "The orchestrator's sandbox";
  return `${subject} did not start, so none of its commands could run: ${cause} (Claude Code said: ${error}). ${fix}`;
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

/** Tools that can change files: before each, every agent place is snapshotted. */
export const WRITING_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"];

/** Where the ledger keeps why a place's snapshots fail, so it is told once (snapshotFailed). */
const failingKey = (place: string) => `backup.failing:${path.resolve(place)}`;
/** Where the ledger keeps when each cause was last told for a place, for the cooldown. */
const toldKey = (place: string) => `backup.told:${path.resolve(place)}`;

/**
 * How long a cause told for a place stays told, even when a snapshot works in between (PR #283
 * round 7): a failure that comes and goes (a file locked now and then) would otherwise alert on
 * every second command. A new cause is still told at once.
 */
/** The most causes kept in one place's told map. */
const TOLD_PER_PLACE = 20;

const CATEGORY_WORDS: Record<FailureCategory, string> = {
  lease: "another Orchid process was saving or pruning backups and did not finish within 30 seconds",
  "index-write": "git could not write its snapshot index",
  lock: "a git lock was held",
  "missing-object": "the snapshot store is missing an object",
  permission: "git was denied access to a file",
  "gate-refusal": "Orchid's git checks refused the snapshot",
  other: "git failed for another reason",
};

export const SNAPSHOT_ALERT_COOLDOWN_MS = 60 * 60_000;

/**
 * A failed snapshot of `place`: the text to tell the owner, once per place and cause (PR #283
 * round 5), and no more than once per cause and place in SNAPSHOT_ALERT_COOLDOWN_MS. Without it a
 * snapshot could stop for good and no one would know. The ledger keeps the cause and when it was
 * told, so every hook process and the supervisor share them; a snapshot that works again clears
 * the cause (snapshotWorked), so a later failure is told again once its cooldown is over.
 * Undefined when there is nothing new to tell.
 */
export function snapshotFailed(ledger: Ledger, root: string, place: string, err: Error, now = Date.now()): string | undefined {
  // A fixed category is both the dedupe key and the alert's words; git's own text (the raw stderr)
  // goes to the ledger only, where it can be read when someone looks.
  const category = failureCategory(err);
  const key = category;
  if (ledger.getSetting(failingKey(place)) === key) return undefined;
  ledger.setSetting(failingKey(place), key);
  let told: Record<string, number> = {};
  try {
    const raw: unknown = JSON.parse(ledger.getSetting(toldKey(place)) ?? "{}");
    if (raw && typeof raw === "object") told = raw as Record<string, number>;
  } catch {
    // A damaged entry starts again.
  }
  const last = told[key];
  if (typeof last === "number" && now >= last && now - last < SNAPSHOT_ALERT_COOLDOWN_MS) return undefined;
  // Only entries still inside the cooldown are kept, and never more than TOLD_PER_PLACE (the newest).
  const kept = Object.entries(told)
    .filter(([, at]) => typeof at === "number" && now >= at && now - at < SNAPSHOT_ALERT_COOLDOWN_MS)
    .sort((x, y) => y[1] - x[1])
    .slice(0, TOLD_PER_PLACE - 1);
  ledger.setSetting(toldKey(place), JSON.stringify({ ...Object.fromEntries(kept), [key]: now }));
  ledger.logEvent("backup.failure_detail", { place, category, error: String((err as { stderr?: unknown }).stderr ?? "").trim().slice(0, 2000) || err.message.split(GIT_OUTPUT)[0] }, "hook");
  const cause = CATEGORY_WORDS[category];
  return (
    `Orchid could not snapshot ${place} before an agent's command: ${cause}. ` +
    `Until a snapshot works there again, every delete an agent makes there is refused, since it could not be undone: the agent is told why, and you are not asked. ` +
    (category === "lease"
      ? `Orchid tries again before each command. If this keeps happening, restart Orchid (a process that has ended holds nothing), and report this message.`
      : `Orchid tries again before each command. If this keeps happening, check that git can write ${backupDir(root)}, and report this message.`)
  );
}

/** A snapshot of `place` worked: a failure told before is over. */
export function snapshotWorked(ledger: Ledger, place: string): void {
  if (ledger.getSetting(failingKey(place)) !== undefined) ledger.setSetting(failingKey(place), undefined);
}

/**
 * Snapshot an agent's place before its command and say what is uncommitted there. Fails closed:
 * without a snapshot every delete counts as losing work, and none is asked about or runs (askProblem). A failure is told through `tell`, once per place and cause
 * (snapshotFailed).
 */
export function before(root: string, place: string, config: OrchidConfig, ledger: Ledger, tell: (text: string) => void): { state: WorkState; snapshot?: string } {
  const failed = (at: string, err: unknown) => {
    const text = snapshotFailed(ledger, root, at, err as Error);
    if (text) tell(text);
  };
  const onRebuild = (why: string) => ledger.logEvent("backup.index_rebuilt", { place, why }, "hook");
  try {
    // Read fresh for every command: the destructive-command checks judge against it.
    const head = worktreeHead(root, place);
    // The whole pass is one operation under backup.git's lease (#368): no prune in another process
    // deletes what it lists, stores or reads back.
    const { snap, changed } = withBackupLease(ledger, root, () => {
      // One listing of the latest snapshots serves every place in this pass (#193).
      const latest = latestSnapshots(root);
      const snap = backupNow(ledger, root, place, { maxFileMb: config.backups.maxFileMb, head, latest, onRebuild });
      snapshotWorked(ledger, place);
      // Every other agent's place too (unchanged ones store nothing): agents share one sandbox, so one
      // can delete another's place; what it held a moment before is kept.
      for (const other of clonePlaces(root).values()) {
        if (path.resolve(other) === path.resolve(place)) continue;
        try {
          snapshotWorktree(ledger, root, other, { maxFileMb: config.backups.maxFileMb, latest, onRebuild });
          snapshotWorked(ledger, other);
        } catch (err) {
          failed(other, err);
        }
      }
      return { snap, changed: snap ? snapshotChanges(root, snap.commit) : [] };
    });
    // Commits and branches are read where they are: the clone (through its mirror), or the main repository.
    const repo = agentPlaceOf(place) ? place : root;
    // A changed file too large to snapshot is work all the same: the owner is told it would be lost (#707).
    const large = largeFiles(ledger, repo, place, head, snap?.skipped ?? []);
    const left = new Set(snap?.skipped);
    const state = gitWorkState(repo, {
      head,
      branch: worktreeBranch(place),
      changed: [...changed.filter((c) => !left.has(c.path)), ...large.flatMap((f) => (f.status ? [{ path: f.path, status: f.status, large: true }] : []))],
      ...(snap ? { tree: snap.tree, nested: snap.nested } : { unsaved: "its folder is not there" }),
      large: large.map((f) => [f.path, f.id] as const),
    });
    return { state, snapshot: snap?.ref };
  } catch (err) {
    failed(place, err);
    const file = /open\("(.+)"\): |unable to index file '(.+)'/.exec(`${(err as { stderr?: unknown }).stderr ?? ""}\n${(err as Error).message}`);
    // Without a snapshot Orchid cannot tell what a delete loses, nor put it back.
    return { state: gitWorkState(root, { changed: [{ path: "*", status: "A" }], unsaved: file ? `git could not read ${file[1] ?? file[2]}` : CATEGORY_WORDS[failureCategory(err)] }) };
  }
}

/**
 * Ask the owner about one command and wait. A yes to a destructive command saves an undo point
 * first; the returned message tells the agent how it went. `ready` is asked after a yes, for why the
 * command still may not run; the yes is then unused again, for the same command run again.
 */
export async function approve(ledger: Ledger, root: string, ask: ApprovalAsk & { place: string }, options: { waitMs?: number; pollMs?: number; ready: () => Promise<string | undefined> }): Promise<{ allow: true } | { allow: false; message: string }> {
  const problem = askProblem(ask);
  if (problem) return { allow: false, message: problem };
  const state = await awaitApproval(ledger, ask, ask.optional ? { ...options, waitMs: 0 } : options);
  const message = approvalMessage(ask, state);
  if (message) return { allow: false, message };
  const held = await options.ready();
  if (held) {
    ledger.unmarkActed(state.question.id);
    return { allow: false, message: held };
  }
  const failed = useApproval(ledger, root, state.question.id, ask, "supervisor");
  return failed ? { allow: false, message: failed } : { allow: true };
}

/** Timed snapshots of every worktree agents work in, and the daily prune. */
export function backupTick(ledger: Ledger, root: string, config: OrchidConfig, now = new Date()): number {
  const places = new Set<string>();
  for (const a of ledger.listAgents()) if (a.worktree_path && (a.status === "running" || a.status === "queued")) places.add(a.worktree_path);
  for (const s of ledger.listStreams?.() ?? []) if (s.worktree && s.status !== "merged") places.add(s.worktree);
  let n = 0;
  for (const p of places) {
    if (!existsSync(p)) continue;
    if (backupNow(ledger, root, p, { now, maxFileMb: config.backups.maxFileMb, onRebuild: (why) => ledger.logEvent("backup.index_rebuilt", { place: p, why }, "supervisor") })?.stored) n++;
  }
  const day = now.toISOString().slice(0, 10);
  if (ledger.getSetting("backups.pruned") !== day) {
    pruneBackups(ledger, root, config.backups.retentionDays, now);
    ledger.setSetting("backups.pruned", day);
  }
  return n;
}
