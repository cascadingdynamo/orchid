import { execFileSync, spawnSync, type ExecFileSyncOptions, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { inWriteTransaction } from "../ledger/open.js";
import { programPath } from "../fs/program.js";
import { ownGroup, stopLeftovers } from "../shell/process-tree.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { FIRST_COMMIT, IDENTITY_FIX, NO_IDENTITY_SAID, shortBranch, unbornText } from "./unborn.js";

/**
 * The one place a git process starts (#364, #375; #317 class 5: a rule in one path only). Every
 * git Orchid runs, the hardened entries in daemon-git.ts and the reads they make first (the
 * owner's global config, the remotes a transport reaches, where a repository's work tree is), is
 * started here, and here only (test/git/git-failure-guard.test.ts):
 *
 * - **Timed.** Each process has a budget: the caller's own (`timeout`), else the default for its
 *   kind. A helper read Orchid makes before the call it was asked for gets HELPER_BUDGET_MS; any
 *   other git gets GIT_BUDGET_MS. A git that hangs (a FIFO where git expects HEAD or a config
 *   file, a lock that never clears, a hung disk) is stopped at its budget, never waited on forever.
 * - **Killed, with all it started.** The stop is SIGKILL, which a git blocked in `open()` can't
 *   ignore. node kills only git itself, so what git started (a shell for an alias or a hook, a
 *   remote helper, Git for Windows' launcher's real git) is stopped too, and the run answers only
 *   once it is gone (src/shell/process-tree.ts): no orphan keeps working in, or holding open, a
 *   repository Orchid gave up on. On POSIX git runs in its own process group for this, unless
 *   Orchid has a controlling terminal: there git stays in Orchid's group, so Ctrl-C and ssh's
 *   prompts reach it, and what it started is not stopped (ownGroup). What may still be running
 *   after a stop is said in the failure.
 * - **Never under the ledger's write lock.** A git that hangs there would hold every other
 *   writer (#372): a git started while this process holds a write transaction is refused.
 * - **Typed.** How a run failed is one of FailureKind, with its own advice (failureOf): a timeout
 *   or a signal is never empty output.
 *
 * Only daemon-git.ts imports this module: what it starts is hardened there first.
 */

/**
 * How a git run failed: git missing, too slow, stopped by a signal, too much output, refused by
 * Orchid, no repository, a lock held, a repository with no commits yet (src/git/unborn.ts), no git
 * name and email to commit with, or git's own error (a bad revision, a damaged object).
 */
export type FailureKind = "missing" | "timeout" | "signal" | "too-big" | "refused" | "no-repo" | "lock" | "unborn" | "no-identity" | "error";

/**
 * An answer worked out from git, or why there is none: a failed answer has no `out` to mistake
 * for an empty one. gate-read's GateRead is the branded form of the same two shapes.
 */
export type Checked<T> = { ok: true; out: T } | { ok: false; why: string; fix: string; kind?: FailureKind };

/** The default budget of one git process. */
export const GIT_BUDGET_MS = 5 * 60_000;
/** The budget of a helper read Orchid makes before the git it was asked for: a config value, a remote's URL, a repository's top folder. */
export const HELPER_BUDGET_MS = 60_000;

let budgets = { git: GIT_BUDGET_MS, helper: HELPER_BUDGET_MS };

/** For tests: shorter default budgets, until the returned function puts them back. */
export function setGitBudgets(next: Partial<{ git: number; helper: number }>): () => void {
  const was = budgets;
  budgets = { ...budgets, ...next };
  return () => {
    budgets = was;
  };
}

/** The budget of a helper read, now. */
export const helperBudget = (): number => budgets.helper;

/** A process's budget: the caller's (a positive `timeout`), else the default. node reads 0 as none: never here. */
export function budgetOf(timeout: number | undefined): number {
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : budgets.git;
}

/** git's absolute path (src/fs/program.ts, #237). */
export const gitProgram = (): string => programPath("git");

/**
 * A git process's options: node's, with the budget always set, SIGKILL as the stop, and (POSIX, no
 * controlling terminal: `group`) its own process group, so what it starts can be stopped with it.
 * Refused under a ledger write transaction.
 */
function timed<T extends { timeout?: number; killSignal?: NodeJS.Signals | number }>(options: T, group: boolean): T & { timeout: number; killSignal: "SIGKILL" } {
  if (inWriteTransaction()) throw new GitRefusal("Orchid starts no git while it holds the ledger's write lock: a git that hangs would hold every other writer (#372). Read git before the transaction.");
  // node's spawnSync takes `detached` (a new session and process group) though its options type doesn't name it.
  return { ...options, timeout: budgetOf(options.timeout), killSignal: "SIGKILL", ...(group ? { detached: true } : {}) };
}

/** node stopped this git (its budget, or too much output): what git started is still running. */
const STOPPED = new Set(["ETIMEDOUT", "ENOBUFS"]);

/** What a stop left running, in plain words, on the answer or error it came with: failureOf adds it to the cause. */
type Noted = { leftover?: string };

/** After node stopped a git, stop what it started too and wait for it to be gone; then answer, with a note of what may remain. */
function settled<T extends { pid?: number; code?: string; error?: { code?: string } }>(r: T, startedAt: number, group: boolean): T & Noted {
  if (!STOPPED.has(String(r.error?.code ?? r.code))) return r;
  const left = stopLeftovers(r.pid, startedAt, group);
  return left.gone ? r : Object.assign(r, { leftover: left.note });
}

/**
 * The jail of a git run (#537 review): daemon-git.ts sets it when it loads. Given the args, the
 * environment and the folder git runs in, it answers the place jail's words (src/authority/
 * place-jail.ts, ending with the environment git gets) when git's work tree is an agent's place, so
 * no git reads a place's files outside the jail, however it was started; undefined otherwise. It
 * throws for a work tree it can't place.
 */
type Jailer = (args: string[], env: NodeJS.ProcessEnv | undefined, cwd: string) => string[] | undefined;
let jailer: Jailer | undefined;
export function setJailer(judge: Jailer): void {
  jailer = judge;
}

/** Tests only: told the args and folder of every git Orchid starts, so a test counts Orchid's own gits (not the OS's processes: macOS's /usr/bin/git starts another). Unset in Orchid itself. */
let watcher: ((args: string[], cwd: string) => void) | undefined;
/** How many gits this process has started: a shared read (gate-read.ts) is dropped once any other git runs. */
let gitsRun = 0;
export const gitsStarted = (): number => gitsRun;
export function watchGit(fn: ((args: string[], cwd: string) => void) | undefined): void {
  watcher = fn;
}

/** The program and args a git run starts: git itself, or the jail with git after it. */
function started(args: string[], options: { env?: NodeJS.ProcessEnv; cwd: string }): [string, string[], string] {
  // Counting at the start is enough because every git started here is waited for: a write has finished before the next read checks the count.
  gitsRun++;
  watcher?.(args, options.cwd);
  const jail = jailer?.(args, options.env, options.cwd);
  // A jailed git is moved into its folder by the jail's own words: it starts at / (a folder macOS's
  // Seatbelt lets it read; the daemon's own might not be).
  return jail ? [jail[0]!, [...jail.slice(1), gitProgram(), ...args], "/"] : [gitProgram(), args, options.cwd];
}

/** Start git, hardened args already built, and wait for it within its budget: node's spawnSync answer. */
export function gitProcess(args: string[], options: SpawnSyncOptions & { cwd: string }): SpawnSyncReturns<string> {
  const startedAt = Date.now();
  const group = ownGroup();
  const [program, words, cwd] = started(args, options);
  return settled(spawnSync(program, words, timed({ ...options, cwd }, group)) as SpawnSyncReturns<string> & { error?: NodeJS.ErrnoException }, startedAt, group);
}

/** The same, throwing node's error when git fails (execFileSync): its output on success. */
export function gitProcessOut(args: string[], options: ExecFileSyncOptions & { cwd: string }): string | Buffer {
  const startedAt = Date.now();
  const group = ownGroup();
  const [program, words, cwd] = started(args, options);
  try {
    return execFileSync(program, words, timed({ ...options, cwd }, group));
  } catch (err) {
    throw settled(err as NodeJS.ErrnoException & { pid?: number }, startedAt, group);
  }
}

/** Why one git run failed, by cause, and what to do about it. */
export interface Failure {
  kind: FailureKind;
  /** What happened, after the caller's own words for what failed: empty for a plain error, where those words say it. */
  cause: string;
  fix: string;
}

/**
 * Orchid's own refusal to run git, or a read it makes first that failed (a helper read that timed
 * out): its kind is kept, so a timeout before the call is a timeout, not a plain refusal.
 */
export class GitRefusal extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind = "refused",
    readonly fix?: string,
  ) {
    super(message);
  }
}

