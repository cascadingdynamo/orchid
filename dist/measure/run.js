import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import { gradeRun } from "./grade.js";
import { measureLedger } from "./ledger.js";
import { findTranscripts, summarizeTranscripts, transcriptsMention } from "./transcript.js";
import { checkId, loadTask } from "./task.js";
export function readRun(runDir) {
    return JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
}
function writeRun(runDir, run) {
    writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
}
/**
 * `dir` and every folder above it hold no `.git` and no CLAUDE.md: Claude Code reads the CLAUDE.md
 * files above where it starts, and a run inside another repository would be part of it.
 */
export function checkOutsideRepos(dir) {
    let d = path.resolve(dir);
    for (;;) {
        for (const name of [".git", "CLAUDE.md"]) {
            if (existsSync(path.join(d, name)))
                throw new Error(`Runs must live outside any repository or CLAUDE.md folder, and ${path.join(d, name)} is above ${path.resolve(dir)}. Pick another --out.`);
        }
        const up = path.dirname(d);
        if (up === d)
            return;
        d = up;
    }
}
/**
 * Copy the task's hidden tests to `<privateDir>/<task>/hidden`, readable by this user only (0700),
 * replacing an older copy. Grading reads them from there, not from this repository.
 */
export function privateHidden(task, privateDir) {
    const dir = path.join(path.resolve(privateDir), task.id, "hidden");
    mkdirSync(path.resolve(privateDir), { recursive: true, mode: 0o700 });
    chmodSync(path.resolve(privateDir), 0o700);
    rmSync(dir, { recursive: true, force: true });
    cpSync(path.join(task.dir, "hidden"), dir, { recursive: true });
    for (const d of [path.dirname(dir), dir])
        chmodSync(d, 0o700);
    return dir;
}
/**
 * Make a run folder `<out>/<task>-<arm>-<NN>` with `repo/` (the starter and SPEC.md, committed on
 * main), PROMPT.md (outside the repository) and run.json, and refresh the private hidden tests.
 */
export function prepareRun(task, arm, out, options) {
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
        created_at: (options.now ?? (() => new Date()))().toISOString(),
        repo,
        start_commit: git("rev-parse", "HEAD"),
        hidden_dir: hiddenDir,
    });
    return runDir;
}
/** Grade the run and read its transcripts and ledger into run.json. Collecting again replaces the last result. */
export async function collectRun(runDir, options) {
    const run = readRun(runDir);
    checkId(run.task, "A run's task");
    checkId(run.arm, "A run's arm");
    const task = loadTask(path.join(options.tasksDir, run.task));
    const defaultLedger = path.join(run.repo, ".orchid", "orchid.db");
    const ledgerFile = options.ledger ?? (existsSync(defaultLedger) ? defaultLedger : undefined);
    if (ledgerFile && !options.armStopped)
        throw new Error(`The run has a ledger (${ledgerFile}). Stop the arm first (stop Orchid, end the session), then collect with --stopped.`);
    const ledger = ledgerFile ? measureLedger(ledgerFile) : null;
    const found = findTranscripts(options.projectsDir, { cwds: [run.repo], sessionIds: ledger?.sessionIds ?? [] });
    const transcripts = [...new Set([...found, ...(options.transcripts ?? []).map((t) => path.resolve(t))])].sort();
    const transcript = summarizeTranscripts(transcripts);
    const hiddenNames = readdirSync(run.hidden_dir);
    const hiddenTestsSeen = transcriptsMention(transcripts, ["hidden/", "hidden\\", "measure/tasks", "orchid-measure-private", ...hiddenNames]);
    const grade = await gradeRun(task, run.repo, run.start_commit, { hiddenDir: run.hidden_dir, timeoutMs: options.timeoutMs });
    const wallMs = transcript.firstTs && transcript.lastTs ? Date.parse(transcript.lastTs) - Date.parse(transcript.firstTs) : null;
    const interventions = ledger ? { count: ledger.interventions, source: "ledger" } : { count: transcript.interventions, source: "transcript" };
    const done = {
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
export function listRuns(runsDir) {
    return readdirSync(runsDir)
        .filter((d) => existsSync(path.join(runsDir, d, "run.json")))
        .sort()
        .map((d) => readRun(path.join(runsDir, d)));
}
