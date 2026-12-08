import { emptyDir } from "../setup/empty-dir.js";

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

/**
 * Where git looks for hooks: nowhere anyone can write (#184). /dev/null outside Windows: not a
 * folder, so git finds no hook in it and nothing can be put there. Windows has no /dev/null, and
 * `NUL` is a relative path to git (a folder named NUL in the worktree), so there it is Orchid's
 * empty folder (src/setup/empty-dir.ts), which agents cannot write and which is checked empty on
 * every use. The temp folder served before, and agents write there.
 */
export function noHooks(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? emptyDir(env) : "/dev/null";
}

export const SAFE_GIT_CONFIG: readonly [string, (env: NodeJS.ProcessEnv) => string][] = [
  ["core.hooksPath", (env) => noHooks(env)],
  ["core.fsmonitor", () => "false"],
  ["protocol.ext.allow", () => "never"],
];

/** Records how many `GIT_CONFIG_*` entries were there before ours, so they can be taken off again. */
const BASE_VAR = "ORCHID_GIT_CONFIG_BASE";
/** The same for the agents' entries (AGENT_GIT_CONFIG). */
const AGENT_BASE_VAR = "ORCHID_AGENT_GIT_CONFIG_BASE";

/** `env` with `pairs` appended as `GIT_CONFIG_*` entries after any already there, `marker` recording where they start. */
function appendConfig(env: NodeJS.ProcessEnv, marker: string, pairs: readonly [string, string][]): NodeJS.ProcessEnv {
  if (env[marker] !== undefined) return env;
  const base = Number(env.GIT_CONFIG_COUNT) || 0;
  const out: NodeJS.ProcessEnv = { ...env, [marker]: String(base) };
  pairs.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${base + i}`] = key;
    out[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(base + pairs.length);
  return out;
}

/** `env` without the `count` entries appendConfig put at `marker`. */
function dropConfig(env: NodeJS.ProcessEnv, marker: string, count: number): NodeJS.ProcessEnv {
  if (env[marker] === undefined) return env;
  const base = Number(env[marker]) || 0;
  const out: NodeJS.ProcessEnv = { ...env };
  delete out[marker];
  for (let i = base; i < base + count; i++) {
    delete out[`GIT_CONFIG_KEY_${i}`];
    delete out[`GIT_CONFIG_VALUE_${i}`];
  }
  if (base) out.GIT_CONFIG_COUNT = String(base);
  else delete out.GIT_CONFIG_COUNT;
  return out;
}

/**
 * `env` with the overrides appended after any the owner set themselves. Every git the daemon
 * starts comes through here (baseEnv in src/git/daemon-git.ts), so the values are worked out on
 * every call, also when `env` already carries them (the daemon's own environment, set at start by
 * makeProcessGitSafe): on Windows that checks the empty hooks folder again before each git, so a
 * hook put there after the last check is removed before git can run it (#184).
 */
export function safeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pairs: [string, string][] = SAFE_GIT_CONFIG.map(([key, value]) => [key, value(env)]);
  if (env[BASE_VAR] === undefined) return appendConfig(env, BASE_VAR, pairs);
  const base = Number(env[BASE_VAR]) || 0;
  const out: NodeJS.ProcessEnv = { ...env };
  pairs.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${base + i}`] = key;
    out[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(Math.max(Number(env.GIT_CONFIG_COUNT) || 0, base + pairs.length));
  return out;
}

/** `env` as it was before `safeGitEnv`: for agent sessions, whose own git keeps its hooks. */
export function withoutSafeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return dropConfig(env, BASE_VAR, SAFE_GIT_CONFIG.length);
}

/**
 * Git config every agent session's git runs with (#164): `safe.bareRepository=explicit`, so git
 * does not take a folder of plain files an agent wrote (`HEAD`, `config`, `objects/`) for a
 * repository and run the programs its config names. Agents cannot write a `.git` folder (the
 * protected paths), so a planted repository could only be a bare one. A bare repository named
 * explicitly (`--git-dir`, `GIT_DIR`) still opens; see docs/decisions/2026-12-07-planted-repositories.md.
 * The shell check refuses `-c safe.*` and `git config safe.*`, so agents cannot turn it off.
 */
export const AGENT_GIT_CONFIG: readonly [string, string][] = [["safe.bareRepository", "explicit"]];

/** `env` for an agent session: the daemon's overrides taken off (agents keep their hooks), AGENT_GIT_CONFIG added. */
export function agentGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return appendConfig(withoutSafeGitEnv(env), AGENT_BASE_VAR, AGENT_GIT_CONFIG);
}

/** `env` without AGENT_GIT_CONFIG: for a test suite an agent runs, whose fixtures use bare repositories by their folder. */
export function withoutAgentGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return dropConfig(env, AGENT_BASE_VAR, AGENT_GIT_CONFIG.length);
}

/** Apply the overrides to this process, for every git it starts from now on (the daemon, at start). */
export function makeProcessGitSafe(): void {
  const next = safeGitEnv(process.env);
  for (const [k, v] of Object.entries(next)) if (v !== undefined) process.env[k] = v;
}
