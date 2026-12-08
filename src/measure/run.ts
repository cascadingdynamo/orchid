import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import { gradeRun, type Grade } from "./grade.js";
import { measureLedger, type LedgerMeasure } from "./ledger.js";
import { findTranscripts, summarizeTranscripts, type TranscriptSummary } from "./transcript.js";
import { loadTask, type MeasureTask } from "./task.js";

/**
 * One measured run (#107): a throwaway repository made from a task's starter, and `run.json`
 * beside it. `prepare` makes both; the owner runs the arm by hand; `collect` grades the result and
 * reads the run's transcripts and ledger. run.json holds paths and numbers only: transcript paths,
 * never their contents.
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
   * The owner stepping in. With a ledger, its owner events (an Orchid session's later user turns
   * are the supervisor's messages, not the owner's); without one, the user turns after the prompt.
   */
  interventions: { count: number; source: "ledger" | "transcript" };
  /** First to last transcript timestamp. */
  wallMs: number | null;
}

const ARM = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function readRun(runDir: string): RunRecord {
  return JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8")) as RunRecord;
}

function writeRun(runDir: string, run: RunRecord): void {
  writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
}

/**
 * Make a run folder `<out>/<task>-<arm>-<NN>` with `repo/` (the starter and SPEC.md, committed on
 * main), PROMPT.md (outside the repository) and run.json. `out` should be outside any other
 * repository: Claude Code reads CLAUDE.md files from the folders above where it starts.
 */
export function prepareRun(task: MeasureTask, arm: string, out: string, now: () => Date = () => new Date()): string {
  if (!ARM.test(arm)) throw new Error(`An arm is a short lower-case name (letters, digits, "-"), such as claude-code or orchid; got "${arm}".`);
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
    created_at: now().toISOString(),
    repo,
    start_commit: git("rev-parse", "HEAD"),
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
  timeoutMs?: number;
  now?: () => Date;
}

/** Grade the run and read its transcripts and ledger into run.json. Collecting again replaces the last result. */
export function collectRun(runDir: string, options: CollectOptions): RunRecord {
  const run = readRun(runDir);
  const task = loadTask(path.join(options.tasksDir, run.task));
  const defaultLedger = path.join(run.repo, ".orchid", "orchid.db");
  const ledgerFile = options.ledger ?? (existsSync(defaultLedger) ? defaultLedger : undefined);
  const ledger = ledgerFile ? measureLedger(ledgerFile) : null;
  const found = findTranscripts(options.projectsDir, { cwds: [run.repo], sessionIds: ledger?.sessionIds ?? [] });
  const transcripts = [...new Set([...found, ...(options.transcripts ?? []).map((t) => path.resolve(t))])].sort();
  const transcript = summarizeTranscripts(transcripts);
  const grade = gradeRun(task, run.repo, run.start_commit, { timeoutMs: options.timeoutMs });
  const wallMs = transcript.firstTs && transcript.lastTs ? Date.parse(transcript.lastTs) - Date.parse(transcript.firstTs) : null;
  const interventions = ledger
    ? { count: ledger.interventions, source: "ledger" as const }
    : { count: Math.max(0, transcript.userTurns - 1), source: "transcript" as const };
  const done: RunRecord = {
    ...run,
    collected_at: (options.now ?? (() => new Date()))().toISOString(),
    transcripts,
    ...(ledgerFile ? { ledger: path.resolve(ledgerFile) } : {}),
    metrics: { grade, transcript, ledger, interventions, wallMs },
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
