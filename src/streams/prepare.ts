import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { normalizePath } from "../git/worktrees.js";
import { osProcessProbe, type ProcessProbe } from "../jobs/queue.js";
import { runJob, type RunJobOptions } from "../jobs/run.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * Preparing a fresh stream worktree (bug #1). `git worktree add` leaves no node_modules, so the
 * first build or test in a new stream failed on missing packages (TS2688). The project's
 * `worktreeSetup` commands run once per worktree, as `build` jobs through the machine-wide queue,
 * and the outcome is kept in the ledger so neither a later `stream open` nor `orchid run` repeats
 * them. Nothing is deleted, and the main checkout is never touched.
 */

/** Installs are heavy, like builds. */
export const SETUP_KIND = "build";

/** `orchid run`'s exit code when the worktree's setup failed and the command was not run (EX_CONFIG). */
export const EXIT_SETUP_FAILED = 78;

export interface SetupRecord {
  /** "running" is a claim: one process is setting the worktree up, the others wait for it. */
  status: "running" | "passed" | "failed";
  /** Which worktree this is about: a worktree removed and added again at the same path is another one. */
  identity: string;
  commands: string[];
  failed?: { command: string; exitCode: number };
  /** Ledger runs, one per command that ran. */
  runs: number[];
  stream?: string;
  pid?: number;
  pidToken?: string | null;
  at: string;
}

export type FinishedRecord = SetupRecord & { status: "passed" | "failed" };

export type PrepareOutcome =
  | { state: "none" }
  | { state: "skipped"; reason: string }
  | { state: "recorded"; record: FinishedRecord }
  | { state: "ran"; record: FinishedRecord }
  /** "slot": no build slot in time. "busy": another process was still setting it up. */
  | { state: "timeout"; why: "slot" | "busy" };

const settingKey = (worktree: string) => `worktree.setup:${normalizePath(worktree)}`;

/**
 * What changes when a worktree is made again at the same path. A linked worktree's `.git` file is
 * written once by `git worktree add` and never again, so its inode and mtime name it; for a `.git`
 * folder (a separate clone), whose mtime moves with every commit, its birth time.
 */
export function worktreeIdentity(worktree: string): string {
  const dotgit = path.join(worktree, ".git");
  try {
    const s = statSync(dotgit, { bigint: true });
    return s.isDirectory() ? `dir:${s.ino}:${s.birthtimeNs}` : `file:${s.ino}:${s.mtimeNs}`;
  } catch {
    const s = statSync(worktree, { bigint: true });
    return `none:${s.ino}:${s.birthtimeNs}`;
  }
}

function readRecord(ledger: Ledger, worktree: string): SetupRecord | undefined {
  const raw = ledger.getSetting(settingKey(worktree));
  return raw ? (JSON.parse(raw) as SetupRecord) : undefined;
}

/** This worktree's finished setup, if it ran here (not in an earlier worktree at the same path). */
export function setupRecord(ledger: Ledger, worktree: string): FinishedRecord | undefined {
  const r = readRecord(ledger, worktree);
  return r && r.status !== "running" && r.identity === worktreeIdentity(worktree) ? (r as FinishedRecord) : undefined;
}

export interface PrepareOptions extends Omit<RunJobOptions, "kind" | "command" | "cwd" | "task_id" | "repeating"> {
  worktree: string;
  /** Run again although the ledger has a record (`orchid stream setup`). */
  force?: boolean;
  /** Tells a live claim from one left by a process that died. */
  probe?: ProcessProbe;
}

/**
 * Run the configured setup in a stream worktree unless the ledger says it already ran there. Two
 * runs started at once in a fresh worktree must not both install (the second `npm ci` deletes
 * node_modules under the first one's command), so the first takes a claim in one immediate
 * transaction and the others wait for its outcome. Runs carry no task, so a failed install neither
 * sends a task back nor counts toward its repeat limit.
 */