/**
 * A read of HEAD in a repository with no commits yet (#489): a typed answer, not git's "Needed a
 * single revision" with the full command line. `repo` is the repository's folder, `branch` the
 * branch HEAD names (refs/heads/main). Its message is the one plain sentence (src/git/unborn.ts).
 */
export class UnbornHead extends GitRefusal {
  constructor(
    readonly repo: string,
    readonly branch: string,
    /** A ref with commits, when the repository has one: the fix is to switch to it, not to commit. */
    readonly existing?: string,
  ) {
    super(unbornText(repo, branch, existing), "unborn", existing ? `Check out a branch with commits: git switch ${shortBranch(existing)}` : `Run: ${FIRST_COMMIT}`);
    this.name = "UnbornHead";
  }
}

/** Whether `err` is an unborn HEAD: the runner's UnbornHead, or a refusal that carries its kind. */
export function isUnborn(err: unknown): boolean {
  return err instanceof GitRefusal && err.kind === "unborn";
}

/** What to do when git's objects can't be read: a dropped object, or a branch fetched in part. */
export const REFETCH = "Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.";

const inWords = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/**
 * Why a git run failed: by how it ended and what it printed on stderr. `err` is a thrown error
 * (execFileSync's, or Orchid's own refusal) or spawnSync's answer; `budget` is the budget it ran with.
 */
