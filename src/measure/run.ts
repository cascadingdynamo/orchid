import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import { gradeRun, type Grade } from "./grade.js";
import { measureLedger, type LedgerMeasure } from "./ledger.js";
import { findTranscripts, summarizeTranscripts, transcriptsMention, type TranscriptSummary } from "./transcript.js";
import { checkId, loadTask, type MeasureTask } from "./task.js";

/**
 * One measured run (#107): a throwaway repository made from a task's starter, and `run.json`
 * beside it. `prepare` makes both, and a private copy of the task's hidden tests; the owner runs
 * the arm by hand; `collect` grades the result and reads the run's transcripts and ledger.
 * run.json holds paths and numbers only: transcript paths, never their contents.
 */

export interface RunRecord {
  version: 1;
  task: string;
  difficulty: MeasureTask["difficulty"];
  arm: string;
  repeat: number;
  created_at: string;
  /** The run's repository, absolute. */
  repo: string;
  start_commit: string;
  /** The private copy of the task's hidden tests that grading reads. */
  hidden_dir: string;
  collected_at?: string;
  /** The transcript files read, as paths. */
  transcripts?: string[];
  /** The run's ledger, when the arm kept one. */
  ledger?: string;
  metrics?: RunMetrics;
}

export interface RunMetrics {
  grade: Grade;
  transcript: TranscriptSummary;
  ledger: LedgerMeasure | null;
  /**
   * The owner stepping in. With a ledger, the owner's decisions it shows, each once (an Orchid session's later user turns
   * are the supervisor's messages, not the owner's); without one, the typed messages after each
   * session's first.
   */
  interventions: { count: number; source: "ledger" | "transcript" };
  /** First to last transcript timestamp. */
  wallMs: number | null;
  /**
   * Whether a transcript names the hidden tests (their folder, `measure/tasks`, or a hidden file's
   * name): a sign the agent read them. Only the answer is kept.
   */
  hiddenTestsSeen: boolean;
}

export function readRun(runDir: string): RunRecord {
  return JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8")) as RunRecord;
}

function writeRun(runDir: string, run: RunRecord): void {
  writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
}

/**
 * `dir` and every folder above it hold no `.git` and no CLAUDE.md: Claude Code reads the CLAUDE.md
 * files above where it starts, and a run inside another repository would be part of it.
 */
export function checkOutsideRepos(dir: string): void {
  let d = path.resolve(dir);
  for (;;) {
    for (const name of [".git", "CLAUDE.md"]) {
      if (existsSync(path.join(d, name))) throw new Error(`Runs must live outside any repository or CLAUDE.md folder, and ${path.join(d, name)} is above ${path.resolve(dir)}. Pick another --out.`);
    }
    const up = path.dirname(d);
    if (up === d) return;
    d = up;
  }
}

/**
 * Copy the task's hidden tests to `<privateDir>/<task>/hidden`, readable by this user only (0700),
 * replacing an older copy. Grading reads them from there, not from this repository.
 */
export function privateHidden(task: MeasureTask, privateDir: string): string {
  const dir = path.join(path.resolve(privateDir), task.id, "hidden");
  mkdirSync(path.resolve(privateDir), { recursive: true, mode: 0o700 });
  chmodSync(path.resolve(privateDir), 0o700);
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(task.dir, "hidden"), dir, { recursive: true });
  for (const d of [path.dirname(dir), dir]) chmodSync(d, 0o700);
  return dir;
}

export interface PrepareOptions {
  /** Where the private copies of the hidden tests go (~/orchid-measure-private in the script). */
  privateDir: string;
  now?: () => Date;
}

/**
 * Make a run folder `<out>/<task>-<arm>-<NN>` with `repo/` (the starter and SPEC.md, committed on
 * main), PROMPT.md (outside the repository) and run.json, and refresh the private hidden tests.
 */
