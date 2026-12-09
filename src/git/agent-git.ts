import path from "node:path";
import { agentRepoGit, globalConfigValues } from "./daemon-git.js";
import { fromGit } from "./reported-path.js";
import { GIT_OUTPUT } from "../text/lines.js";
import type { Checked } from "./gate-read.js";

/** How much a config read may print: past it the read fails, never "unset" (#322 review). */
const CONFIG_LIMIT = 16 * 1024 * 1024;

/**
 * Git Orchid runs to read what an agent's git command would do (#240): the landing check
 * (src/streams/landing.ts) asks git for the repository a command works in, its config, its HEAD.
 * The command's own `-c`, `--config-env`, `--exec-path` and `GIT_*` variables are the agent's: passed
 * on, `-c core.fsmonitor=<script>` would run the script as Orchid in any probe that reads the
 * index, and `-c` beats the overrides in git's environment. So only where the command works crosses
 * over (`-C`, `--git-dir`, `--work-tree`, `--bare`, and GIT_DIR and GIT_WORK_TREE as those options),
 * and Orchid's git there runs with nothing else of the command's. What the command sets with `-c`
 * is kept as data (agentConfig), for the check to read as git would, never handed to git.
 *
 * Every git Orchid starts on an agent command's behalf goes through agentGitWhere and agentGitOut.
 */

/** One of git's own options as git-args.ts reads them. */
export interface AgentGitOption {
  name: string;
  value?: string;
}

/** Where an agent's git command works, and the config it sets, as Orchid may carry them. */
export interface AgentGitWhere {
  /** The folder after every -C; undefined when it is only known when the command runs (probes then answer nothing). */
  dir: string | undefined;
  gitDir?: string;
  workTree?: string;
  /** What `-c` (and `--config-env`, GIT_CONFIG_COUNT) set, in order: data only. */
  config: [string, string][];
  /** The command reads config or a repository from where Orchid cannot tell: probes answer nothing. */
  unknown: boolean;
  /** The global options Orchid's git takes: `-C <dir>` and the location options, nothing else. */
  args: string[];
}

