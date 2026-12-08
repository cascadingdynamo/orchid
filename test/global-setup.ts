import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mainRepoRoot } from "../src/git/worktrees.js";
import { withoutAgentGitEnv } from "../src/git/safe.js";

/**
 * Keep the test suite away from the owner's real Orchid state (bug #3).
 *
 * A supervised session hands its `ORCHID_*` variables (ORCHID_ACCOUNT_DB, ORCHID_ROOT,
 * ORCHID_ROLE, ...) to everything it starts, `orchid run test -- npm test` included. Tests then
 * wrote fake usage readings and temp-repo stream claims into the real
 * ~/.local/state/orchid/account.db, which the live supervisor reads for its stream cap.
 *
 * Vitest's global setup runs once, in the main process, before any worker starts: it notes the
 * real paths, removes every `ORCHID_*` variable and points the state, config and home folders at
 * one temporary folder. Workers inherit that environment; test/setup-env.ts re-applies it per file
 * and refuses to open a SQLite database at a real path.
 */

/** JSON list of the real paths tests must never open, set for the workers. */
export const PROTECTED_VAR = "VITEST_ORCHID_PROTECTED";
/** The suite's own state folder, standing in for ~/.local/state and ~/.config. */
export const SANDBOX_VAR = "VITEST_ORCHID_SANDBOX";

/**
 * The temp folder the outermost run started with, before TMPDIR pointed into its sandbox. Every
 * run makes its sandbox here, so a nested run (isolation.test.ts starts one) sits beside its
 * parent's sandbox rather than inside the parent's `<sandbox>/tmp`.
 */
export const REAL_TMP_VAR = "VITEST_ORCHID_REAL_TMP";

/** The home folder the suite started with, before HOME pointed at the sandbox. */
export const REAL_HOME_VAR = "VITEST_ORCHID_REAL_HOME";

/** The home folder `env` names (HOME, or USERPROFILE on Windows), else the process's. */
export function homeOf(env: NodeJS.ProcessEnv): string {
  return (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir();
}

/** The project the suite runs in: its main checkout's root, as projectPaths(cwd, {}) finds it. */
export function mainCheckout(cwd: string): string | undefined {
  try {
    return mainRepoRoot(cwd);
  } catch {
    return undefined;
  }
}

/**
 * One spelling per place on disk: symlinks resolved (through the deepest folder that exists, so
 * a file not yet created still compares) and, where the file system ignores case, lower case.
 */
export function canonical(p: string): string {
  let head = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      head = realpathSync.native(head);
      break;
    } catch {
      const up = path.dirname(head);
      if (up === head) break;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
  const out = path.join(head, ...rest);
  return process.platform === "win32" || process.platform === "darwin" ? out.toLowerCase() : out;
}

/** Folders and files holding real Orchid state for this environment, home folder and project. */
export function protectedPaths(env: NodeJS.ProcessEnv, home = homeOf(env), cwd?: string): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => {
    if (p) out.add(canonical(p));
  };
  add(path.join(home, ".local", "state", "orchid"));
  add(path.join(home, ".config", "orchid"));
  if (env.XDG_STATE_HOME) add(path.join(env.XDG_STATE_HOME, "orchid"));
  if (env.XDG_CONFIG_HOME) add(path.join(env.XDG_CONFIG_HOME, "orchid"));
  if (env.LOCALAPPDATA) add(path.join(env.LOCALAPPDATA, "orchid"));
  if (env.APPDATA) add(path.join(env.APPDATA, "orchid"));
  add(env.ORCHID_ACCOUNT_DB);
  add(env.ORCHID_JOBS_DB);
  add(env.ORCHID_ENV_FILE);
  if (env.ORCHID_ROOT) add(path.join(env.ORCHID_ROOT, ".orchid"));
  // Without ORCHID_ROOT, projectPaths(process.cwd(), {}) finds the real ledger even from a worktree.
  const project = cwd ? mainCheckout(cwd) : undefined;
  if (project) add(path.join(project, ".orchid"));
  return [...out];
}

/** True when `file` is one of `guarded` (canonical paths) or inside one of them. */
export function isProtected(file: string, guarded: string[]): boolean {
  if (file === ":memory:" || file === "") return false;
  const abs = canonical(file);
  return guarded.some((g) => abs === g || abs.startsWith(g + path.sep));
}

/**
 * Remove every ORCHID_* variable and send state, config and home lookups to `sandbox`, so even a
 * call given a bare env object ({} or {PATH}) resolves os.homedir() inside it. Changes `env`.
 */
