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

/**
 * core.alternateRefsCommand that reads no alternate refs and runs no program: git runs a value with
 * a space through the shell, which runs its own `exit` (the `#` drops the repository path git
 * appends). An empty value made git fail to start a program named "" on every read of alternates.
 */
export const ALTERNATE_REFS_NONE = "exit 0 #";

/** A key of the owner's own global git config, read as data (ownerGlobalConfig in src/git/daemon-git.ts), or nothing. */
export type OwnerConfig = (key: string) => string | undefined;

/** `p` as one word for the shell git runs core.sshCommand with. */
const shellWord = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;

/**
 * The overrides (#184, #239, #240): every config key that is one value and names a program git
 * runs, or turns one on, set to a value that runs nothing an agent chose. They go into the daemon's
 * environment (safeGitEnv) and again as `-c` right before the subcommand of every git Orchid starts
 * (daemon-git.ts), since git reads `-c` after `GIT_CONFIG_*` and the last value wins: no `-c` that
 * reaches Orchid's git can beat them.
 *
 * Keys that take a name (`filter.<driver>.*`, `diff.<driver>.command`, `remote.<name>.uploadpack`,
 * `url.<base>.insteadOf`, `alias.*`, `credential.<url>.helper`, `include.path`, `includeIf.*`) cannot
 * be overridden this way, nor can `diff.external`, which has no value that means "none", nor
 * `gc.recentObjectsHook`, a list (an empty value adds a program that fails, so gc stops, and the
 * repository's hook still runs). A promisor remote is a named key too: git that meets a missing
 * object runs its uploadpack, so git aimed at a repository an agent could write never lazy-fetches
 * (NO_LAZY_FETCH in daemon-git.ts). Those are
 * kept away from where they would run: Orchid's git never takes an agent's `-c` or variables
 * (src/git/agent-git.ts), reads an agent's place only through Orchid's mirror (daemon-git.ts) and its
 * scratch worktrees only pinned (scratch.ts), never goes into a submodule (below), hardens the other
 * side of every local transport (daemon-git.ts), and its diffs and blames run with `--no-ext-diff`
 * and `--no-textconv` (NO_PROGRAMS). See
 * docs/decisions/2026-12-08-git-config-agents-control.md.
 *
 * The keys the owner may set for themselves keep the owner's own global value (their global config
 * is theirs, not an agent's): ssh, signing and its programs. core.sshCommand without one is GIT_SSH
 * (which the config would otherwise beat), else plain ssh; GIT_SSH_COMMAND still beats it, as in git.
 */
export const SAFE_GIT_CONFIG: readonly [string, (env: NodeJS.ProcessEnv, owner: OwnerConfig) => string][] = [
  ["core.hooksPath", (env) => noHooks(env)],
  ["core.fsmonitor", () => "false"],
  ["protocol.ext.allow", () => "never"],
  ["core.sshCommand", (env, owner) => owner("core.sshcommand") ?? (env.GIT_SSH ? shellWord(env.GIT_SSH) : "ssh")],
  ["core.pager", () => "cat"],
  // `:` is git's own "no editor": git does not start it.
  ["core.editor", () => ":"],
  ["sequence.editor", () => ":"],
  ["core.askPass", () => ""],
  ["core.alternateRefsCommand", () => ALTERNATE_REFS_NONE],
  // Signing, and checking signatures, as the owner's own global config says: a repository's config
  // cannot turn it on, nor name the program.
  ["commit.gpgSign", (_env, owner) => owner("commit.gpgsign") ?? "false"],
  ["tag.gpgSign", (_env, owner) => owner("tag.gpgsign") ?? "false"],
  ["push.gpgSign", (_env, owner) => owner("push.gpgsign") ?? "false"],
  ["log.showSignature", (_env, owner) => owner("log.showsignature") ?? "false"],
  ["merge.verifySignatures", (_env, owner) => owner("merge.verifysignatures") ?? "false"],
  ["gpg.program", (_env, owner) => owner("gpg.program") ?? "gpg"],
  ["gpg.openpgp.program", (_env, owner) => owner("gpg.openpgp.program") ?? owner("gpg.program") ?? "gpg"],
  ["gpg.x509.program", (_env, owner) => owner("gpg.x509.program") ?? "gpgsm"],
  ["gpg.ssh.program", (_env, owner) => owner("gpg.ssh.program") ?? "ssh-keygen"],
  ["gpg.ssh.defaultKeyCommand", (_env, owner) => owner("gpg.ssh.defaultkeycommand") ?? ""],
  // Never into a submodule (PR #283 round 3): git that looks into one starts a child git there,
  // which reads the submodule's own git folder (`.git/modules/<name>`, or wherever its `.git` file
  // points), and that config's named keys (filters, textconv, diff.external, includes,
  // gc.recentObjectsHook, a promisor's uploadpack) no value here overrides. Orchid's git never
  // recurses, never fetches or pushes a submodule, and reads a submodule as its recorded commit.
  ["submodule.recurse", () => "false"],
  ["fetch.recurseSubmodules", () => "false"],
  ["push.recurseSubmodules", () => "no"],
  ["diff.ignoreSubmodules", () => "all"],
  ["diff.submodule", () => "short"],
  ["status.submoduleSummary", () => "false"],
];

/** The overrides' values for `env`. */
export function safeGitConfig(env: NodeJS.ProcessEnv, owner: OwnerConfig = () => undefined): [string, string][] {
  return SAFE_GIT_CONFIG.map(([key, value]) => [key, value(env, owner)]);
}

/**
 * Options that keep a subcommand from running the programs a diff driver names (#239): an external
 * diff and textconv run in `git diff`, `log -p`, `show` and `blame`. And `--ignore-submodules=all`
 * wherever git would compare a submodule's work tree by starting a child git in it (PR #283 round
 * 3; see SAFE_GIT_CONFIG). Put right after the subcommand; Orchid's own git never needs either.
 */
const NO_SUBMODULES = "--ignore-submodules=all";
export const NO_PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  diff: ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  "diff-files": ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  "diff-index": ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  status: [NO_SUBMODULES],
  log: ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  show: ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  whatchanged: ["--no-ext-diff", "--no-textconv", NO_SUBMODULES],
  blame: ["--no-textconv"],
  annotate: ["--no-textconv"],
};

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
export function safeGitEnv(env: NodeJS.ProcessEnv, owner?: OwnerConfig): NodeJS.ProcessEnv {
  const pairs = safeGitConfig(env, owner);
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
export function makeProcessGitSafe(owner?: OwnerConfig): void {
  const next = safeGitEnv(process.env, owner);
  for (const [k, v] of Object.entries(next)) if (v !== undefined) process.env[k] = v;
}
