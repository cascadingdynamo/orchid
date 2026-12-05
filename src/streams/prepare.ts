import { existsSync } from "node:fs";
import path from "node:path";
import { normalizePath } from "../git/worktrees.js";
import { EXIT_WAIT_TIMEOUT, runJob, type RunJobOptions } from "../jobs/run.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * Preparing a fresh stream worktree (bug #1). `git worktree add` leaves no node_modules, so the
 * first build or test in a new stream failed on missing packages (TS2688). The project's
 * `worktreeSetup` commands run once per worktree, as `build` jobs through the machine-wide queue,
 * and the outcome is kept in the ledger so neither a later `stream open` nor `orchid run` repeats
 * them. Nothing is deleted, and the main checkout is never touched.
 */

/** The queue kind setup runs as: installs are heavy, like builds. */
export const SETUP_KIND = "build";

/** `orchid run`'s exit code when the worktree's setup failed and the command was not run (EX_CONFIG). */
export const EXIT_SETUP_FAILED = 78;

export interface SetupRecord {
  status: "passed" | "failed";
  commands: string[];
  /** The command that failed, and its exit code. */
  failed?: { command: string; exitCode: number };
  /** Ledger runs, one per command that ran. */
  runs: number[];
  stream?: string;
  at: string;
}

export type PrepareOutcome =
  | { state: "none" }
  | { state: "skipped"; reason: string }
  | { state: "recorded"; record: SetupRecord }
  | { state: "ran"; record: SetupRecord }
  | { state: "timeout" };

const settingKey = (worktree: string) => `worktree.setup:${normalizePath(worktree)}`;

/** What the ledger says about this worktree's setup, if it ever ran. */
export function setupRecord(ledger: Ledger, worktree: string): SetupRecord | undefined {
  const raw = ledger.getSetting(settingKey(worktree));
  return raw ? (JSON.parse(raw) as SetupRecord) : undefined;
}

export interface PrepareOptions extends Omit<RunJobOptions, "kind" | "command" | "cwd" | "task_id" | "repeating"> {
  worktree: string;
  /** Run again although the ledger has a record (`orchid stream setup`). */
  force?: boolean;
}

/**
 * Run the configured setup in a stream worktree unless the ledger says it already ran there. Runs
 * carry no task, so a failed install neither sends a task back nor counts toward its repeat limit.
 */
export async function prepareWorktree(o: PrepareOptions): Promise<PrepareOutcome> {
  const commands = o.config.worktreeSetup ?? [];
  if (!commands.length) return { state: "none" };
  if (normalizePath(o.worktree) === normalizePath(o.project)) return { state: "skipped", reason: "it is the main checkout" };
  if (!existsSync(o.worktree)) return { state: "skipped", reason: `${o.worktree} does not exist` };
  const before = setupRecord(o.ledger, o.worktree);
  if (before && !o.force) return { state: "recorded", record: before };

  const runs: number[] = [];
  let failed: SetupRecord["failed"];
  for (const command of commands) {
    const result = await runJob({ ...o, kind: SETUP_KIND, command, cwd: o.worktree });
    // No slot in time is not a failed install: leave no record, so the next open or run tries again.
    if (result.timedOut || result.exitCode === EXIT_WAIT_TIMEOUT) return { state: "timeout" };
    if (result.runId !== undefined) runs.push(result.runId);
    if (result.exitCode !== 0) {
      failed = { command, exitCode: result.exitCode };
      break;
    }
  }
  const record: SetupRecord = {
    status: failed ? "failed" : "passed",
    commands,
    ...(failed ? { failed } : {}),
    runs,
    ...(o.stream_id ? { stream: o.stream_id } : {}),
    at: new Date().toISOString(),
  };
  o.ledger.setSetting(settingKey(o.worktree), JSON.stringify(record));
  o.ledger.logEvent("worktree.setup", { worktree: normalizePath(o.worktree), stream: o.stream_id ?? null, status: record.status, runs, failed: failed ?? null });
  return { state: "ran", record };
}

/** The stream worktree `cwd` is in: the named stream's, else any stream's that contains it. */
export function streamWorktreeFor(ledger: Ledger, cwd: string, streamId?: string): { worktree: string; stream: string } | undefined {
  const named = streamId ? ledger.getStream(streamId) : undefined;
  if (named?.worktree) return { worktree: named.worktree, stream: named.id };
  const here = normalizePath(cwd);
  for (const s of ledger.listStreams()) {
    if (!s.worktree) continue;
    const wt = normalizePath(s.worktree);
    if (here === wt || here.startsWith(wt + path.sep)) return { worktree: s.worktree, stream: s.id };
  }
  return undefined;
}

/** The rerun command for a stream's setup. */
export const rerunHint = (stream: string) => `orchid stream setup ${stream}`;

/** Said when setup failed: which command, where its log is, and how to run it again. */
export function describeFailedSetup(ledger: Ledger, record: SetupRecord, stream: string): string {
  const lastRun = record.runs.length ? ledger.getRun(record.runs[record.runs.length - 1]!) : undefined;
  const where = lastRun ? ` (run #${lastRun.id}${lastRun.log_path ? `, log ${lastRun.log_path}` : ""})` : "";
  const what = record.failed ? `"${record.failed.command}" exited ${record.failed.exitCode}` : "it did not finish";
  return `Setting up stream ${stream}'s worktree failed: ${what}${where}, so its dependencies may be missing. Fix the cause, then run the setup again with: ${rerunHint(stream)}`;
}
