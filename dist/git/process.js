import { execFileSync, spawnSync } from "node:child_process";
import { inWriteTransaction } from "../ledger/open.js";
import { programPath } from "../fs/program.js";
import { ownGroup, stopLeftovers } from "../shell/process-tree.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { FIRST_COMMIT, IDENTITY_FIX, NO_IDENTITY_SAID, shortBranch, unbornText } from "./unborn.js";
/** The default budget of one git process. */
export const GIT_BUDGET_MS = 5 * 60_000;
/** The budget of a helper read Orchid makes before the git it was asked for: a config value, a remote's URL, a repository's top folder. */
export const HELPER_BUDGET_MS = 60_000;
let budgets = { git: GIT_BUDGET_MS, helper: HELPER_BUDGET_MS };
/** For tests: shorter default budgets, until the returned function puts them back. */
export function setGitBudgets(next) {
    const was = budgets;
    budgets = { ...budgets, ...next };
    return () => {
        budgets = was;
    };
}
/** The budget of a helper read, now. */
export const helperBudget = () => budgets.helper;
/** A process's budget: the caller's (a positive `timeout`), else the default. node reads 0 as none: never here. */
export function budgetOf(timeout) {
    return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : budgets.git;
}
/** git's absolute path (src/fs/program.ts, #237). */
export const gitProgram = () => programPath("git");
/**
 * A git process's options: node's, with the budget always set, SIGKILL as the stop, and (POSIX, no
 * controlling terminal: `group`) its own process group, so what it starts can be stopped with it.
 * Refused under a ledger write transaction.
 */
function timed(options, group) {
    if (inWriteTransaction())
        throw new GitRefusal("Orchid starts no git while it holds the ledger's write lock: a git that hangs would hold every other writer (#372). Read git before the transaction.");
    // node's spawnSync takes `detached` (a new session and process group) though its options type doesn't name it.
    return { ...options, timeout: budgetOf(options.timeout), killSignal: "SIGKILL", ...(group ? { detached: true } : {}) };
}
/** node stopped this git (its budget, or too much output): what git started is still running. */
const STOPPED = new Set(["ETIMEDOUT", "ENOBUFS"]);
/** After node stopped a git, stop what it started too and wait for it to be gone; then answer, with a note of what may remain. */
function settled(r, startedAt, group) {
    if (!STOPPED.has(String(r.error?.code ?? r.code)))
        return r;
    const left = stopLeftovers(r.pid, startedAt, group);
    return left.gone ? r : Object.assign(r, { leftover: left.note });
}
let jailer;
export function setJailer(judge) {
    jailer = judge;
}
/** Tests only: told the args and folder of every git Orchid starts, so a test counts Orchid's own gits (not the OS's processes: macOS's /usr/bin/git starts another). Unset in Orchid itself. */
let watcher;
/** How many gits this process has started: a shared read (gate-read.ts) is dropped once any other git runs. */
let gitsRun = 0;
export const gitsStarted = () => gitsRun;
export function watchGit(fn) {
    watcher = fn;
}
/** The program and args a git run starts: git itself, or the jail with git after it. */
function started(args, options) {
    // Counting at the start is enough because every git started here is waited for: a write has finished before the next read checks the count.
    gitsRun++;
    watcher?.(args, options.cwd);
    const jail = jailer?.(args, options.env, options.cwd);
    // A jailed git is moved into its folder by the jail's own words: it starts at / (a folder macOS's
    // Seatbelt lets it read; the daemon's own might not be).
    return jail ? [jail[0], [...jail.slice(1), gitProgram(), ...args], "/"] : [gitProgram(), args, options.cwd];
}
/** Start git, hardened args already built, and wait for it within its budget: node's spawnSync answer. */
export function gitProcess(args, options) {
    const startedAt = Date.now();
    const group = ownGroup();
    const [program, words, cwd] = started(args, options);
    return settled(spawnSync(program, words, timed({ ...options, cwd }, group)), startedAt, group);
}
/** The same, throwing node's error when git fails (execFileSync): its output on success. */
export function gitProcessOut(args, options) {
    const startedAt = Date.now();
    const group = ownGroup();
    const [program, words, cwd] = started(args, options);
    try {
        return execFileSync(program, words, timed({ ...options, cwd }, group));
    }
    catch (err) {
        throw settled(err, startedAt, group);
    }
}
/**
 * Orchid's own refusal to run git, or a read it makes first that failed (a helper read that timed
 * out): its kind is kept, so a timeout before the call is a timeout, not a plain refusal.
 */
