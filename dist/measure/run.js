import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import { gradeRun } from "./grade.js";
import { measureLedger } from "./ledger.js";
import { findTranscripts, summarizeTranscripts } from "./transcript.js";
import { loadTask } from "./task.js";
const ARM = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function readRun(runDir) {
    return JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
}
function writeRun(runDir, run) {
    writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
}
/**
 * Make a run folder `<out>/<task>-<arm>-<NN>` with `repo/` (the starter and SPEC.md, committed on
 * main), PROMPT.md (outside the repository) and run.json. `out` should be outside any other
 * repository: Claude Code reads CLAUDE.md files from the folders above where it starts.
 */
export function prepareRun(task, arm, out, now = () => new Date()) {
    if (!ARM.test(arm))
        throw new Error(`An arm is a short lower-case name (letters, digits, "-"), such as claude-code or orchid; got "${arm}".`);
    mkdirSync(out, { recursive: true });
    const prefix = `${task.id}-${arm}-`;
    const taken = readdirSync(out).filter((d) => d.startsWith(prefix)).map((d) => Number(d.slice(prefix.length)));
    const repeat = Math.max(0, ...taken.filter(Number.isInteger)) + 1;
    const runDir = path.join(out, `${prefix}${String(repeat).padStart(2, "0")}`);
    const repo = path.join(runDir, "repo");
    cpSync(path.join(task.dir, task.starter), repo, { recursive: true });
    cpSync(path.join(task.dir, "spec.md"), path.join(repo, "SPEC.md"));
    const git = (...args) => String(execGit(args, { cwd: repo, encoding: "utf8" })).trim();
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
/** Grade the run and read its transcripts and ledger into run.json. Collecting again replaces the last result. */
export function collectRun(runDir, options) {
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
        ? { count: ledger.interventions, source: "ledger" }
        : { count: Math.max(0, transcript.userTurns - 1), source: "transcript" };
    const done = {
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
export function listRuns(runsDir) {
    return readdirSync(runsDir)
        .filter((d) => existsSync(path.join(runsDir, d, "run.json")))
        .sort()
        .map((d) => readRun(path.join(runsDir, d)));
}