export function isolateEnv(env: NodeJS.ProcessEnv, sandbox: string): NodeJS.ProcessEnv {
  // Run by an agent, git carries safe.bareRepository=explicit (#164); the fixtures run git inside bare remotes.
  const plain = withoutAgentGitEnv(env);
  for (const key of Object.keys(env)) if (!(key in plain)) delete env[key];
  Object.assign(env, plain);
  for (const key of Object.keys(env)) if (key.startsWith("ORCHID_")) delete env[key];
  env.XDG_STATE_HOME = path.join(sandbox, "state");
  env.XDG_CONFIG_HOME = path.join(sandbox, "config");
  env.LOCALAPPDATA = path.join(sandbox, "localappdata");
  env.APPDATA = path.join(sandbox, "appdata");
  env.HOME = path.join(sandbox, "home");
  env.USERPROFILE = env.HOME;
  // A GIT_CONFIG_GLOBAL from the parent would hide the sandbox home's .gitconfig from git.
  delete env.GIT_CONFIG_GLOBAL;
  mkdirSync(env.HOME, { recursive: true });
  // The suite's own temp folder (#196): every temp repo, and the tsx cache of each orchid child
  // process (os.tmpdir()/tsx-<uid>, never cleaned by tsx), lives here and goes at teardown.
  const tmp = path.join(sandbox, "tmp");
  mkdirSync(tmp, { recursive: true });
  env.TMPDIR = env.TMP = env.TEMP = tmp;
  // Git runs `git maintenance run --auto --detach` after commit, merge, checkout and more (607 of
  // the 10,595 git processes of the real-base, merge and supervisor files), some still running
  // after the test moved on, and free to pack objects a test expects loose (#218, #259).
  const gitconfig = path.join(env.HOME, ".gitconfig");
  if (!existsSync(gitconfig)) writeFileSync(gitconfig, GIT_CONFIG);
  env[SANDBOX_VAR] = sandbox;
  return env;
}

/** The suite's global git config: no background maintenance in fixture repositories. */
export const GIT_CONFIG = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

/** The real paths recorded so far, plus the ones `env` and `cwd` point at now. */
export function guardedPaths(env: NodeJS.ProcessEnv, cwd?: string): string[] {
  const before = env[PROTECTED_VAR] ? (JSON.parse(env[PROTECTED_VAR]) as string[]) : [];
  return [...new Set([...before, ...protectedPaths(env, homeOf(env), cwd)])];
}

/**
 * Note the real paths and isolate `env`. A worker reuses the sandbox the global setup made;
 * `fresh` (the global setup) always makes its own, so a nested run never removes its parent's.
 */
export function prepare(env: NodeJS.ProcessEnv, fresh = false): string {
  // A worker's XDG folders already point at the sandbox: only the global setup reads them as real.
  if (fresh || !env[PROTECTED_VAR]) {
    env[REAL_HOME_VAR] = homeOf(env);
    env[PROTECTED_VAR] = JSON.stringify(guardedPaths(env, process.cwd()));
  }
  if (fresh && !env[REAL_TMP_VAR]) env[REAL_TMP_VAR] = os.tmpdir();
  // Fixture paths get long (git packs under .orchid/staging/<stream>-<pid>-<time>/.git/objects/pack/),
  // and Windows refuses paths past MAX_PATH (259 characters). Measured 2026-12-08, sampling a full
  // run twice a second: the longest path was 188 characters under the 5-character /tmp, so about
  // 223 under a GitHub Windows runner's 40-character C:\Users\runneradmin\AppData\Local\Temp. A
  // sandbox nested inside the parent's <sandbox>/tmp added 29 more (217 on Linux, about 252 on
  // Windows CI), so a nested run makes its sandbox beside the parent's instead.
  const sandbox = (!fresh && env[SANDBOX_VAR]) || realpathSync.native(mkdtempSync(path.join(realTemp(env), "orchid-test-state-")));
  isolateEnv(env, sandbox);
  return sandbox;
}

/** Where sandboxes go: the outermost run's temp folder, else this process's. */
export function realTemp(env: NodeJS.ProcessEnv): string {
  return env[REAL_TMP_VAR] || os.tmpdir();
}

/** Sandboxes of earlier runs that were killed before their teardown, a day old or more. */
function sweepStaleSandboxes(tmp: string, now = Date.now()): void {
  for (const name of readdirSync(tmp)) {
    if (!name.startsWith("orchid-test-state-")) continue;
    const dir = path.join(tmp, name);
    try {
      if (now - statSync(dir).mtimeMs > 86_400_000) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* gone already, or another run's */
    }
  }
}

/**
 * Free space the suite asks of its temp folder before it starts (#196). A full run measured about
 * 12 MB at its peak (sampled once a second); the rest is room for a run alongside and for whatever
 * else shares the folder.
 */
export const SUITE_TEMP_MB = 256;

/**
 * Why the suite can't run in `tmp`, or undefined. A temp folder nearly full (a small tmpfs /tmp)
 * failed a dozen unrelated tests with "database or disk is full", "disk I/O error" or ENOSPC from
 * git, some runs and not others (#196): the run now stops first and says why.
 */
export function tempSpaceProblem(tmp: string, needMb = SUITE_TEMP_MB, stats: { bavail: number; bsize: number } = statfsSync(tmp)): string | undefined {
  const freeMb = Math.floor((stats.bavail * stats.bsize) / 1024 / 1024);
  if (freeMb >= needMb) return undefined;
  return `The temp folder ${tmp} has ${freeMb} MB free, and the test suite needs about ${needMb} MB there. Free some space in it (tsx's cache, ${path.join(tmp, "tsx-*")}, can go), or point TMPDIR at a folder with room.`;
}

/**
 * A run killed before its teardown leaves its sandbox behind; the next run removes the ones a day
 * old or more (#178), never a sandbox a run going on now may still use.
 */
export default function setup(): () => void {
  // A nested run killed before its teardown left its sandbox in the real temp folder too.
  const tmp = realTemp(process.env);
  sweepStaleSandboxes(tmp);
  const short = tempSpaceProblem(tmp);
  if (short) throw new Error(short);
  const sandbox = prepare(process.env, true);
  return () => rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