export class GitRefusal extends Error {
    kind;
    fix;
    constructor(message, kind = "refused", fix) {
        super(message);
        this.kind = kind;
        this.fix = fix;
    }
}
/**
 * A read of HEAD in a repository with no commits yet (#489): a typed answer, not git's "Needed a
 * single revision" with the full command line. `repo` is the repository's folder, `branch` the
 * branch HEAD names (refs/heads/main). Its message is the one plain sentence (src/git/unborn.ts).
 */
export class UnbornHead extends GitRefusal {
    repo;
    branch;
    existing;
    constructor(repo, branch, 
    /** A ref with commits, when the repository has one: the fix is to switch to it, not to commit. */
    existing) {
        super(unbornText(repo, branch, existing), "unborn", existing ? `Check out a branch with commits: git switch ${shortBranch(existing)}` : `Run: ${FIRST_COMMIT}`);
        this.repo = repo;
        this.branch = branch;
        this.existing = existing;
        this.name = "UnbornHead";
    }
}
/** Whether `err` is an unborn HEAD: the runner's UnbornHead, or a refusal that carries its kind. */
export function isUnborn(err) {
    return err instanceof GitRefusal && err.kind === "unborn";
}
/** What to do when git's objects can't be read: a dropped object, or a branch fetched in part. */
export const REFETCH = "Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.";
const inWords = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);
/**
 * Why a git run failed: by how it ended and what it printed on stderr. `err` is a thrown error
 * (execFileSync's, or Orchid's own refusal) or spawnSync's answer; `budget` is the budget it ran with.
 */
export function failureOf(err, budget = budgets.git) {
    const r = err;
    // spawnSync's answer carries node's error beside it; execFileSync's error is the answer.
    const e = r.error && typeof r.error === "object" ? { ...r, code: r.error.code, message: r.error.message } : r;
    const stderr = String(e.stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).find(Boolean) ?? "";
    if (err instanceof GitRefusal && err.kind !== "refused")
        return { kind: err.kind, cause: err.message, fix: err.fix ?? REFETCH };
    if (e.code === "ENOENT")
        return { kind: "missing", cause: "git is not installed, or not on PATH", fix: "Install git, or put its folder on PATH for Orchid (then restart the daemon); Orchid tries again on its own." };
    // What the stop may have left running (settled), said after how git ended.
    const left = typeof r.leftover === "string" ? `; ${r.leftover}` : "";
    if (e.code === "ETIMEDOUT")
        return { kind: "timeout", cause: `git took longer than ${inWords(budget)} and was stopped${left}`, fix: "Check for a git that is stuck or a slow disk (another git holding a lock, a network folder, a FIFO where git expects a file such as HEAD or a config file); Orchid tries again on its own." };
    if (e.code === "ENOBUFS")
        return { kind: "too-big", cause: `git printed more than Orchid reads (64 MB) and was stopped${left}`, fix: "Make the branch smaller (split it into PRs), or check it by hand; Orchid tries again on its own." };
    if (e.signal)
        return { kind: "signal", cause: `git was stopped (${e.signal})`, fix: "Something stopped git (the system ran low on memory, or a person or program ended it); Orchid tries again on its own." };
    if (e.status === undefined || e.status === null)
        return { kind: "refused", cause: `Orchid refused to run git (${String(e.message ?? err).split(GIT_OUTPUT)[0]})`, fix: "Fix what the refusal names; Orchid tries again on its own." };
    if (/\.lock\b/.test(stderr))
        return { kind: "lock", cause: `another git holds a lock (${stderr})`, fix: "Wait for the other git to finish; if none is running, remove the .lock file it names. Orchid tries again on its own." };
    // git's identity error starts with a blank-line-wrapped "Author identity unknown": any line counts.
    if (NO_IDENTITY_SAID.test(String(e.stderr ?? "")))
        return { kind: "no-identity", cause: "git has no name and email to commit with", fix: IDENTITY_FIX };
    if (/does not have any commits yet/i.test(stderr))
        return { kind: "unborn", cause: "the branch has no commits yet", fix: `Run: ${FIRST_COMMIT}` };
    if (/not a git repository/i.test(stderr))
        return { kind: "no-repo", cause: `there is no git repository there (${stderr})`, fix: "Run Orchid in the project's checkout, or recreate the worktree; Orchid tries again on its own." };
    return { kind: "error", cause: "", fix: REFETCH };
}
