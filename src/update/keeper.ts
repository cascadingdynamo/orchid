import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { CLOSED_PIPE_EXIT } from "../cli/pipes.js";
import { EXIT_CONFIG } from "../setup/setup-problem.js";
import { currentUpdateRecord } from "./record.js";
import { knownLedgers, newestBackupSince } from "./schema-guard.js";
import { applyUpdate, RESTART_CODE, rollback, writeUpdateState, type Shell, type UpdateState } from "./update.js";

/**
 * The keeper: `orchid supervise` starts the daemon as a child process and stays out of the way.
 * When the child exits with RESTART_CODE (an update is ready and the orchestrator checkpointed),
 * the keeper applies the update and starts the new version. When the new version exits with an
 * error within `healthyMs`, the keeper rolls the checkout back, restores ledger backups taken
 * since the update, and starts the old version again. Its own code is the version it started
 * with, which is fine: it only spawns, waits and runs git and npm.
 */

export interface KeeperDeps {
  /** Start the daemon child and resolve with its exit code (null for a signal). */
  spawnChild(): Promise<number | null>;
  shell: Shell;
  root: string;
  env: NodeJS.ProcessEnv;
  log(text: string): void;
  now?: () => number;
  /** A new version that exits with an error sooner than this after an update is rolled back. Default 2 minutes. */
  healthyMs?: number;
  /** Stop after this many restarts without an update (a crash loop). Default 5. */
  maxCrashRestarts?: number;
  /** The project roots the daemon runs: their ledgers count, with every project the account database knows, before a rollback (#488). */
  projects?: string[];
}

/** Copy back the newest backup of each ledger taken after `since` (a migration the old version cannot read). */
export function restoreLedgerBackups(projects: string[], since: number, log: (t: string) => void): void {
  for (const root of projects) {
    const backup = newestBackupSince(root, since);
    if (!backup) continue;
    const dir = path.dirname(backup);
    const db = path.join(root, ".orchid", "orchid.db");
    // The ledger being replaced is kept, with its WAL, beside the backups (Orchid deletes nothing).
    const kept = path.join(dir, `replaced-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    mkdirSync(kept, { recursive: true });
    for (const ext of ["", "-wal", "-shm"]) if (existsSync(db + ext)) renameSync(db + ext, path.join(kept, path.basename(db) + ext));
    copyFileSync(backup, db);
    log(`Restored ${root}'s ledger from ${path.basename(backup)}.`);
  }
}

export async function runKeeper(deps: KeeperDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const healthyMs = deps.healthyMs ?? 120_000;
  let crashes = 0;
  for (;;) {
    const started = now();
    const code = await deps.spawnChild();
    // Only a record that still describes the install is acted on; a stale one is dropped and said once (#488).
    const record = currentUpdateRecord(deps.shell, deps.root, deps.env, { drop: true });
    for (const note of [record.dropped, record.unverified]) if (note) deps.log(note);
    const state = record.state;
    // A setup problem the owner must fix (src/setup/setup-problem.ts) stops the keeper, and is checked
    // first: the update did not cause it, so it is never rolled back for it.
    if (code === EXIT_CONFIG) {
      deps.log("Orchid stopped on a setup problem, so the keeper does not restart it.");
      return EXIT_CONFIG;
    }
    // The update just applied failed early: roll back.
    // A closed output pipe (141) says nothing about the version: it is restarted below, never rolled back.
    if (state?.status === "applied" && code !== 0 && code !== RESTART_CODE && code !== CLOSED_PIPE_EXIT && now() - started < healthyMs) {
      deps.log(`Orchid ${state.to.slice(0, 7)} exited with ${code} right after the update; rolling back to ${state.from.slice(0, 7)}.`);
      const since = state.appliedAt ? Date.parse(state.appliedAt) : undefined;
      const projects = state.projects ?? [];
      const ledgers = () => knownLedgers(deps.env, [...(deps.projects ?? []), ...projects], since === undefined ? undefined : { projects, since });
      const back = rollback(deps.shell, deps.root, state.from, { skipBuild: state.pluginOnly, ledgers });
      for (const l of back.log) deps.log(l);
      if (back.ok && since !== undefined) restoreLedgerBackups(projects, since, deps.log);
      const why = back.ok ? "" : back.refused ? `; not rolled back: ${back.refused}` : `; rollback failed: ${back.error}`;
      writeUpdateState({ ...state, status: back.ok ? "rolled-back" : "failed", error: `exited with ${code} after starting${why}`, announced: false }, deps.env);
      if (!back.ok) return 1;
      continue;
    }
    if (state?.status === "applied" && now() - started >= healthyMs) writeUpdateState({ ...state, status: "done" }, deps.env);
    if (code === RESTART_CODE) {
      crashes = 0;
      if (state?.status === "ready") applyReady(state, deps);
      continue;
    }
    if (code === 0 || code === null) return 0;
    // A crash with no update in flight: restart a few times, then give up.
    if (++crashes > (deps.maxCrashRestarts ?? 5)) {
      deps.log(`Orchid exited with ${code} ${crashes} times in a row; the keeper stops. Check the log above.`);
      return code;
    }
    deps.log(code === CLOSED_PIPE_EXIT ? `Orchid exited with ${code}: its output pipe closed; restarting (${crashes}).` : `Orchid exited with ${code}; restarting (${crashes}).`);
  }
}

/** Apply a ready update and record the outcome for the next daemon to announce. */
export function applyReady(state: UpdateState, deps: Pick<KeeperDeps, "shell" | "root" | "env" | "log" | "projects">): void {
  deps.log(`Applying the Orchid update ${state.from.slice(0, 7)} → ${state.to.slice(0, 7)}.`);
  const ledgers = () => knownLedgers(deps.env, [...(deps.projects ?? []), ...(state.projects ?? [])]);
  const r = applyUpdate(deps.shell, { root: deps.root, from: state.from, to: state.to, pluginOnly: state.pluginOnly, kind: state.kind }, ledgers);
  for (const l of r.log) deps.log(l);
  const next: UpdateState = r.ok
    ? { ...state, status: "applied", appliedAt: new Date().toISOString(), announced: false }
    : { ...state, status: r.rolledBack ? "rolled-back" : "failed", error: r.error, announced: false };
  writeUpdateState(next, deps.env);
}
