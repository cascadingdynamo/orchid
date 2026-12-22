import { createHash } from "node:crypto";
import { redactSecrets } from "../ledger/redact.js";
import { wrapCommand, type SandboxConfig } from "../sandbox/sandbox.js";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { recordBug } from "../bugs/bugs.js";
import { describeMixed, mixedCause, mixedResults, noteMissingDependency } from "../bugs/mixed.js";
import type { OrchidConfig } from "../config.js";
import { readGitState, type GitState, type GitStateReader } from "../git/git-state.js";
import type { Ledger, Run } from "../ledger/ledger.js";
import { checkRepeatedFailure } from "../streams/heal.js";
import { noteRunBase } from "../streams/landed.js";
import type { JobQueue, JobRank } from "./queue.js";
import { projectExec } from "./exec.js";
import { onCI } from "../env/ci.js";

/** Exit code when no slot came free in time (EX_TEMPFAIL, as heavy-lock scripts use). */
export const EXIT_WAIT_TIMEOUT = 75;

export interface RunJobOptions {
  kind: string;
  command: string;
  cwd: string;
  /** The project's name in the machine-wide queue (its root path). */
  project: string;
  /** Folder for run logs (`.orchid/runs`). */
  logDir: string;
  config: OrchidConfig;
  ledger: Ledger;
  queue: JobQueue;
  task_id?: string;
  stream_id?: string;
  env?: NodeJS.ProcessEnv;
  /** How often a waiting job checks for a slot. */
  pollMs?: number;
  /** How often free memory is read while the command runs, for the kind's peak. Default 1000. */
  sampleMs?: number;
  /** Part of `orchid run --repeat`, which sums up mixed results itself. */
  repeating?: boolean;
  /** Progress lines for the person or agent running it. */
  log?: (line: string) => void;
  /** Where the command's output goes besides the log file. Default: this process's stdout and stderr. */
  echo?: boolean;
  git?: GitStateReader;
  /** Run the command in the stream's sandbox (the ledger keeps the command as typed). */
  sandbox?: { name: string; sandbox: SandboxConfig; worktree: string; repo: string };
}

export interface RunJobResult {
  exitCode: number;
  runId?: number;
  waitedMs: number;
  timedOut?: boolean;
}