/** Variables that change which config or repository git reads beyond GIT_DIR and GIT_WORK_TREE: Orchid cannot follow them. */
const UNFOLLOWED = /^GIT_(COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|CONFIG_PARAMETERS|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/;

/**
 * A config key as git compares it: section and name in lower case, a subsection as written.
 * `branch.Feat.pushRemote` is `branch.Feat.pushremote`.
 */
export function configKey(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return key.toLowerCase();
  if (first === last) return key.toLowerCase();
  return `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}

/** `k=v` (or a bare `k`, which git reads as true) as a pair. */
function pair(kv: string): [string, string] {
  const eq = kv.indexOf("=");
  return eq < 0 ? [configKey(kv), "true"] : [configKey(kv.slice(0, eq)), kv.slice(eq + 1)];
}

/**
 * Read an agent's git command (`options` as git-args.ts read them, `env` the variables it sets) as
 * where Orchid's git may work. `resolve` turns a path word into a path from a folder, or undefined
 * when it is only known when the command runs; the default joins plainly.
 */
export function agentGitWhere(
  dir: string | undefined,
  options: readonly AgentGitOption[],
  vars: Readonly<Record<string, string>>,
  resolve: (from: string | undefined, p: string) => string | undefined = (from, p) => (path.isAbsolute(p) ? p : from === undefined ? undefined : path.resolve(from, p)),
): AgentGitWhere {
  const w: AgentGitWhere = { dir, config: [], unknown: false, args: [] };
  const at = (p: string) => resolve(w.dir, p);
  // Windows reads variable names in any case (`git_dir` is GIT_DIR).
  const env = process.platform === "win32" ? Object.fromEntries(Object.entries(vars).map(([k, v]) => [k.toUpperCase(), v])) : vars;
  for (const k of Object.keys(env)) if (UNFOLLOWED.test(k)) w.unknown = true;
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  for (let i = 0; i < count; i++) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    if (key === undefined) w.unknown = true;
    else w.config.push([configKey(key), env[`GIT_CONFIG_VALUE_${i}`] ?? ""]);
  }
  // Git applies every -C first, then reads a relative --git-dir, --work-tree, GIT_DIR or
  // GIT_WORK_TREE from the last one; an option beats its variable.
  const places: [string, string][] = [];
  for (const o of options) {
    const value = o.value ?? "";
    if (o.name === "-C") w.dir = at(value);
    else if (o.name === "-c") w.config.push(pair(value));
    else if (o.name === "--config-env") {
      const [key, name] = pair(value);
      const variable = env[process.platform === "win32" ? name.toUpperCase() : name];
      if (variable === undefined) w.unknown = true;
      else w.config.push([key, variable]);
    } else if (o.name === "--git-dir" || o.name === "--work-tree") places.push([o.name, value]);
    else if (o.name === "--bare") places.push(["--git-dir", w.dir ?? ""]);
    // Everything else (--exec-path, --attr-source, --shallow-file, --namespace, -p ...) stays out.
  }
  if (env.GIT_DIR !== undefined && !places.some(([f]) => f === "--git-dir")) places.push(["--git-dir", env.GIT_DIR]);
  if (env.GIT_WORK_TREE !== undefined && !places.some(([f]) => f === "--work-tree")) places.push(["--work-tree", env.GIT_WORK_TREE]);
  for (const [flag, value] of places) {
    const p = value === "" ? undefined : at(value);
    if (p === undefined) w.unknown = true;
    else if (flag === "--git-dir") w.gitDir = p;
    else w.workTree = p;
  }
  if (w.dir !== undefined) w.args.push("-C", w.dir);
  if (w.gitDir !== undefined) w.args.push(`--git-dir=${w.gitDir}`);
  if (w.workTree !== undefined) w.args.push(`--work-tree=${w.workTree}`);
  return w;
}

/** The words that stand for `w` in front of a subcommand (for an alias read again): location and `-c`, as git would read them. */
export function agentGitWords(w: AgentGitWhere): string[] {
  return [...w.args, ...w.config.flatMap(([k, v]) => ["-c", `${k}=${v}`])];
}

/**
 * Orchid's git where the command works, with nothing else of the command's: its output trimmed, or
 * undefined when git fails or where is not known.
 */
export function agentGitOut(w: AgentGitWhere, args: string[]): string | undefined {
  return agentGitRaw(w, args)?.trim();
}

/** agentGitOut's output as git printed it, nothing trimmed. */
function agentGitRaw(w: AgentGitWhere, args: string[]): string | undefined {
  if (w.unknown || w.dir === undefined) return undefined;
  try {
    // The repository may be one the agent made: through the one hardened entry (#317).
    return agentRepoGit([...w.args, ...args], { cwd: w.dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

const gitDirs = new WeakMap<AgentGitWhere, string | undefined>();

/** The git folder the command works in, asked of git through the hardened entry (once per `w`). */
function gitDirOf(w: AgentGitWhere): string | undefined {
  if (!gitDirs.has(w)) {
    const dir = agentGitOut(w, ["rev-parse", "--absolute-git-dir"]);
    gitDirs.set(w, dir ? fromGit(dir) : undefined);
  }
  return gitDirs.get(w);
}

/**
 * A config value as the command's git would read it: the last `-c` that sets it, else the
 * repository's, else the owner's global config's. Orchid's git reads each as data: the repository's
 * through the hardened entry, which reads no global config (#317), so the global value is read on
 * its own (globalConfigValues), with the files it includes and the `includeIf` conditions that
 * match in the command's git folder. `out` undefined is "not set", proven by git's own exit 1; a
 * read git fails (a broken config file, a timeout, more output than CONFIG_LIMIT) or a place Orchid
 * can't tell is not ok, never "not set" (#322 review).
 */
export function agentConfig(w: AgentGitWhere, key: string): Checked<string | undefined> {
  const r = agentConfigValues(w, key, false);
  return r.ok ? { ok: true, out: r.out.at(-1) } : r;
}

/**
 * Every value of a config key the command's git would read, the global ones first, then the
 * repository's, then each `-c` (agentConfig's sources). Read with --null, so a value is kept as git
 * holds it: a CR or LF in it is data, never a break or trimmed (#317, class 5). `all` false: only
 * the value agentConfig reads, when there is one.
 */
export function agentConfigValues(w: AgentGitWhere, key: string, all = true): Checked<string[]> {
  const k = configKey(key);
  const set = w.config.filter(([ck]) => ck === k).map(([, v]) => v);
  if (!all && set.length) return { ok: true, out: [set.at(-1)!] };
  if (w.unknown || w.dir === undefined) return unreadable(key, "it works where Orchid can't tell");
  let raw: string;
  try {
    raw = agentRepoGit([...w.args, "config", "--null", all ? "--get-all" : "--get", key], { cwd: w.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: CONFIG_LIMIT });
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; code?: string; stdout?: string; stderr?: string };
    // 1: the key is not set; anything else, or 1 with a warning, is a failed read.
    if (e.status !== 1 || e.signal || e.code || String(e.stderr ?? "").trim() || String(e.stdout ?? "")) return unreadable(key, String(e.stderr ?? e.code ?? e.signal ?? (err as Error).message).trim().split(GIT_OUTPUT)[0]!);
    raw = "";
  }
  const stored = raw.split("\0").slice(0, -1);
  const dir = gitDirOf(w);
  if (dir === undefined) return unreadable(key, "git could not name its git folder");
  const global = globalConfigValues(key, dir);
  if (global === undefined) return unreadable(key, "git could not read the global config");
  if (!all) return { ok: true, out: [stored.at(-1) ?? global.at(-1)].filter((v) => v !== undefined) };
  return { ok: true, out: [...global, ...stored, ...set] };
}

const unreadable = (key: string, why: string): Checked<never> => ({
  ok: false,
  why: `Orchid could not read the git setting ${key} the command would use (${why})`,
  fix: "Check the repository's git config (`git config --list --show-origin`), then run the command again.",
});
