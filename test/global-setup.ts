import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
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
  mkdirSync(env.HOME, { recursive: true });
  env[SANDBOX_VAR] = sandbox;
  return env;
}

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
  const sandbox = (!fresh && env[SANDBOX_VAR]) || realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "orchid-test-state-")));
  isolateEnv(env, sandbox);
  return sandbox;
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
 * A run killed before its teardown leaves its sandbox behind; the next run removes the ones a day
 * old or more (#178), never a sandbox a run going on now may still use.
 */
export default function setup(): () => void {
  sweepStaleSandboxes(os.tmpdir());
  const sandbox = prepare(process.env, true);
  return () => rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