/** Turn `orchid run test -- npm test` arguments back into one shell command. */
export function joinCommand(args: string[]): string {
  if (args.length === 1) return args[0]!;
  return args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** Where the task stands in line, from the ledger. */
export function rankFor(ledger: Ledger, taskId?: string): JobRank {
  const task = taskId ? ledger.getTask(taskId) : undefined;
  if (!task) return { urgency: 2, priority: 0 };
  const urgency = task.severity === "critical" ? 0 : task.status === "verifying" ? 1 : 2;
  return { urgency, priority: task.priority };
}

/**
 * Wait for a slot in the kind's pool, run the command, record it in the ledger.
 * Inside another `orchid run` (ORCHID_JOB_HELD) or on CI (src/env/ci.ts) the queue is skipped, but
 * the run is still recorded.
 */
export async function runJob(options: RunJobOptions): Promise<RunJobResult> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const kind = options.config.jobKinds[options.kind];
  if (!kind) {
    throw new Error(`Unknown job kind "${options.kind}". Configured kinds: ${Object.keys(options.config.jobKinds).join(", ")}.`);
  }
  const slots = options.config.pools[kind.pool] ?? 1;
  const skipQueue = env.ORCHID_JOB_HELD === "1" || onCI(env);
  const start = Date.now();
  let jobId: number | undefined;

  if (!skipQueue) {
    jobId = options.queue.enqueue({
      pool: kind.pool,
      slots,
      kind: options.kind,
      project: options.project,
      command: options.command,
      cwd: options.cwd,
      task_id: options.task_id,
      rank: rankFor(options.ledger, options.task_id),
    });
    const deadline = start + (kind.maxWaitMinutes ?? 20) * 60_000;
    let announced = false;
    try {
      while (!options.queue.tryAcquire(jobId, { minFreeMb: kind.minFreeMb, headroomMb: kind.headroomMb })) {
        if (!announced) {
          announced = true;
          const reason = options.queue.get(jobId)?.wait_reason;
          const ahead = options.queue.list().filter((j) => j.pool === kind.pool && j.id !== jobId);
          log(`orchid run: ${reason ? `${reason} before it starts` : `waiting for a "${kind.pool}" slot (${ahead.length} job(s) ahead or running)`}. Check with: orchid run --queue`);
        }
        if (Date.now() >= deadline) {
          const reason = options.queue.get(jobId)?.wait_reason;
          options.queue.release(jobId);
          const minutes = kind.maxWaitMinutes ?? 20;
          log(`orchid run: ${reason ? `no memory for a ${options.kind} run after ${minutes} minutes: ${reason.replace(/^waiting for /, "needed ")}` : `no "${kind.pool}" slot after ${minutes} minutes`}; giving up (exit ${EXIT_WAIT_TIMEOUT}). Try again later.`);
          options.ledger.logEvent("run.wait_timeout", { kind: options.kind, task_id: options.task_id ?? null, command: redactSecrets(options.command) });
          return { exitCode: EXIT_WAIT_TIMEOUT, waitedMs: Date.now() - start, timedOut: true };
        }
        await sleep(options.pollMs ?? 500);
      }
    } catch (err) {
      options.queue.release(jobId);
      throw err;
    }
  }
  const waitedMs = Date.now() - start;
  // Whatever fails between taking the slot and giving it back, the slot is given back: in the
  // daemon the job's pid is the daemon's, which the queue's reaper never sees die.
  try {

    // A state git can't read records no commit, so the run is not evidence (#322 review).
    // A tree git couldn't read is recorded as that, with why (#537), never as a dirty one.
    const read = (options.git ?? readGitState)(options.cwd);
    const git: GitState = read.ok ? read.out : { problem: read.why };
    mkdirSync(options.logDir, { recursive: true });
    const run = options.ledger.startRun({
      task_id: options.task_id,
      stream_id: options.stream_id,
      kind: options.kind,
      command: options.command,
      cwd: options.cwd,
      branch: git.branch,
      commit_sha: git.commit,
      clean: git.clean,
      tree_problem: git.problem,
    });
    noteRunBase(options.ledger, run.id, git.commit, options.cwd, options.config);
    const logPath = path.join(options.logDir, `${run.id}.log`);
    options.ledger.db.prepare("UPDATE runs SET log_path = ? WHERE id = ?").run(logPath, run.id);

    const ran = Date.now();
    const file = createWriteStream(logPath);
    const actual = options.sandbox ? wrapCommand(options.sandbox.sandbox, options.command, { cwd: options.cwd, worktree: options.sandbox.worktree, repo: options.sandbox.repo }) : options.command;
    if (options.sandbox) file.write(`[orchid] in the ${options.sandbox.name} sandbox\n`);
    // Peak memory: how far free memory falls below where it was at the start, read every second.
    // Cross-platform (the queue's available-memory reading), but it counts whatever else grew meanwhile, other jobs included,
    // so it errs high; a run shorter than one reading records nothing.
    const freeAtStart = jobId !== undefined ? options.queue.freeMb() : 0;
    let lowestFree: number | undefined;
    const sampler = jobId !== undefined
      ? setInterval(() => {
          const free = options.queue.freeMb();
          lowestFree = lowestFree === undefined ? free : Math.min(lowestFree, free);
        }, options.sampleMs ?? 1000)
      : undefined;
    let exitCode: number;
    try {
      // Here, or in the agent's own shell when the daemon carries out an agent's command (src/jobs/exec.ts).
      exitCode = await projectExec().run(actual, {
        cwd: options.cwd,
        baseEnv: env,
        extraEnv: { ORCHID_JOB_HELD: "1", ...(options.task_id ? { ORCHID_TASK_ID: options.task_id } : {}) },
        echo: options.echo !== false,
        onStdout: (d) => file.write(d),
        onStderr: (d) => file.write(d),
        onStart: (pid) => {
          if (jobId !== undefined) options.queue.setChild(jobId, pid);
        },
      });
    } catch (err) {
      file.write(`orchid run: ${(err as Error).message}\n`);
      exitCode = 1;
    }
    if (sampler) clearInterval(sampler);
    await new Promise<void>((resolve) => file.end(() => resolve()));
    const durationMs = Date.now() - ran;
    const peakMb = lowestFree === undefined ? undefined : Math.max(0, freeAtStart - lowestFree);
    // A commit whose hook ran the checks (a pre-commit that runs check:fast, say): the evidence is
    // for the commit it made, not the one before it.
    if (exitCode === 0 && /^git\s+commit\b/.test(options.command.trim())) {
      const reread = (options.git ?? readGitState)(options.cwd);
      if (!reread.ok) {
        // The commit may have moved and Orchid can't tell: no evidence for any commit, and the row says why.
        options.ledger.db.prepare("UPDATE runs SET clean = NULL, tree_problem = ? WHERE id = ?").run(`after the commit: ${reread.why}`, run.id);
      } else {
        const after: GitState = reread.out;
        if (after.commit && after.commit !== git.commit) {
          const clean = after.clean === undefined ? null : after.clean ? 1 : 0;
          const problem = clean === null ? (after.problem ?? "git did not say whether the tree has changes after the commit") : null;
          options.ledger.db.prepare("UPDATE runs SET commit_sha = ?, branch = ?, clean = ?, tree_problem = ? WHERE id = ?").run(after.commit, after.branch ?? null, clean, problem, run.id);
        }
      }
    }
    const finished = options.ledger.finishRun(run.id, exitCode, durationMs);
    if (jobId !== undefined) options.queue.release(jobId, { durationMs, peakMb });
    let logText = "";
    if (exitCode !== 0) {
      try {
        logText = readFileSync(logPath, "utf8");
      } catch {
        // No log; nothing to fingerprint.
      }
      noteMissingDependency(options.ledger, finished, logText);
    }
    const mixed = finished.clean === 1 ? mixedResults(options.ledger, finished) : undefined;
    if (mixed) {
      // Passed and failed on the same commit: its failures are not shown to be the code's (mixed.ts), so they are not counted.
      // One with uncommitted changes there is not counted either; the bug report marks it.
      options.ledger.db
        .prepare("UPDATE bug_hits SET flaky = 1 WHERE run_id IN (SELECT id FROM runs WHERE kind = ? AND command = ? AND commit_sha = ? AND exit_code != 0)")
        .run(finished.kind, finished.command, finished.commit_sha);
      // Said once per command, commit and cause, and not inside --repeat, which prints its own tally (round 4).
      const cause = mixedCause(mixed);
      const said = `run.mixedsaid:${finished.kind}:${finished.commit_sha}:${createHash("sha256").update(finished.command).digest("hex")}`;
      if (options.ledger.getSetting(said) !== cause) {
        const ids = (runs: Run[]) => runs.map((r) => r.id);
        options.ledger.logEvent("run.mixed", { run: finished.id, task: options.task_id ?? null, kind: finished.kind, commit: finished.commit_sha, cause, failed: ids(mixed.failed), passed: ids(mixed.passed) }, "orchid-run");
        if (!options.repeating) log(`orchid run: ${describeMixed(mixed)} These failures do not count against the task's retries.`);
        options.ledger.setSetting(said, cause);
      }
    }
    if (exitCode !== 0) {
      const bug = recordBug(options.ledger, options.config, {
        text: logText,
        kind: options.kind,
        source: "orchid-run",
        task_id: options.task_id,
        stream_id: options.stream_id,
        run_id: finished.id,
        commit_sha: finished.commit_sha ?? undefined,
        flaky: !!mixed,
      });
      if (bug.action === "escalated") log(`orchid run: this failure (bug #${bug.bug.id}) has now shown up in ${bug.cases.join(", ")}. ${bug.taskId} in the inbox is for finding its root cause once.`);
      else if (bug.action === "reopened") log(`orchid run: bug #${bug.bug.id} was fixed at ${bug.fixedCommit?.slice(0, 10) ?? "an earlier commit"} and is back. It is reopened as ${bug.taskId}.`);
      else if (bug.action === "recurred" && bug.bug.lesson) log(`orchid run: this looks like bug #${bug.bug.id}. Lesson from its fix: ${bug.bug.lesson}`);
    }
    if (exitCode !== 0 && options.task_id) {
      // A failed run sends a task in verifying back to running.
      if (options.ledger.getTask(options.task_id)?.status === "verifying") options.ledger.updateTask(options.task_id, { status: "running" });
      const repeated = mixed ? { escalated: false } : checkRepeatedFailure(options.ledger, options.config, finished);
      if (repeated.escalated) {
        log(`orchid run: ${options.task_id} failed the same way ${options.config.repeatFailureLimit} times in a row. It is paused and the owner is asked (question #${repeated.questionId}). Stop working on it.`);
      }
    }
    const where = git.problem
      ? ` (Orchid couldn't read the tree: ${git.problem}; so it does not count as evidence)`
      : git.commit
        ? ` on ${git.commit.slice(0, 10)}${git.clean ? "" : " (uncommitted changes, so it does not count as evidence)"}`
        : "";
    log(`orchid run: ${options.kind} ${exitCode === 0 ? "passed" : `failed (exit ${exitCode})`} in ${Math.round(durationMs / 100) / 10}s${where}. Run #${run.id}, log ${logPath}`);
    return { exitCode, runId: run.id, waitedMs };
  } finally {
    if (jobId !== undefined) options.queue.release(jobId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
