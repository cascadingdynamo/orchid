import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Git the daemon runs executes nothing from a worktree. The daemon carries out agents' commands
 * (src/daemon/rpc.ts) and runs git in their worktrees for status, diffs, landing and pushes; a
 * hook (`core.hooksPath` pointing into the tree) or an fsmonitor named in a worktree's config
 * would be project code running with the owner's logins, outside the agents' sandbox.
 *
 * Every git the daemon starts inherits its environment, so the overrides go there once, as git's
 * own `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (the same as `-c`, which beats
 * every config file): one place instead of a flag at each of the many git call sites. Diff and
 * filter drivers need a definition in git config, which agents cannot write (the sandbox denies
 * `.git/config`). Agents get their own hooks back: the supervisor strips these before starting a
 * session (`withoutSafeGitEnv`).
 */

/** An empty folder for hooks on Windows, where /dev/null is not a path git can use. */
function noHooks(): string {
  if (process.platform !== "win32") return "/dev/null";
  const dir = path.join(tmpdir(), "orchid-no-hooks");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const SAFE_GIT_CONFIG: readonly [string, () => string][] = [
  ["core.hooksPath", noHooks],
  ["core.fsmonitor", () => "false"],
  ["diff.external", () => ""],
  ["protocol.ext.allow", () => "never"],
];

/** Records how many `GIT_CONFIG_*` entries were there before ours, so they can be taken off again. */
const BASE_VAR = "ORCHID_GIT_CONFIG_BASE";

/** `env` with the overrides appended after any the owner set themselves. */
export function safeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env[BASE_VAR] !== undefined) return env;
  const base = Number(env.GIT_CONFIG_COUNT) || 0;
  const out: NodeJS.ProcessEnv = { ...env, [BASE_VAR]: String(base) };
  SAFE_GIT_CONFIG.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${base + i}`] = key;
    out[`GIT_CONFIG_VALUE_${base + i}`] = value();
  });
  out.GIT_CONFIG_COUNT = String(base + SAFE_GIT_CONFIG.length);
  return out;
}

/** `env` as it was before `safeGitEnv`: for agent sessions, whose own git keeps its hooks. */
export function withoutSafeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env[BASE_VAR] === undefined) return env;
  const base = Number(env[BASE_VAR]) || 0;
  const out: NodeJS.ProcessEnv = { ...env };
  delete out[BASE_VAR];
  for (let i = base; i < base + SAFE_GIT_CONFIG.length; i++) {
    delete out[`GIT_CONFIG_KEY_${i}`];
    delete out[`GIT_CONFIG_VALUE_${i}`];
  }
  if (base) out.GIT_CONFIG_COUNT = String(base);
  else delete out.GIT_CONFIG_COUNT;
  return out;
}

/** Apply the overrides to this process, for every git it starts from now on (the daemon, at start). */
export function makeProcessGitSafe(): void {
  const next = safeGitEnv(process.env);
  for (const [k, v] of Object.entries(next)) if (v !== undefined) process.env[k] = v;
}
