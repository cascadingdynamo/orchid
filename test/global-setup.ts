import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Keep the test suite away from the owner's real Orchid state (bug #3).
 *
 * A supervised session hands its `ORCHID_*` variables (ORCHID_ACCOUNT_DB, ORCHID_ROOT,
 * ORCHID_ROLE, ...) to everything it starts, `orchid run test -- npm test` included. Tests then
 * wrote fake usage readings and temp-repo stream claims into the real
 * ~/.local/state/orchid/account.db, which the live supervisor reads for its stream cap.
 *
 * Vitest's global setup runs once, in the main process, before any worker starts: it notes the
 * real paths, removes every `ORCHID_*` variable and points the state and config folders at one
 * temporary folder. Workers inherit that environment; test/setup-env.ts re-applies it per file
 * and refuses to open a SQLite database at a real path.
 */

/** JSON list of the real paths tests must never open, set for the workers. */
export const PROTECTED_VAR = "VITEST_ORCHID_PROTECTED";
/** The suite's own state folder, standing in for ~/.local/state and ~/.config. */
export const SANDBOX_VAR = "VITEST_ORCHID_SANDBOX";

/** Folders and files holding real Orchid state for this environment and home folder. */
export function protectedPaths(env: NodeJS.ProcessEnv, home = os.homedir()): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => {
    if (p) out.add(path.resolve(p));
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
  return [...out];
}

/** True when `file` is one of `guarded` or inside one of them. */
export function isProtected(file: string, guarded: string[]): boolean {
  if (file === ":memory:" || file === "") return false;
  const abs = path.resolve(file);
  return guarded.some((g) => abs === g || abs.startsWith(g + path.sep));
}

/** Remove every ORCHID_* variable and send state and config lookups to `sandbox`. Changes `env`. */
export function isolateEnv(env: NodeJS.ProcessEnv, sandbox: string): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) if (key.startsWith("ORCHID_")) delete env[key];
  env.XDG_STATE_HOME = path.join(sandbox, "state");
  env.XDG_CONFIG_HOME = path.join(sandbox, "config");
  env.LOCALAPPDATA = path.join(sandbox, "localappdata");
  env.APPDATA = path.join(sandbox, "appdata");
  env[SANDBOX_VAR] = sandbox;
  return env;
}

/** The real paths recorded so far, plus the ones `env` points at now. */
export function guardedPaths(env: NodeJS.ProcessEnv): string[] {
  const before = env[PROTECTED_VAR] ? (JSON.parse(env[PROTECTED_VAR]) as string[]) : [];
  return [...new Set([...before, ...protectedPaths(env)])];
}

/**
 * Note the real paths and isolate `env`. A worker reuses the sandbox the global setup made;
 * `fresh` (the global setup) always makes its own, so a nested run never removes its parent's.
 */
export function prepare(env: NodeJS.ProcessEnv, fresh = false): string {
  // A worker's XDG folders already point at the sandbox: only the global setup reads them as real.
  if (fresh || !env[PROTECTED_VAR]) env[PROTECTED_VAR] = JSON.stringify(guardedPaths(env));
  const sandbox = (!fresh && env[SANDBOX_VAR]) || mkdtempSync(path.join(os.tmpdir(), "orchid-test-state-"));
  isolateEnv(env, sandbox);
  return sandbox;
}

export default function setup(): () => void {
  const sandbox = prepare(process.env, true);
  return () => rmSync(sandbox, { recursive: true, force: true });
}