export async function prepareWorktree(o: PrepareOptions): Promise<PrepareOutcome> {
  const commands = o.config.worktreeSetup ?? [];
  if (!commands.length) return { state: "none" };
  if (normalizePath(o.worktree) === normalizePath(o.project)) return { state: "skipped", reason: "it is the main checkout" };
  if (!existsSync(o.worktree)) return { state: "skipped", reason: `${o.worktree} does not exist` };
  const probe = o.probe ?? osProcessProbe;
  const identity = worktreeIdentity(o.worktree);
  const key = settingKey(o.worktree);
  const claim = (force: boolean): { take: true; before?: SetupRecord } | { take: false; done?: FinishedRecord } =>
    o.ledger.db
      .transaction(() => {
        const r = readRecord(o.ledger, o.worktree);
        const mine = r?.identity === identity;
        if (mine && r!.status === "running" && r!.pid && probe.alive(r!.pid, r!.pidToken)) return { take: false as const };
        if (mine && r!.status !== "running" && !force) return { take: false as const, done: r as FinishedRecord };
        const held: SetupRecord = { status: "running", identity, commands, runs: [], pid: process.pid, pidToken: probe.startToken(process.pid) ?? null, at: new Date().toISOString() };
        o.ledger.setSetting(key, JSON.stringify(held));
        return { take: true as const, before: mine && r!.status !== "running" ? r : undefined };
      })
      .immediate();

  const waitMinutes = 2 * (o.config.jobKinds[SETUP_KIND]?.maxWaitMinutes ?? 20);
  const deadline = Date.now() + waitMinutes * 60_000;
  let got = claim(Boolean(o.force));
  let announced = false;
  while (!got.take) {
    if (got.done) return { state: "recorded", record: got.done };
    if (!announced) {
      announced = true;
      o.log?.(`Another orchid process is setting up ${o.worktree}; waiting for it.`);
    }
    if (Date.now() >= deadline) return { state: "timeout", why: "busy" };
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    // The setup this process waited for just ran: its outcome stands, even for a forced rerun.
    got = claim(false);
  }

  const runs: number[] = [];
  let failed: SetupRecord["failed"];
  for (const command of commands) {
    const result = await runJob({ ...o, kind: SETUP_KIND, command, cwd: o.worktree });
    if (result.timedOut) {
      // No slot in time is not a failed install: put back what was there, so the next open or run tries again.
      o.ledger.setSetting(key, got.before ? JSON.stringify(got.before) : undefined);
      return { state: "timeout", why: "slot" };
    }
    if (result.runId !== undefined) runs.push(result.runId);
    if (result.exitCode !== 0) {
      failed = { command, exitCode: result.exitCode };
      break;
    }
  }
  const record: FinishedRecord = {
    status: failed ? "failed" : "passed",
    identity,
    commands,
    ...(failed ? { failed } : {}),
    runs,
    ...(o.stream_id ? { stream: o.stream_id } : {}),
    at: new Date().toISOString(),
  };
  o.ledger.setSetting(key, JSON.stringify(record));
  o.ledger.logEvent("worktree.setup", { worktree: normalizePath(o.worktree), stream: o.stream_id ?? null, status: record.status, runs, failed: failed ?? null });
  return { state: "ran", record };
}

/**
 * The stream worktree holding `cwd`, the folder the command will run in. The named stream wins when
 * several contain it (nested worktrees), else the innermost.
 */
export function streamWorktreeFor(ledger: Ledger, cwd: string, streamId?: string): { worktree: string; stream: string } | undefined {
  const here = normalizePath(cwd);
  const holding = ledger
    .listStreams()
    .filter((s) => s.worktree && (here === normalizePath(s.worktree) || here.startsWith(normalizePath(s.worktree) + path.sep)))
    .sort((a, b) => Number(b.id === streamId) - Number(a.id === streamId) || normalizePath(b.worktree!).length - normalizePath(a.worktree!).length);
  const s = holding[0];
  return s ? { worktree: s.worktree!, stream: s.id } : undefined;
}

export const rerunHint = (stream: string) => `orchid stream setup ${stream}`;

/** Which command failed, where its log is, and how to run it again. */
export function describeFailedSetup(ledger: Ledger, record: FinishedRecord, stream: string): string {
  const lastRun = record.runs.length ? ledger.getRun(record.runs[record.runs.length - 1]!) : undefined;
  const where = lastRun ? ` (run #${lastRun.id}${lastRun.log_path ? `, log ${lastRun.log_path}` : ""})` : "";
  const what = record.failed ? `"${record.failed.command}" exited ${record.failed.exitCode}` : "it did not finish";
  return `Setting up stream ${stream}'s worktree failed: ${what}${where}, so its dependencies may be missing. Fix the cause, then run the setup again with: ${rerunHint(stream)}`;
}

/** Said instead of running a command when setup could not finish in time. */
export function describeSetupTimeout(why: "slot" | "busy", stream: string): string {
  const cause = why === "slot" ? "found no build slot in time" : "is still running in another orchid process";
  return `Setting up stream ${stream}'s worktree ${cause}, so its dependencies may be missing. Try the run again later, or set it up now with: ${rerunHint(stream)}`;
}