export function prepareRun(task: MeasureTask, arm: string, out: string, options: PrepareOptions): string {
  checkId(arm, "An arm");
  checkId(task.id, "A task id");
  checkOutsideRepos(out);
  const hiddenDir = privateHidden(task, options.privateDir);
  mkdirSync(out, { recursive: true });
  const prefix = `${task.id}-${arm}-`;
  const taken = readdirSync(out).filter((d) => d.startsWith(prefix)).map((d) => Number(d.slice(prefix.length)));
  const repeat = Math.max(0, ...taken.filter(Number.isInteger)) + 1;
  const runDir = path.join(out, `${prefix}${String(repeat).padStart(2, "0")}`);
  const repo = path.join(runDir, "repo");
  cpSync(path.join(task.dir, task.starter), repo, { recursive: true });
  cpSync(path.join(task.dir, "spec.md"), path.join(repo, "SPEC.md"));
  const git = (...args: string[]) => String(execGit(args, { cwd: repo, encoding: "utf8" })).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Measure");
  git("config", "user.email", "measure@example.invalid");
  git("add", "-A");
  git("commit", "-q", "-m", `Starter for ${task.id}`);
  writeFileSync(path.join(runDir, "PROMPT.md"), `${task.prompt}\n`);
  writeRun(runDir, {
    version: 1,
    task: task.id,
    difficulty: task.difficulty,
    arm,
    repeat,
    created_at: (options.now ?? (() => new Date()))().toISOString(),
    repo,
    start_commit: git("rev-parse", "HEAD"),
    hidden_dir: hiddenDir,
  });
  return runDir;
}

export interface CollectOptions {
  /** Where the task folders are (measure/tasks). */
  tasksDir: string;
  /** Claude Code's projects folder (~/.claude/projects); tests pass a fixture folder. */
  projectsDir: string;
  /** Transcripts to read as well as those found. */
  transcripts?: string[];
  /** The run's ledger; default `<repo>/.orchid/orchid.db` when it exists. */
  ledger?: string;
  /**
   * The owner says the arm is stopped (Orchid stopped, the session ended). Required to read a
   * ledger: a copy taken while Orchid still writes it can mix two moments.
   */
  armStopped?: boolean;
  timeoutMs?: number;
  now?: () => Date;
}

/** Grade the run and read its transcripts and ledger into run.json. Collecting again replaces the last result. */
export async function collectRun(runDir: string, options: CollectOptions): Promise<RunRecord> {
  const run = readRun(runDir);
  checkId(run.task, "A run's task");
  checkId(run.arm, "A run's arm");
  const task = loadTask(path.join(options.tasksDir, run.task));
  const defaultLedger = path.join(run.repo, ".orchid", "orchid.db");
  const ledgerFile = options.ledger ?? (existsSync(defaultLedger) ? defaultLedger : undefined);
  if (ledgerFile && !options.armStopped) throw new Error(`The run has a ledger (${ledgerFile}). Stop the arm first (stop Orchid, end the session), then collect with --stopped.`);
  const ledger = ledgerFile ? measureLedger(ledgerFile) : null;
  const found = findTranscripts(options.projectsDir, { cwds: [run.repo], sessionIds: ledger?.sessionIds ?? [] });
  const transcripts = [...new Set([...found, ...(options.transcripts ?? []).map((t) => path.resolve(t))])].sort();
  const transcript = summarizeTranscripts(transcripts);
  const hiddenNames = readdirSync(run.hidden_dir);
  const hiddenTestsSeen = transcriptsMention(transcripts, ["hidden/", "hidden\\", "measure/tasks", "orchid-measure-private", ...hiddenNames]);
  const grade = await gradeRun(task, run.repo, run.start_commit, { hiddenDir: run.hidden_dir, timeoutMs: options.timeoutMs });
  const wallMs = transcript.firstTs && transcript.lastTs ? Date.parse(transcript.lastTs) - Date.parse(transcript.firstTs) : null;
  const interventions = ledger ? { count: ledger.interventions, source: "ledger" as const } : { count: transcript.interventions, source: "transcript" as const };
  const done: RunRecord = {
    ...run,
    collected_at: (options.now ?? (() => new Date()))().toISOString(),
    transcripts,
    ...(ledgerFile ? { ledger: path.resolve(ledgerFile) } : {}),
    metrics: { grade, transcript, ledger, interventions, wallMs, hiddenTestsSeen },
  };
  writeRun(runDir, done);
  return done;
}

/** Every run.json under `runsDir` (one folder deep). */
export function listRuns(runsDir: string): RunRecord[] {
  return readdirSync(runsDir)
    .filter((d) => existsSync(path.join(runsDir, d, "run.json")))
    .sort()
    .map((d) => readRun(path.join(runsDir, d)));
}