export function failureOf(err: unknown, budget: number = budgets.git): Failure {
  const r = err as { error?: NodeJS.ErrnoException; pid?: number } & NodeJS.ErrnoException & Noted & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: string | Buffer };
  // spawnSync's answer carries node's error beside it; execFileSync's error is the answer.
  const e = r.error && typeof r.error === "object" ? { ...r, code: r.error.code, message: r.error.message } : r;
  const stderr = String(e.stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).find(Boolean) ?? "";
  if (err instanceof GitRefusal && err.kind !== "refused") return { kind: err.kind, cause: err.message, fix: err.fix ?? REFETCH };
  if (e.code === "ENOENT") return { kind: "missing", cause: "git is not installed, or not on PATH", fix: "Install git, or put its folder on PATH for Orchid (then restart the daemon); Orchid tries again on its own." };
  // What the stop may have left running (settled), said after how git ended.
  const left = typeof r.leftover === "string" ? `; ${r.leftover}` : "";
  if (e.code === "ETIMEDOUT") return { kind: "timeout", cause: `git took longer than ${inWords(budget)} and was stopped${left}`, fix: "Check for a git that is stuck or a slow disk (another git holding a lock, a network folder, a FIFO where git expects a file such as HEAD or a config file); Orchid tries again on its own." };
  if (e.code === "ENOBUFS") return { kind: "too-big", cause: `git printed more than Orchid reads (64 MB) and was stopped${left}`, fix: "Make the branch smaller (split it into PRs), or check it by hand; Orchid tries again on its own." };
  if (e.signal) return { kind: "signal", cause: `git was stopped (${e.signal})`, fix: "Something stopped git (the system ran low on memory, or a person or program ended it); Orchid tries again on its own." };
  if (e.status === undefined || e.status === null) return { kind: "refused", cause: `Orchid refused to run git (${String(e.message ?? err).split(GIT_OUTPUT)[0]})`, fix: "Fix what the refusal names; Orchid tries again on its own." };
  if (/\.lock\b/.test(stderr)) return { kind: "lock", cause: `another git holds a lock (${stderr})`, fix: "Wait for the other git to finish; if none is running, remove the .lock file it names. Orchid tries again on its own." };
  // git's identity error starts with a blank-line-wrapped "Author identity unknown": any line counts.
  if (NO_IDENTITY_SAID.test(String(e.stderr ?? ""))) return { kind: "no-identity", cause: "git has no name and email to commit with", fix: IDENTITY_FIX };
  if (/does not have any commits yet/i.test(stderr)) return { kind: "unborn", cause: "the branch has no commits yet", fix: `Run: ${FIRST_COMMIT}` };
  if (/not a git repository/i.test(stderr)) return { kind: "no-repo", cause: `there is no git repository there (${stderr})`, fix: "Run Orchid in the project's checkout, or recreate the worktree; Orchid tries again on its own." };
  return { kind: "error", cause: "", fix: REFETCH };
}
