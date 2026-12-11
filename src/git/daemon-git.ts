import type { ExecFileSyncOptions, SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { indexAge, writeIndexCopy } from "./index-copy.js";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { ALTERNATE_REFS_NONE, IN_PLACE, INTO_SUBMODULES, NO_PROGRAMS, safeGitConfig, safeGitEnv, type OwnerConfig } from "./safe.js";
import { adminOf, dropScratchRepo, scratchPin, scratchRepo } from "./scratch.js";
import { fromGit } from "./reported-path.js";
import { gitFolderProblem, REDIRECT_VARS } from "./alternates.js";
import { copyGitFolder, type Jail, type JailDirs, jailEnv, jailScratchOf, jailWords, NO_JAIL, placeJail, readPlaceFiles } from "../authority/place-jail.js";
import { excludeLines } from "./owner-files.js";
import { inodeText } from "../fs/identity.js";
import { StampCache } from "../fs/stamp-cache.js";
import { outsideProjects } from "../setup/empty-dir.js";
import { gitCredentialEnv } from "../forge/cli.js";
import { real, tryReal } from "../authority/real-path.js";
import { parseGitArgs } from "../authority/git-args.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { heldBase, passedBase, readKept } from "./base-kept.js";
import { judgeRemoteName, judgeRewrite, judgeUrl, oneUrl, overNetwork, urlLines } from "./remote-url.js";
import { budgetOf, failureOf, GitRefusal, gitProcess, gitProcessOut, gitProgram, helperBudget, setJailer, UnbornHead, type Checked, type Failure } from "./process.js";

/**
 * Every git Orchid runs goes through here (a test refuses any other way to start git).
 *
 * Agents work in their own clones under `<project>-worktrees/` and `<project>-checks/`, which they
 * can write: the clone's `.git/config` may name a filter, a textconv or an fsmonitor program, and
 * its `.git` may point anywhere. Git that Orchid runs there would run that program with the
 * owner's logins. So git aimed at an agent's place never reads the place's own git folder: it runs
 * with GIT_DIR pinned to a daemon-owned mirror of it (`<project>/.orchid/mirrors/<place>.git`,
 * refreshed from the clone by a hardened local fetch) and GIT_WORK_TREE at the place. Git reads
 * only the mirror's config (Orchid's), the owner's global config and the safe overrides.
 *
 * The main repository is read-only to agents under the sandbox, so git there runs as it is, with
 * the overrides of src/git/safe.ts.
 */

/** Where an agent's place belongs: the project root, the place, and its area. */
export interface AgentPlace {
  root: string;
  place: string;
  area: "worktrees" | "checks";
}

const AREAS = [
  ["-worktrees", "worktrees"],
  ["-checks", "checks"],
] as const;


function isRealDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The agent place `dir` is in (by path alone, no git): a folder directly under `<project>-worktrees/` or `<project>-checks/`. */
export function agentPlaceOf(dir: string): AgentPlace | undefined {
  const full = real(dir);
  for (let at = full; path.dirname(at) !== at; at = path.dirname(at)) {
    const parent = path.dirname(at);
    const name = path.basename(parent);
    for (const [suffix, area] of AREAS) {
      if (!name.endsWith(suffix) || name.length === suffix.length) continue;
      const root = path.join(path.dirname(parent), name.slice(0, -suffix.length));
      if (isRealDir(path.join(root, ".git"))) return { root, place: at, area };
    }
  }
  return undefined;
}

/**
 * The agents' area `dir` is in or is (`<project>-worktrees` or `<project>-checks` itself, or
 * anything below), by path alone. Agents can write below an area, so Orchid runs git there only
 * pinned to a place it made.
 */
export function agentAreaOf(dir: string): { root: string; area: string } | undefined {
  const full = real(dir);
  for (let at = full; path.dirname(at) !== at; at = path.dirname(at)) {
    const name = path.basename(at);
    for (const [suffix] of AREAS) {
      if (!name.endsWith(suffix) || name.length === suffix.length) continue;
      const root = path.join(path.dirname(at), name.slice(0, -suffix.length));
      if (isRealDir(path.join(root, ".git"))) return { root, area: at };
    }
  }
  return undefined;
}

/** A place's name: letters, digits, dot, dash and underscore; no slashes, not `.` or `..`, no leading dash (read as an option). Orchid's own places start with a dot. */
export const PLACE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

export function areaDir(root: string, area: AgentPlace["area"]): string {
  return path.join(path.dirname(root), `${path.basename(root)}-${area}`);
}

/** The places in an area: its real folders (never links), Orchid's cache aside. */
export function placesIn(root: string, area: AgentPlace["area"]): string[] {
  const dir = areaDir(root, area);
  try {
    return readdirSync(dir)
      .filter((n) => n !== ".agent-cache" && isRealDir(path.join(dir, n)))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

export function mirrorDir(p: AgentPlace): string {
  return path.join(p.root, ".orchid", "mirrors", `${p.area}-${path.basename(p.place)}.git`);
}

/**
 * The one hardened way Orchid's git runs on, fetches from or pushes into a repository an agent
 * could have written (#317, class 2: Orchid's own git running with config or hooks an agent can
 * write). Every such call goes through agentRepoGit, and git started any other way that reaches
 * into an agents' area is refused (agentRemote below; test/git/one-git.test.ts enforces both).
 *
 * - No system and no global config (AGENT_REPO_ENV): the repository's own config and Orchid's
 *   overrides are all that git reads there.
 * - No hooks, and every program-valued key overridden (safe.ts SAFE_GIT_CONFIG).
 * - No automatic gc or maintenance: they run with the repository's config, and gc runs the programs
 *   `gc.recentObjectsHook` names, a list no value turns off. A push into a clone ran receive-pack's
 *   `maintenance run --auto` and `gc --auto`, and the clone's hook ran as the daemon (PR #283
 *   review). So `receive.autogc`, `gc.auto` and `maintenance.auto` are off.
 * - No lazy fetch (GIT_NO_LAZY_FETCH): a missing object is not fetched from a promisor remote,
 *   whose uploadpack and URL the repository's config names.
 * - On the other side of a local transport (the upload-pack or receive-pack that runs in the
 *   agent's repository), all of the above again: git clears command-line config for it, so it gets
 *   its own on its command line and in its environment. receive-pack's connectivity check reads the
 *   repository's own objects as an alternate (its quarantine), so the alternate-refs command is
 *   overridden there too (ALTERNATE_REFS_NONE, the shell's own `exit`).
 */
const DEV_NULL = process.platform === "win32" ? "NUL" : "/dev/null";
const AGENT_REPO_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: DEV_NULL, GIT_NO_LAZY_FETCH: "1" } as const;
const NO_AUTO_MAINTENANCE = ["receive.autogc=false", "gc.auto=0", "maintenance.auto=false"];

/** The config every git on an agent's repository runs with, both sides of a transport. */
function agentRepoConfig(): string[] {
  return [...safeGitConfig({ ...process.env, ...AGENT_REPO_ENV }).map(([k, v]) => `${k}=${v}`), "core.alternateRefsPrefixes=", ...NO_AUTO_MAINTENANCE];
}

/** `s` as one word for the shell git runs the other side's command with. */
const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

// (uploadpack.packObjectsHook is honoured only from protected config, never the repository's.)
const TRANSPORT_CONFIG = ["uploadpack.allowAnySHA1InWant=true", "receive.denyCurrentBranch=ignore", "receive.fsckObjects=true"];
/** git for the shell that starts the other side: its absolute path, with `/` on Windows, where git's own sh reads it. */
const shellGit = () => shq(process.platform === "win32" ? gitProgram().replace(/\\/g, "/") : gitProgram());
/**
 * The other side's command line. With `jail`, git there runs confined to the agent's own place
 * (place-jail.ts, #537 review): what it reads through a redirect planted after Orchid's check is only
 * what the agent can read already.
 */
const otherSide = (cmd: string, extra: readonly string[] = TRANSPORT_CONFIG, jail?: { jail: Jail; dirs: JailDirs }) =>
  `${repoEnvWords()} ${jailed(jail)}${shellGit()} ${[...agentRepoConfig(), ...extra].map((c) => `-c ${shq(c)}`).join(" ")} ${cmd}`;
/** AGENT_REPO_ENV as the shell's assignments. */
const repoEnvWords = () => Object.entries(AGENT_REPO_ENV).map(([k, v]) => `${k}=${shq(v)}`).join(" ");
/**
 * The jail's words in front of git, or none. The other side gets AGENT_REPO_ENV and a PATH of git's and the system's folders, and the
 * protocol version git hands it (GIT_PROTOCOL, read by the shell that starts it), nothing else.
 */
const jailed = (jail?: { jail: Jail; dirs: JailDirs }) =>
  jail ? `${jailWords(jail.jail, jail.dirs, gitProgram(), [["PATH", `${path.dirname(gitProgram())}:/usr/bin:/bin`], ...Object.entries(AGENT_REPO_ENV)]).map(shq).join(" ")} GIT_PROTOCOL="$GIT_PROTOCOL" ` : "";
type Confined = { jail: Jail; places: string[] } | undefined;
/** Only for a fetch from a repository of Orchid's or the owner's that needs a commit by name (makePlace). */
const UPLOAD_PACK = (c?: Confined) => `--upload-pack=${otherSide("upload-pack", TRANSPORT_CONFIG, c && { jail: c.jail, dirs: { ro: c.places } })}`;
const RECEIVE_PACK = (c?: Confined) => `--receive-pack=${otherSide("receive-pack", TRANSPORT_CONFIG, c && { jail: c.jail, dirs: { ro: [], rw: c.places } })}`;
const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: AGENT_REPO_ENV.GIT_NO_LAZY_FETCH } as const;
const TRANSPORT: Record<string, (c?: Confined) => string> = { fetch: UPLOAD_PACK, pull: UPLOAD_PACK, clone: UPLOAD_PACK, "ls-remote": UPLOAD_PACK, push: RECEIVE_PACK };
/**
 * The same other side for git's local transports started any other way (execGit, spawnGit): a
 * repository of Orchid's or the owner's, so git's own receive rules stay (no denyCurrentBranch=ignore).
 */
const PLAIN_UPLOAD_PACK = () => `--upload-pack=${otherSide("upload-pack", [])}`;
const PLAIN_TRANSPORT: Record<string, () => string> = { fetch: PLAIN_UPLOAD_PACK, pull: PLAIN_UPLOAD_PACK, clone: PLAIN_UPLOAD_PACK, "ls-remote": PLAIN_UPLOAD_PACK, push: () => `--receive-pack=${otherSide("receive-pack", ["receive.fsckObjects=true"])}` };

/** agentRepoGit's own option: confine the other side of a transport to this repository's folder (historyCopy's source). */
export interface AgentRepoOptions {
  confine?: string;
}

/**
 * Git on, from or into a repository an agent could have written: the one hardened entry point
 * (see above). A fetch, pull, clone or ls-remote gets the hardened upload-pack, a push the hardened
 * receive-pack. Otherwise as execGit.
 */
export function agentRepoGit(args: string[], options: ExecFileSyncOptions & GitOptions & AgentRepoOptions & { encoding: BufferEncoding }): string;
export function agentRepoGit(args: string[], options: ExecFileSyncOptions & GitOptions & AgentRepoOptions): string | Buffer;
export function agentRepoGit(args: string[], { exact, confine, ...options }: ExecFileSyncOptions & GitOptions & AgentRepoOptions): string | Buffer {
  const at = subcommandAt(args);
  if (at < 0) throw new Error("agentRepoGit runs a git subcommand.");
  refuseUnusedTransport(args, at);
  const pack = TRANSPORT[args[at]!];
  if (pack) refuseOwnPack(args, at);
  // A transport into or out of a place's own git folder: that folder judged as every place's is
  // (#537 review), and its other side confined to the place (place-jail.ts), so a redirect planted
  // after the judging leads nowhere the agent can't read. No jail on this machine: refused, never run
  // plain (syncMirror and historyCopy fetch from a checked copy there instead).
  const places = [...refuseUnjudgedPlace(args, placedCwd(options.cwd)), ...(confine ? [confine] : [])];
  let confined: Confined;
  if (pack && places.length) {
    const jail = placeJail();
    if (!jail) throw new Error(`Orchid runs no git ${args[at]} with ${places.join(", ")}: ${NO_JAIL}.`);
    confined = { jail, places };
  }
  // safe.bareRepository=explicit: git finds no bare repository on its way up from where it runs (a
  // folder of plain files an agent wrote, whose config git would read); one named explicitly opens.
  const full = [...[...agentRepoConfig(), "safe.bareRepository=explicit"].flatMap((c) => ["-c", c]), ...args.slice(0, at + 1), ...(pack ? [pack(confined)] : []), ...args.slice(at + 1)];
  // No variable points this git at other objects (#537 review): only a place's pin sets GIT_COMMON_DIR.
  const env: NodeJS.ProcessEnv = { ...(options.env ?? ownEnv()), ...AGENT_REPO_ENV };
  for (const k of REDIRECT_VARS) delete env[k];
  const inv = invocation(full, placedCwd(options.cwd), env, { exact }, true);
  return gitProcessOut(inv.args, { stdio: "pipe", ...options, cwd: options.cwd as string, env: inv.env });
}

export const HARDENED_FETCH = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  // Local only. Each transport by name too: the environment allows the usual ones by name
  // (SAFE_PROTOCOLS in safe.ts), and a name beats `protocol.allow`.
  "protocol.allow=never",
  "protocol.https.allow=never",
  "protocol.http.allow=never",
  "protocol.ssh.allow=never",
  "protocol.git.allow=never",
  "protocol.file.allow=always",
  "transfer.fsckObjects=true",
  "fetch.recurseSubmodules=false",
  "submodule.recurse=false",
  "gc.auto=0",
  "maintenance.auto=false",
].flatMap((c) => ["-c", c]);

/**
 * Replace refs (`git replace --graft`) and `.git/info/grafts` make one commit's history stand in for
 * another's, so `merge-base --is-ancestor` and every other history check would answer about the
 * fake history (#89 review). Orchid's git sees only real commits: both are needed, git has no one
 * switch for the two.
 */
export const REAL_HISTORY_ENV = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: process.platform === "win32" ? "NUL" : "/dev/null" } as const;

/**
 * Orchid's git never reads Git's system config, on any OS (#180). Under Program Files only an
 * administrator can write it, but a per-user install (the user-only installer, scoop) keeps it in
 * the owner's own folders, where an agent could add a filter or diff driver, an alias, an editor
 * or a credential helper for Orchid's git to run; no protected-path rule names that file.
 *
 * What Orchid needed from it on Windows (#16) is read once, as data, and passed on: Git for
 * Windows installs with core.autocrlf=true there, and a git without it reads every CRLF file in
 * the owner's checkout as modified. So are the other line-ending settings, core.longpaths, the
 * TLS backend (schannel uses the Windows certificate store), and the install's own credential
 * helper by name (`manager`, never a program path or a `!` command), so pushes keep their login.
 * A key the owner's global config sets is left to it, as the owner's git would. A repository's
 * own config of these keys gives way to the carried value (they are passed as `-c` is); for line
 * endings that changes only how Orchid's own checkouts are written.
 * Snapshots (src/backup/snapshot.ts) carry nothing: they store a file's bytes exactly.
 */
const CARRIED_KEYS = /^(core\.(autocrlf|eol|safecrlf|longpaths)|http\.sslbackend|credential\.helper)$/;
/** Credential helpers Git for Windows ships, run by name from the install. */
const KNOWN_HELPERS = new Set(["manager", "manager-core", "wincred"]);

/**
 * The env Orchid reads the system and global config with: no repository location, and neither
 * GIT_CONFIG_SYSTEM nor GIT_CONFIG_NOSYSTEM, so the `--system` read is the install's own file,
 * never one the environment points at or skips.
 */
export function systemReadEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of [...LOCATION_VARS, "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) delete out[k];
  return out;
}

/**
 * The carried settings the owner's git takes from the system config: set there, not in the global
 * config. `system` is how the system config is read (tests point it at a file).
 */
export function carriedSystemSettings(system: string[] = ["--system"]): [string, string][] {
  const read = (scope: string[]): [string, string][] => {
    // `git config` reads the file as data: nothing it says runs here.
    // Run outside every project (#184): no repository found above it, no git.exe from its folder.
    const at = outsideProjects(systemReadEnv());
    const r = gitProcess(["config", ...scope, "--null", "--get-regexp", CARRIED_KEYS.source], { cwd: at.cwd, env: at.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: helperBudget() });
    // 1: none set. A read that fails carries nothing either: Orchid's git then fails to fetch rather than read more.
    if (r.status !== 0) return [];
    return r.stdout
      .split("\0")
      .filter(Boolean)
      .map((e): [string, string] => {
        const nl = e.indexOf("\n");
        // A key with no value (a bare `autocrlf`) is true, as git reads it.
        return nl < 0 ? [e.toLowerCase(), "true"] : [e.slice(0, nl).toLowerCase(), e.slice(nl + 1)];
      });
  };
  const global = new Set(read(["--global"]).map(([k]) => k));
  const out = new Map<string, string[]>();
  for (const [k, v] of read(system)) {
    if (global.has(k) || !CARRIED_KEYS.test(k)) continue;
    // credential.helper is a list, which an empty value clears; the rest take their last value.
    if (k !== "credential.helper") out.set(k, [v]);
    else if (v === "") out.delete(k);
    else if (KNOWN_HELPERS.has(v)) out.set(k, [...(out.get(k) ?? []), v]);
  }
  return [...out].flatMap(([k, vs]) => vs.map((v): [string, string] => [k, v]));
}

let carried: [string, string][] | undefined;

/**
 * The env that keeps the system config out (every OS) and, on Windows, adds the carried settings
 * after the `GIT_CONFIG_*` entries `env` already has. Always: no marker in the inherited
 * environment can say they are already there and skip them.
 */
export function systemConfigEnv(platform: NodeJS.Platform = process.platform, settings?: [string, string][], env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: "1" };
  if (platform !== "win32") return out;
  const list = settings ?? (carried ??= carriedSystemSettings());
  if (!list.length) return out;
  const base = Number(env.GIT_CONFIG_COUNT) || 0;
  list.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${base + i}`] = k;
    out[`GIT_CONFIG_VALUE_${base + i}`] = v;
  });
  out.GIT_CONFIG_COUNT = String(base + list.length);
  return out;
}

/** The keys the overrides keep as the owner's global config sets them (SAFE_GIT_CONFIG). */
const OWNER_KEYS = /^(core\.sshcommand|(commit|tag|push)\.gpgsign|log\.showsignature|merge\.verifysignatures|gpg\.(program|(openpgp|x509|ssh)\.program|ssh\.defaultkeycommand))$/;
/**
 * The owner's values per global config location, and per place git works where an `includeIf`
 * makes the place matter (#317, class 3: a cache must not outlive what it describes; #367; #437). A StampCache (src/fs/stamp-cache.ts): a value is used again only while every
 * file it was read from (the global config, each file it includes or names to include, the HEAD an
 * `onbranch:` matches against) is as it was when read, stamped before and after the read.
 */
const ownerCache = new StampCache<OwnerRead>("the owner's global git config");

/** The global config files git looks at under `env`, before any include. */
function globalFiles(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  return env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config"), path.join(home, ".gitconfig")];
}

/**
 * The owner's whole global config with its includes and where each line came from
 * (`--show-origin --list`), read where `at` says git works, else with no location: the one read
 * of it per answer (#437), which both the values and the files they came from are taken from.
 */
function readOwnerList(env: NodeJS.ProcessEnv, at?: GlobalAt): Checked<string> {
  const here = at ? readOwnerGlobal(["--show-origin", "--list"], env, at) : undefined;
  return here?.ok ? here : readOwnerGlobal(["--show-origin", "--list"], env);
}

/**
 * The files the owner's global config is read from where `at` says git works, from its
 * `--show-origin --list` (`out`; undefined when git could not read it): the global config files
 * git looks at, every file it includes, and every file an `include.path` or `includeIf.*.path`
 * names, matched or not (one made or changed later counts too). Undefined when an include names a
 * file Orchid cannot place as git would (`~user/`, `%(prefix)/`): its values are then read again
 * every time, never cached (PR #283 round 5).
 */
function filesOf(out: string | undefined, env: NodeJS.ProcessEnv, at?: GlobalAt): string[] | undefined {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const files = globalFiles(env);
  // git could not read a config that exists (an include it cannot open, a bad line): Orchid cannot know which
  // files it depends on, so nothing is cached and the values are read again every time, as for `~user/`
  // (fails closed). No global file at all is an empty config, cached: making one later changes its stamp.
  if (out === undefined && files.some((f) => existsSync(f))) return undefined;
  const parts = (out ?? "").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i]!.startsWith("file:") ? parts[i]!.slice("file:".length) : undefined;
    if (origin === undefined) continue;
    files.push(origin);
    const nl = parts[i + 1]!.indexOf("\n");
    const key = (nl < 0 ? parts[i + 1]! : parts[i + 1]!.slice(0, nl)).toLowerCase();
    if (nl < 0 || !/^include(if\..*)?\.path$/s.test(key)) continue;
    const file = includedFile(parts[i + 1]!.slice(nl + 1), origin, home);
    if (file === undefined) return undefined;
    files.push(file);
  }
  if (at?.gitDir) files.push(path.join(ownGitDir(at.gitDir), "HEAD"));
  return [...new Set(files)];
}

/** The files the owner's global config is read from where `at` says git works (filesOf), read now. */
export function ownerConfigFiles(env: NodeJS.ProcessEnv, at?: GlobalAt): string[] | undefined {
  const read = readOwnerList(env, at);
  return filesOf(read.ok ? read.out : undefined, env, at);
}

/**
 * The file an `include.path` value names, read in `origin`; undefined when Orchid cannot place it as
 * git does (`~user/`, `%(prefix)/`). On Windows `~\\` is the home folder too (PR #283 round 7):
 * listing a file git may not read only makes Orchid read the values again sooner, never later.
 */
export function includedFile(value: string, origin: string, home: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const homeRelative = value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"));
  if ((value.startsWith("~") && !homeRelative) || value.startsWith("%(")) return undefined;
  const named = homeRelative ? path.join(home, value.slice(2)) : value;
  return path.isAbsolute(named) ? named : path.join(path.dirname(origin), named);
}

/** Where git works, for reading the owner's global config as git would read it there. */
export interface GlobalAt {
  /** The global options before the subcommand (only -C, --git-dir, --work-tree and --bare are taken). */
  args?: string[];
  cwd?: string;
  /** The git folder git works in (GIT_DIR), when it is pinned. */
  gitDir?: string;
}

/**
 * The git folder an agent's own git would have in place of Orchid's mirror of it: conditions
 * (`includeIf "gitdir:..."`) are matched against the folder the agent's git works in, not the
 * mirror Orchid reads in its stead.
 */
function ownGitDir(gitdir: string): string {
  const m = /^(worktrees|checks)-(.+)\.git$/.exec(path.basename(gitdir));
  const mirrors = path.dirname(gitdir);
  if (!m || path.basename(mirrors) !== "mirrors" || path.basename(path.dirname(mirrors)) !== ".orchid") return gitdir;
  return path.join(areaDir(path.dirname(path.dirname(mirrors)), m[1] as AgentPlace["area"]), m[2]!, ".git");
}

/** The options of `args` that say where git works (-C, --git-dir, --work-tree, --bare), before the subcommand. */
function locationOptions(args: readonly string[]): string[] {
  const at = subcommandAt([...args]);
  const head = at < 0 ? args : args.slice(0, at);
  const out: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i]!;
    if ((a === "-C" || a === "--git-dir" || a === "--work-tree") && head[i + 1] !== undefined) out.push(a, head[++i]!);
    else if (a === "--bare" || a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) out.push(a);
    else if (a === "-c" || a === "--config-env" || a === "--namespace" || a === "--attr-source" || a === "--shallow-file") i++;
  }
  return out;
}

/**
 * Read the owner's global git config as data, with every file it includes (`--includes`), as git
 * reads it where `at` says git works (PR #283 round 3): an `include.path` and an `includeIf` whose
 * condition matches there (`gitdir:`, `onbranch:`, `hasconfig:`) count, as they do for the owner's
 * own git. Without `--includes`, and from `/`, the owner's included aliases, push.default,
 * core.sshCommand and signing were lost.
 *
 * Only reads: `git config --global` prints values of the owner's own files (which agents cannot
 * write, the protected paths) and runs nothing. Where the git folder is known it is pinned
 * (GIT_DIR), so git does not go looking; the system config, hooks, fsmonitor and lazy fetch stay
 * off as for every git on an agent's repository. Undefined when git fails there (an unsafe
 * owner, a broken repository): the caller then reads with no location.
 */
function readOwnerGlobal(read: string[], env: NodeJS.ProcessEnv, at?: GlobalAt): Checked<string> {
  const base = { ...systemReadEnv(env), GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" };
  let cwd: string;
  let where: string[] = [];
  let runEnv: NodeJS.ProcessEnv;
  if (!at) {
    // Windows looks for git.exe in the working folder first: there it runs in Orchid's empty
    // folder (which every git there checks anyway, for hooks). Elsewhere the working folder picks
    // no program, and the root makes nothing in Orchid's state folder.
    const out = process.platform === "win32" ? outsideProjects(systemReadEnv(env)) : { cwd: "/", env: { ...systemReadEnv(env), GIT_CEILING_DIRECTORIES: "/" } };
    cwd = out.cwd;
    runEnv = { ...out.env, GIT_CONFIG_NOSYSTEM: "1" };
  } else {
    // With the git folder pinned, where git runs decides nothing: outside every project, as above.
    cwd = at.cwd ?? (process.platform === "win32" ? outsideProjects(systemReadEnv(env)).cwd : "/");
    runEnv = at.gitDir ? { ...base, GIT_DIR: ownGitDir(at.gitDir) } : base;
    where = at.gitDir ? [] : locationOptions(at.args ?? []);
  }
  const config = [...agentRepoConfig(), "safe.bareRepository=explicit"].flatMap((c) => ["-c", c]);
  const budget = helperBudget();
  const r = gitProcess([...where, ...config, "config", "--global", "--includes", "--null", ...read], { cwd, env: runEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: budget });
  // 1: none of these keys is set.
  if (r.status === 0) return { ok: true, out: r.stdout };
  if (r.status === 1 && !r.error && !r.signal) return { ok: true, out: "" };
  const f = failureOf(r, budget);
  const said = String(r.stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).find(Boolean);
  return { ok: false, why: `git could not read the owner's global git config${f.cause ? `: ${f.cause}` : said ? `: ${said}` : ""}`, fix: f.kind === "error" ? "Fix the line git names in your global git config (`git config --global --list` shows it); Orchid tries again on its own." : f.fix, kind: f.kind };
}

/** What one read of the owner's global config says: the values of the keys the overrides keep, and whether any include is conditional. */
interface OwnerRead {
  values: Map<string, string>;
  /** Some file sets an `includeIf`: what git reads then depends on where it works. */
  conditional: boolean;
  /** The files it came from (filesOf), when they can be told. */
  files: string[];
}

/**
 * The owner's values for the keys the overrides keep, and the files they came from, from one
 * `--show-origin --list` read where `at` says git works, else with no location (readOwnerList). A
 * config git can't read at all is never "the owner set none" (#375): Orchid's git would read the
 * same files, so it refuses here, with git's reason, rather than run without the owner's settings.
 * No global file at all is an empty config, as git reads it.
 */
function ownerRead(env: NodeJS.ProcessEnv, at?: GlobalAt): { value: OwnerRead; inputs: string[] | undefined } {
  const read = readOwnerList(env, at);
  const inputs = filesOf(read.ok ? read.out : undefined, env, at);
  if (!read.ok) {
    // filesOf names files only when none of the global files exists.
    if (inputs) return { value: { values: new Map(), conditional: false, files: inputs }, inputs };
    throw new GitRefusal(`${read.why}, so Orchid runs no git with it`, read.kind === "refused" || read.kind === undefined ? "error" : read.kind, read.fix);
  }
  const values = new Map<string, string>();
  let conditional = false;
  const parts = read.out.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const entry = parts[i + 1]!;
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    if (/^includeif\./i.test(key)) conditional = true;
    // As `--get-regexp` matches: against the key as git prints it (section and name lower case).
    if (!OWNER_KEYS.test(key)) continue;
    // The last value wins, as git reads one; a key with no value is true.
    values.set(key.toLowerCase(), nl < 0 ? "true" : entry.slice(nl + 1));
  }
  return { value: { values, conditional, files: inputs ?? [] }, inputs };
}

/**
 * The owner's own global git config for the keys the overrides keep (src/git/safe.ts), read as
 * data with its includes (readOwnerGlobal), per global config location, and again whenever one of
 * the files it came from changes (ownerCache). Where git works (`at`) can change the answer only
 * through an `includeIf`: with none in any of those files, the answer read with no location is
 * the answer everywhere, and is used for every place (#437: one read, not one or two per git
 * start); with one, the answer is read and kept per place. Agents cannot write the global config
 * (the protected paths), so its values are the owner's. Nothing there is run here.
 */
export function ownerGlobalConfig(env: NodeJS.ProcessEnv = process.env, at?: GlobalAt): OwnerConfig {
  // agentRepoGit reads no global config: nothing to read.
  if (env.GIT_CONFIG_GLOBAL === DEV_NULL) return () => undefined;
  const where = [env.GIT_CONFIG_GLOBAL, env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME].join("\0");
  const anywhere = ownerCache.getFound(where, globalFiles(env), () => ownerRead(env));
  if (!at || !anywhere.conditional) return (key) => anywhere.values.get(key);
  // The files the read with no location came from name every include, matched or not: stamped from the first read here.
  const here = ownerCache.getFound(`${where}\0${JSON.stringify([at.cwd, at.gitDir, locationOptions(at.args ?? [])])}`, [...anywhere.files, ...(at.gitDir ? [path.join(ownGitDir(at.gitDir), "HEAD")] : [])], () => ownerRead(env, at));
  return (key) => here.values.get(key);
}

/**
 * Every value of `key` in the owner's global git config and the files it includes, read as data
 * where git works (readOwnerGlobal): for the landing check, whose reads of an agent's repository
 * go through agentRepoGit, which reads no global config (#317). `gitDir` is the git folder the
 * agent's command works in, so an `includeIf` matches as it would for the agent's git.
 */
export function globalConfigValues(key: string, gitDir?: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  // Undefined when git can't read the global config: never "not set" (#322 review).
  const out = gitDir ? readOwnerGlobal(["--get-all", key], env, { gitDir }) : readOwnerGlobal(["--get-all", key], env);
  return out.ok ? out.out.split("\0").slice(0, -1) : undefined;
}

/**
 * The keys a config file sets, as git reads them (section and name lower case, a subsection as
 * written), its includes not followed: for restricted mode's look at what git in a place would run
 * (#317, class 1: ask git rather than parse its files again). Read as data, outside every project,
 * with no system or global config. Undefined when git cannot read the file as config.
 */
export function configFileKeys(file: string): string[] | undefined {
  const out = process.platform === "win32" ? outsideProjects(systemReadEnv()) : { cwd: "/", env: { ...systemReadEnv(), GIT_CEILING_DIRECTORIES: "/" } };
  const r = gitProcess(["config", "--file", file, "--no-includes", "--null", "--name-only", "--list"], { cwd: out.cwd, env: { ...out.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: DEV_NULL }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: helperBudget() });
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : undefined;
}

/**
 * `args` with the overrides as `-c` right before the subcommand, where git reads them after every
 * other `-c` and `GIT_CONFIG_*` entry, so they win (#240); and NO_PROGRAMS right after it (#239).
 * Git without a subcommand (`--version`) is left as it is.
 */
export function hardened(args: string[], env: NodeJS.ProcessEnv, cwd: string): string[] {
  const at = subcommandAt(args);
  if (at < 0) return args;
  const sub = args[at]!;
  const owner = ownerGlobalConfig(env, { args, cwd, gitDir: env.GIT_DIR });
  const config = safeGitConfig(env, owner).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
  const rest = args.slice(at + 1);
  const after = sub === "stash" && rest[0] === "show" ? ["show", ...NO_PROGRAMS.diff!] : (NO_PROGRAMS[sub] ?? []);
  return [...args.slice(0, at), ...config, sub, ...after, ...rest.slice(sub === "stash" && rest[0] === "show" ? 1 : 0)];
}

/** git's messages in English whatever the owner's locale: code that matches stderr text (backup's missing-object check) relies on it. */
const STABLE_MESSAGES = { LC_ALL: "C", LANGUAGE: "" } as const;

/** `exact`: carry no system settings (git that must keep a file's bytes, see systemConfigEnv). */
function baseEnv(extra: NodeJS.ProcessEnv = {}, exact = false): NodeJS.ProcessEnv {
  // Orchid's own environment never points its git at other objects (#537 review): a caller's pin (a
  // linked worktree's GIT_COMMON_DIR) is the only way one of these gets in.
  const inherited = { ...process.env };
  for (const k of REDIRECT_VARS) delete inherited[k];
  const env = { ...inherited, ...extra };
  const safe = safeGitEnv(env, ownerGlobalConfig(env));
  return { ...safe, ...systemConfigEnv(process.platform, exact ? [] : undefined, safe), GIT_TERMINAL_PROMPT: "0", ...REAL_HISTORY_ENV, ...STABLE_MESSAGES };
}

const LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];

/** The env of git Orchid aims at its own repositories by explicit flags: no location inherited. */
function ownEnv(): NodeJS.ProcessEnv {
  const env = baseEnv();
  for (const k of LOCATION_VARS) delete env[k];
  return env;
}

/**
 * Refuse git aimed at an agents' area by the raw runners that skip placedInvocation (plain,
 * existingTip): the folder it runs in, its git folder, its work tree and any repository a
 * transport word names must all be outside every area, so no git reaches a place's own git folder
 * without cloneProblem judging it first (#537 review). Fails closed on a path it can't judge.
 */
function ownReposOnly(args: string[], cwd: string): void {
  const inArea = (p: string) => {
    try {
      return agentAreaOf(p) !== undefined;
    } catch {
      return true;
    }
  };
  const at = subcommandAt(args);
  let dir = cwd;
  const named = [cwd];
  for (let i = 0; i < (at < 0 ? args.length : at); i++) {
    const a = args[i]!;
    if ((a === "-C" || a === "--git-dir" || a === "--work-tree") && args[i + 1] !== undefined) {
      const p = join(dir, args[++i]!);
      if (a === "-C") dir = p;
      named.push(p);
    } else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) named.push(join(dir, a.slice(a.indexOf("=") + 1)));
    else if (a === "-c") i++;
  }
  const there = named.find(inArea) ?? agentRemote(args, cwd);
  if (there) throw new Error(`Orchid's own-repository git runs nothing in the agents' area (${there}): git there goes through execGit, spawnGit or agentRepoGit, which judge the place first (#537).`);
}

function plain(args: string[], cwd: string): string {
  ownReposOnly(args, cwd);
  const env = ownEnv();
  const full = hardened(args, env, cwd);
  try {
    return (gitProcessOut(full, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) as string).trim();
  } catch (err) {
    throw unbornOr(err, full, cwd, env);
  }
}

/**
 * git's words when a revision can't be resolved: on HEAD in a repository with no commits, these
 * are what it says (rev-parse's "Needed a single revision", log's "does not have any commits yet",
 * a range's "ambiguous argument 'HEAD'", ...).
 */
const UNRESOLVED_SAID = /Needed a single revision|unknown revision|bad (default )?revision|(not a valid|invalid|malformed) object name|invalid reference|not a valid commit name|not a valid ref/i;
/** git's own words for a branch with no commits, whatever the arguments named (`git log` with none). */
const NO_COMMITS_SAID = /does not have any commits yet/i;
/** An argument that names HEAD, alone or in a revision expression (HEAD^{commit}, HEAD~1, x..HEAD, @). */
const HEAD_WORD = /(^|\.\.\.?|\^)(HEAD|@)(?=$|[~^:]|\.\.|@\{|\{)/;

/**
 * The typed answer for a read of HEAD that failed because the repository has no commits yet (#489):
 * `err` (git's failure, its command line in the message) becomes UnbornHead when git said the
 * branch has no commits, or the subcommand's arguments name HEAD and git said it could not resolve
 * a revision; and in both cases a look of its own proves HEAD names a branch that does not exist.
 * Anything else is `err` as it was.
 */
export function unbornOr(err: unknown, args: string[], cwd: string, env: NodeJS.ProcessEnv): unknown {
  if (err instanceof GitRefusal) return err;
  const at = subcommandAt(args);
  if (at < 0) return err;
  const said = String((err as { stderr?: unknown }).stderr ?? "");
  if (!NO_COMMITS_SAID.test(said) && !(args.slice(at + 1).some((a) => HEAD_WORD.test(a)) && UNRESOLVED_SAID.test(said))) return err;
  const unborn = unbornAt(args.slice(0, at), cwd, env);
  return unborn ? new UnbornHead(unborn.repo, unborn.branch, unborn.existing) : err;
}

/**
 * Whether git run with `global` (its options before the subcommand: -C, --git-dir, -c) works in a
 * repository whose HEAD names a branch that does not exist: the branch and the repository's
 * folder, or undefined when that is not proven (a detached HEAD, a branch that exists, any read
 * that fails). Helper reads, timed with the helper budget.
 */
function unbornAt(global: string[], cwd: string, env: NodeJS.ProcessEnv): { repo: string; branch: string; existing?: string } | undefined {
  const read = (args: string[]) => gitProcess([...global, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: helperBudget() });
  const sym = read(["symbolic-ref", "--quiet", "HEAD"]);
  const branch = sym.status === 0 ? sym.stdout.trim() : "";
  if (!branch.startsWith("refs/heads/")) return undefined;
  // git's quiet 1: no such ref; then no ref listed under the name either (not one it can't read).
  const tip = read(["rev-parse", "--verify", "--quiet", "--end-of-options", branch]);
  if (tip.status !== 1 || tip.stdout.trim() || String(tip.stderr ?? "").trim()) return undefined;
  const listed = read(["for-each-ref", "--format=%(refname)", "--end-of-options", branch]);
  if (listed.status !== 0 || listed.stdout.trim()) return undefined;
  const top = read(["rev-parse", "--absolute-git-dir"]);
  if (top.status !== 0) return undefined;
  const gitDir = fromGit(top.stdout.trim());
  // A branch with commits elsewhere (a fetched origin/main): the fix is to switch to it, not to commit.
  const others = read(["for-each-ref", "--count=20", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  const existing = others.status === 0 ? others.stdout.split(GIT_OUTPUT).find((r) => r && !r.endsWith("/HEAD")) : undefined;
  return { repo: path.basename(gitDir) === ".git" ? path.dirname(gitDir) : gitDir, branch, ...(existing ? { existing } : {}) };
}

/** A cheap fingerprint of what the clone's git state is now: HEAD, the index and the refs. */
function fingerprint(gitdir: string): string {
  const parts: string[] = [];
  const stamp = (p: string) => {
    try {
      const s = lstatSync(p, { bigint: true });
      parts.push(`${p}:${s.mtimeNs}:${s.size}:${inodeText(s)}`);
      if (s.isDirectory()) for (const n of readdirSync(p).sort()) stamp(path.join(p, n));
    } catch {
      parts.push(`${p}:-`);
    }
  };
  for (const f of ["HEAD", "index", "packed-refs", "refs/heads"]) stamp(path.join(gitdir, f));
  return parts.join("|");
}

const REF = /^ref: (refs\/heads\/[A-Za-z0-9._\/-]{1,200})\n?$/;
const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})\n?$/;

/** Read a small regular file of Orchid's own (a mirror's, the main repository's HEAD), never through a link. */
function ownFile(p: string, max = 4096): string | undefined {
  try {
    return readRegularFile(p, max, { noFollow: true });
  } catch {
    return undefined;
  }
}

/** The most of a clone's index Orchid reads into its mirror. */
const INDEX_MAX = 512 * 1024 * 1024;

/**
 * The checked copy of a clone's git folder that syncMirror fetches from where the machine has no
 * jail (place-jail.ts): kept inside the mirror's folder, Orchid's, which no agent reaches, and
 * removed with it.
 */
function cloneCopy(p: AgentPlace, mirror: string): string {
  const copy = path.join(mirror, "orchid-clone-copy.git");
  if (!existsSync(path.join(copy, "HEAD"))) {
    rmSync(copy, { recursive: true, force: true });
    plain(["init", "-q", "--bare", copy], p.root);
  }
  copyGitFolder(path.join(p.place, ".git"), copy);
  const problem = gitFolderProblem(copy);
  if (problem) throw new Error(`Orchid runs no git in ${p.place}: its copy ${problem}.`);
  return copy;
}

/** Why the clone's git folder is not one Orchid will read from, or undefined. */
export function cloneProblem(place: string): string | undefined {
  const gitdir = path.join(place, ".git");
  if (!isRealDir(gitdir)) return `${place}/.git is not a folder (a link, or a file pointing elsewhere)`;
  // Alternates (an empty placeholder the sandbox leaves borrows nothing), commondir, grafts, and a
  // link where objects or refs are kept: the one judge (#537 and its review).
  return gitFolderProblem(gitdir);
}

/**
 * Bring the mirror up to the clone: its branches, HEAD and index. Objects come by a hardened local
 * fetch; HEAD and the index are read as data. The base and remote refs come from the main
 * repository, never from the clone, so an agent's branch named like the base cannot stand in for it.
 */
export function syncMirror(p: AgentPlace, force = false): string {
  const mirror = mirrorDir(p);
  const gitdir = path.join(p.place, ".git");
  const problem = cloneProblem(p.place);
  if (problem) throw new Error(`Orchid runs no git in ${p.place}: ${problem}.`);
  if (!existsSync(path.join(mirror, "HEAD"))) {
    mkdirSync(path.dirname(mirror), { recursive: true });
    plain(["init", "-q", "--bare", mirror], p.root);
    plain(["--git-dir", mirror, "config", "core.bare", "false"], p.root);
    plain(["--git-dir", mirror, "config", "core.hooksPath", "/dev/null"], p.root);
    plain(["--git-dir", mirror, "config", "gc.auto", "0"], p.root);
    mkdirSync(path.join(mirror, "objects", "info"), { recursive: true });
    writeFileSync(path.join(mirror, "objects", "info", "alternates"), `${path.join(p.root, ".git", "objects")}\n`);
  }
  // The owner's session files Orchid copied into the place, and the sandbox's placeholders (#601),
  // are no change of the agent's: the clone's own info/exclude says so to git there, and the
  // mirror's, Orchid's, says so to Orchid's reads (#537). Written from Orchid's list, never copied from the clone an agent writes.
  const exclude = path.join(mirror, "info", "exclude");
  const excluded = `${excludeLines(p.place).join("\n")}\n`;
  if (ownFile(exclude) !== excluded) {
    mkdirSync(path.dirname(exclude), { recursive: true });
    writeFileSync(exclude, excluded);
  }
  const print = fingerprint(gitdir);
  const stampFile = path.join(mirror, "orchid-synced");
  if (!force && ownFile(stampFile, 1 << 20) === print) return mirror;
  // The clone is read only inside the jail (agentRepoGit confines a fetch from a place's own folder),
  // or, with none on this machine, through a checked copy of Orchid's (#537 review, place-jail.ts).
  const source = placeJail() ? gitdir : cloneCopy(p, mirror);
  const fromClone = (args: string[]) => agentRepoGit(["--git-dir", mirror, ...HARDENED_FETCH, "fetch", "-q", "--update-head-ok", "--no-tags", "--no-write-fetch-head", ...args], { cwd: p.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // HEAD and the index are read as data, inside the jail too, in one entry (readPlaceFiles), before
  // the fetch: a detached HEAD's commit comes in with the branches, in one jailed fetch.
  // The index's age is taken before it is read, and the mirror's copy keeps it: git's racy-clean
  // check must see the clone's index time, not the copy's (src/git/index-copy.ts).
  const indexAgeSeconds = indexAge(path.join(gitdir, "index"));
  const [headBytes, index] = readPlaceFiles(p.root, p.place, [
    { file: path.join(gitdir, "HEAD"), max: 4096 },
    { file: path.join(gitdir, "index"), max: INDEX_MAX },
  ]);
  const head = headBytes?.toString("utf8") ?? "";
  const ref = REF.exec(head);
  const sha = ref ? null : SHA.exec(head);
  fromClone(["--prune", source, "+refs/heads/*:refs/heads/*", ...(sha ? [sha[1]!] : [])]);
  plain(["--git-dir", mirror, ...HARDENED_FETCH, "fetch", "-q", "--update-head-ok", "--no-tags", "--prune", "--no-write-fetch-head", path.join(p.root, ".git"), "+refs/remotes/*:refs/remotes/*", "+refs/tags/*:refs/tags/*"], p.root);
  // The main line's local branches come from the main repository too: an agent's own copy of the
  // base branch in its clone does not stand in for the project's. The base is the one the daemon
  // resolved at its start, else the kept one (#497), never a guessed main or master.
  const mainHead = REF.exec(ownFile(path.join(p.root, ".git", "HEAD")) ?? "")?.[1];
  const base = heldBase(p.root) ?? readKept(p.root)?.branch ?? passedBase(p.root);
  const wanted = [...(base ? [`refs/heads/${base}`] : []), ...(mainHead ? [mainHead] : [])];
  // for-each-ref with no pattern lists every ref: nothing named, nothing to fetch.
  const lines = wanted.length ? plain(["--git-dir", path.join(p.root, ".git"), "for-each-ref", "--format=%(refname)", ...wanted], p.root) : "";
  const mainLine = [...new Set(lines.split(GIT_OUTPUT).filter(Boolean))];
  if (mainLine.length) plain(["--git-dir", mirror, ...HARDENED_FETCH, "fetch", "-q", "--update-head-ok", "--no-tags", "--no-write-fetch-head", path.join(p.root, ".git"), ...mainLine.map((r) => `+${r}:${r}`)], p.root);
  if (ref) plain(["--git-dir", mirror, "symbolic-ref", "HEAD", ref[1]!], p.root);
  else if (sha) plain(["--git-dir", mirror, "update-ref", "--no-deref", "HEAD", sha[1]!], p.root);
  if (index) writeIndexCopy(path.join(mirror, "index"), index, indexAgeSeconds);
  else rmSync(path.join(mirror, "index"), { force: true });
  writeFileSync(stampFile, print);
  return mirror;
}

/**
 * A linked worktree of the main repository (made by git worktree add, as before clones): its admin
 * folder is found from the main repository's own records (`.git/worktrees/<name>/gitdir`), never
 * from the place's `.git` file, which agents can rewrite.
 */
function linkedAdmin(p: AgentPlace): string | undefined {
  const want = tryReal(path.join(p.place, ".git"));
  if (want === undefined) return undefined;
  return adminOf(path.join(p.root, ".git"), p.place, (gitdir) => tryReal(gitdir) === want);
}

/** The env that pins git aimed at an agent's place to folders Orchid owns. */
export function placeEnv(p: AgentPlace): NodeJS.ProcessEnv {
  if (isRealDir(path.join(p.place, ".git"))) return { GIT_DIR: syncMirror(p), GIT_WORK_TREE: p.place, ...NO_LAZY_FETCH };
  const admin = linkedAdmin(p);
  if (!admin) throw new Error(`Orchid runs no git in ${p.place}: it is neither a clone Orchid made nor a worktree the main repository records.`);
  return { GIT_DIR: admin, GIT_COMMON_DIR: path.join(p.root, ".git"), GIT_WORK_TREE: p.place };
}

/** `p` from `dir`, not normalised: `link/..` is resolved by real() as the OS walks it. */
const join = (dir: string, p: string) => (path.isAbsolute(p) ? p : dir + path.sep + p);

/**
 * Where git would find its repository (and so its config): the explicit git folder (--git-dir,
 * GIT_DIR, GIT_COMMON_DIR) when there is one, else the folder it runs in (-C applied to cwd).
 * A work tree alone does not matter: git reads no config from it.
 */
function repoDirs(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined): string[] {
  let dir = cwd;
  const explicit: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-C" && args[i + 1] !== undefined) dir = join(dir, args[++i]!);
    else if (a === "-c") i++;
    else if (a.startsWith("--git-dir=")) explicit.push(join(dir, a.slice("--git-dir=".length)));
    else if (a === "--git-dir" && args[i + 1] !== undefined) explicit.push(join(dir, args[++i]!));
    else if (a === "--work-tree") i++;
    else if (!a.startsWith("-")) break;
  }
  for (const k of ["GIT_DIR", "GIT_COMMON_DIR"]) if (env?.[k]) explicit.push(join(dir, env[k]!));
  return explicit.length ? explicit : [dir];
}

/** The git subcommand in `args` (after the global options), or `--version`. */
function subcommand(args: string[]): string | undefined {
  const at = subcommandAt(args);
  return at < 0 ? undefined : args[at];
}

/** `args` without the global --git-dir/--work-tree options (the pin replaces them). */
function withoutLocation(args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--git-dir" || a === "--work-tree") i++;
    else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) continue;
    else if (a === "-C" || a === "-c") kept.push(a, args[++i]!);
    else if (a.startsWith("-")) kept.push(a);
    else return [...kept, ...args.slice(i)];
  }
  return kept;
}

/** Options of Orchid's git beyond node's own. */
export interface GitOptions {
  /** Keep files' bytes exactly: none of the carried system settings (line endings), as snapshots need. */
  exact?: boolean;
  /**
   * The folder git runs in, always named (PR #283 round 5): never the process's own folder, which
   * is an agent's place wherever a hook or the orchestrator runs Orchid. Git working on a
   * repository by `--git-dir` or `-C` names a folder outside the agents' areas (the project root).
   */
  cwd: string;
}

/**
 * The named folder git runs in; git with none is refused rather than run where the process happens
 * to be. On Windows only a full path counts (PR #283 round 7): a drive and its root (`C:\`) or a
 * UNC share (`\\server\share`). `\foo` is on the process's current drive and `C:foo` in that
 * drive's current folder, though path.win32.isAbsolute takes the first.
 */
export function placedCwd(cwd: string | URL | undefined, platform: NodeJS.Platform = process.platform): string {
  const dir = cwd?.toString();
  const full = platform === "win32" ? (d: string) => path.win32.isAbsolute(d) && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/])/.test(d) : (d: string) => path.posix.isAbsolute(d);
  if (!dir || !full(dir)) throw new Error(`Orchid's git names the folder it runs in by its full path (cwd${dir ? ` ${dir}` : ""}): the process's own folder may be an agent's place (#317).`);
  return dir;
}

/**
 * The args and env git aimed at `args`/`cwd` runs with. Git that talks to a remote also gets the
 * GitHub login from the forge helper (src/forge/cli.ts): Orchid's narrow token, when set.
 */
export function gitInvocation(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined, options: Omit<GitOptions, "cwd"> = {}): { args: string[]; env: NodeJS.ProcessEnv } {
  return invocation(args, cwd, env, options, false);
}

/**
 * Subcommands that run git on the other side of a transport, in the repository a word or a remote
 * names; `remote` for `remote update` (a fetch of every remote), `submodule` (its clone and update
 * fetch from URLs the repository's files name; Orchid never runs it, see invocation).
 */
const REACHES = new Set(["fetch", "pull", "push", "clone", "ls-remote", "fetch-pack", "send-pack", "archive", "remote", "submodule"]);

/**
 * Transport subcommands Orchid never runs (#341): each runs git on the other side, in a repository
 * a word or a remote names, and none has a call site, so they are refused rather than hardened.
 * `send-pack` and `fetch-pack` take no hardened other side through `--receive-pack`/`--upload-pack`
 * as push and fetch do; `archive --remote` runs upload-archive there; `remote update`, `prune`,
 * `show` and `set-head --auto` fetch or list every remote, and `remote add -f` fetches.
 */
function refuseUnusedTransport(args: string[], at: number): void {
  const sub = args[at]!;
  const rest = args.slice(at + 1);
  const refuse = (what: string) => new Error(`Orchid runs no git ${what}: it would run git in the repository on the other side with that repository's own hooks and config, and Orchid has no use for it (#341).`);
  if (sub === "send-pack" || sub === "fetch-pack") throw refuse(sub);
  if (sub === "archive" && parseGitArgs(rest, sub).options.some((o) => o.name === "--remote" || o.name === "--exec")) throw refuse("archive --remote");
  if (sub === "remote") {
    const verb = rest.find((w) => !w.startsWith("-"));
    if (verb === "update" || verb === "prune" || verb === "show" || (verb === "set-head" && rest.some((w) => w === "-a" || w === "--auto"))) throw refuse(`remote ${verb}`);
    if (verb === "add" && rest.some((w) => w === "-f" || w === "--fetch")) throw refuse("remote add --fetch");
  }
}

/** The other side's program named by the caller: only the hardened one Orchid adds may run (#341). */
function refuseOwnPack(args: string[], at: number): void {
  // git takes an unambiguous prefix of a long option (`--upload=x`): a prefix counts too.
  const named = parseGitArgs(args.slice(at + 1), args[at]!).options.find((o) => o.name.startsWith("--") && o.name.length > 3 && ["--upload-pack", "--receive-pack", "--exec"].some((p) => p.startsWith(o.name)));
  if (named) throw new Error(`Orchid runs no git ${args[at]} with ${named.name}: the other side runs only as Orchid hardens it (#341).`);
}

/**
 * The paths git may open for a local repository `p`: `<p>`, `<p>/.git`, `<p>.git` and
 * `<p>.git/.git`, as receive-pack and upload-pack look for one (#341).
 */
const repoForms = (p: string): string[] => [p, path.join(p, ".git"), `${p}.git`, path.join(`${p}.git`, ".git")];

/** Whether any form of the local repository `p` is in an agents' area; one Orchid cannot judge counts (fails closed). */
function reachesArea(p: string): boolean {
  return repoForms(p).some((f) => {
    try {
      return agentAreaOf(f) !== undefined;
    } catch {
      return true;
    }
  });
}

/** The path a local URL names, from `dir`; undefined when it does not decode. */
/**
 * The path a local URL names, from `dir`, as git opens it. `null` when it is no path at all: a
 * remote helper (`x::y`, run by its name, which the protocol allow-list refuses) or another
 * `scheme://` URL, which git never opens as a folder. Undefined when Orchid cannot read it (a
 * `file:` URL that does not decode, or names another host): the caller refuses it (fails closed).
 * On Windows `file:///C:/x` is `C:/x`, not the rooted `/C:/x` (#317, class 4: read the same on every OS).
 */
export function localPath(u: string, dir: string, platform: NodeJS.Platform = process.platform): string | null | undefined {
  const p = platform === "win32" ? path.win32 : path.posix;
  // git's own test (transport.c): a scheme of URL characters, then `::` (a helper) or `://`.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*)(::|:\/\/)/.exec(u);
  // A one-letter "scheme" on Windows is a drive (`C://x` is a path there).
  const drive = platform === "win32" && scheme?.[1]!.length === 1 && scheme[2] === "://";
  if (scheme && !drive && !(scheme[2] === "://" && scheme[1]!.toLowerCase() === "file")) return null;
  let named = u;
  if (scheme && !drive) {
    const m = /^file:\/\/([^/]*)(.*)$/is.exec(u)!;
    if (m[1] !== "" && m[1]!.toLowerCase() !== "localhost") return undefined;
    try {
      named = decodeURIComponent(m[2]!);
    } catch {
      return undefined;
    }
    if (platform === "win32" && /^\/[A-Za-z]:([\\/]|$)/.test(named)) named = named.slice(1);
  }
  return p.isAbsolute(named) ? named : dir + p.sep + named;
}

/**
 * The word of `args` naming a repository in an agents' area (a path, a `file://` URL, or
 * `--remote=` of archive) that a transport subcommand would run git in, or undefined (#317, class
 * 2). Only agentRepoGit may reach one: git started any other way would run the other side with the
 * repository's own config. Remotes named by name are asked of git (reachedUrls) once the
 * invocation is placed.
 */
function agentRemote(args: string[], cwd: string): string | undefined {
  const at = subcommandAt(args);
  if (at < 0 || !REACHES.has(args[at]!)) return undefined;
  let dir = cwd;
  for (let i = 0; i < at; i++) if (args[i] === "-C" && args[i + 1] !== undefined) dir = join(dir, args[++i]!);
  for (const word of args.slice(at + 1)) {
    const p = word.startsWith("--remote=") ? word.slice("--remote=".length) : word.startsWith("--repo=") ? word.slice("--repo=".length) : word;
    if (p.startsWith("-")) continue;
    const full = localPath(p, dir);
    if (full === undefined) return word;
    if (full === null) continue;
    // A relative word is a path when git would open it: it or its `.git` form is there (a branch or
    // refspec is not). An absolute one or a `file:` URL is judged whether it exists or not (#341).
    if (!path.isAbsolute(p) && !/^file:/i.test(p) && !existsSync(full) && !existsSync(`${full}.git`)) continue;
    if (reachesArea(full)) return word;
  }
  return undefined;
}

/**
 * Refuse a transport subcommand of agentRepoGit whose words name an agent's place's own repository
 * (its `.git`, as syncMirror fetches from) unless cloneProblem finds nothing there: git's other side
 * would read that git folder's alternates, commondir and links as they are (#537 review). The
 * places it judged are returned: agentRepoGit confines the other side to them, since the agent can
 * change its folder after this look. Git aimed
 * at a place itself is pinned to its mirror (placeEnv, which judges the clone first); this covers
 * the other way in. A word in an area that is no place Orchid made, or one Orchid can't place, is
 * refused too (fails closed).
 */
function refuseUnjudgedPlace(args: string[], cwd: string): string[] {
  const at = subcommandAt(args);
  const judged: string[] = [];
  if (at < 0 || !REACHES.has(args[at]!)) return judged;
  let dir = cwd;
  for (let i = 0; i < at; i++) if (args[i] === "-C" && args[i + 1] !== undefined) dir = join(dir, args[++i]!);
  for (const word of args.slice(at + 1)) {
    const p = word.startsWith("--remote=") ? word.slice("--remote=".length) : word.startsWith("--repo=") ? word.slice("--repo=".length) : word;
    if (p.startsWith("-")) continue;
    const full = localPath(p, dir);
    if (full === null) continue;
    if (full !== undefined && !path.isAbsolute(p) && !/^file:/i.test(p) && !existsSync(full) && !existsSync(`${full}.git`)) continue;
    if (full !== undefined && !reachesArea(full)) continue;
    let place: AgentPlace | undefined;
    try {
      place = full === undefined ? undefined : agentPlaceOf(full);
    } catch {
      place = undefined;
    }
    // Only the place's own repository: a repository nested inside a place is one no check judges.
    const own = place !== undefined && full !== undefined && [place.place, path.join(place.place, ".git")].includes(tryReal(full) ?? "");
    const problem = !place ? `${word} is in the agents' area but not a place Orchid made` : !own ? `${word} is not the place's own repository` : cloneProblem(place.place);
    if (problem) throw new Error(`Orchid runs no git ${args[at]} with ${word}: ${problem}.`);
    judged.push(place!.place);
  }
  return [...new Set(judged)];
}

/**
 * Every URL a transport subcommand may reach, asked of git itself with the invocation's own options
 * and config, so `-c remote.<n>.url`, insteadOf and pushurl count (PR #283 round 3; pushInsteadOf,
 * which none of these apply, is judged by hardenedTransport):
 * the remotes its words name (`--repo=` too), and every remote when it names none (git's choice
 * then depends on the branch's config: all of them are judged) or with `--all` or `remote update`.
 * A word that is no remote's name is a URL or a path, rewritten as git would. Only reads config:
 * `remote`, `remote get-url` and `ls-remote --get-url` start no transport.
 */
function reachedUrls(global: string[], sub: string, rest: string[], cwd: string, env: NodeJS.ProcessEnv): string[] {
  // Every URL, raw or as git printed it, is judged by judgeUrl (remote-url.ts): one with a control
  // character is refused, so git's LF can end a printed URL (#317, classes 1 and 5). Config values
  // come with --null, which keeps an LF in a value for the judge to see.
  // A read that fails is never "no remotes" or "no URL" (#375): fewer URLs could let a transport run plain.
  const run = (args: string[], answers: number[] = [], quiet?: RegExp): string => helperRead(global, args, cwd, env, answers, "the URLs this git would reach", quiet);
  // config's 1: no such key.
  const values = (args: string[]): string[] => run(["config", "--null", ...args], [1]).split("\0").filter(Boolean);
  const one = (args: string[]): string[] => {
    const out = run(args);
    return out ? [oneUrl(out)] : [];
  };
  // The rewrite rules git splices into a URL: with none holding a control character, and each raw URL judged, no printed URL can hold one either.
  for (const entry of values(["--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"])) {
    const nl = entry.indexOf(GIT_OUTPUT);
    judgeRewrite(nl < 0 ? entry : entry.slice(0, nl));
    if (nl >= 0) judgeRewrite(entry.slice(nl + 1));
  }
  const remotes = new Set(run(["remote"]).split(GIT_OUTPUT).filter(Boolean).map(judgeRemoteName));
  // The repository word as git reads the subcommand's options (git-args.ts): `--repo=`, else the first plain word.
  const read = parseGitArgs(rest, sub);
  const option = (name: string) => read.options.find((o) => o.name === name)?.value;
  let targets: string[] = [];
  let every = sub === "remote" || rest.includes("--all");
  if (sub === "archive") targets = option("--remote") === undefined ? [] : [option("--remote")!];
  else if (sub === "fetch" && rest.includes("--multiple")) targets = read.plain;
  else if (!every) {
    const first = option("--repo") ?? read.plain[0];
    if (first === undefined) every = true;
    else targets = [first];
  }
  const urls: string[] = [];
  // Only the URLs this operation uses (#341): a fetch's are `url`, a push's `pushurl`, else `url`.
  // A remote that fetches from a local mirror and pushes to a forge is judged by each in turn.
  const push = sub === "push";
  for (const name of every ? [...remotes] : targets.filter((t) => remotes.has(t))) {
    // `remote get-url` knows no remote set only by `-c`: its raw values count too, as written and rewritten.
    const fetchRaw = values(["--get-all", `remote.${name}.url`]);
    const pushRaw = values(["--get-all", `remote.${name}.pushurl`]);
    for (const r of [...fetchRaw, ...pushRaw]) judgeUrl(r);
    const raw = push && pushRaw.length ? pushRaw : fetchRaw;
    // get-url's 2: a remote set only by `-c`, which it doesn't know; its raw values below count.
    urls.push(...urlLines(run(["remote", "get-url", ...(push ? ["--push"] : []), "--all", "--", name], [2], /^error: No such remote/)), ...(push ? [] : one(["ls-remote", "--get-url", "--", name])), ...raw);
    for (const r of raw) urls.push(...one(["ls-remote", "--get-url", "--", r]));
  }
  for (const w of every ? [] : targets.filter((t) => !remotes.has(t))) {
    judgeUrl(w);
    urls.push(...one(["ls-remote", "--get-url", "--", w]));
  }
  return urls;
}

/**
 * The invocation with every local transport hardened (#317, class 2), however its remote was named:
 * a URL in an agents' area is refused (only agentRepoGit goes there), and when every URL the
 * subcommand may reach is on this machine its other side runs as agentRepoGit's does: no hooks, no
 * system or global config, the overrides, no auto gc, no lazy fetch. (A transport to another
 * machine runs nothing here: its other side is that machine's.)
 */
function hardenedTransport(inv: { args: string[]; env: NodeJS.ProcessEnv }, cwd: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const at = subcommandAt(inv.args);
  const sub = inv.args[at]!;
  if (sub === "submodule") throw new Error("Orchid runs no git submodule: its clone and update run git in repositories the submodule's files name (#317).");
  if (!PLAIN_TRANSPORT[sub]) return inv;
  refuseOwnPack(inv.args, at);
  const global = inv.args.slice(0, at);
  let dir = cwd;
  for (let i = 0; i < global.length; i++) if (global[i] === "-C" && global[i + 1] !== undefined) dir = join(dir, global[++i]!);
  const urls = reachedUrls(global, sub, inv.args.slice(at + 1), cwd, inv.env);
  if (sub === "push") {
    // `ls-remote --get-url` and `remote get-url` apply insteadOf but not pushInsteadOf, so a push's
    // rewritten URL is not among those asked (PR #283 round 4). Rather than model git's rewrite, a
    // push with any pushInsteadOf that does not provably lead to another machine is refused
    // (reachedUrls has judged every rewrite rule's characters already).
    const r = gitProcess([...global, "config", "--null", "--get-regexp", "^url\\..*\\.pushinsteadof$"], { cwd, env: inv.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: helperBudget() });
    // 1 with nothing said: no such rule. Any other end is a read that failed, never "no rule" (#322 review).
    if (r.status !== 0 && !(r.status === 1 && !r.stdout && !r.stderr?.trim())) throw new Error(`Orchid could not read the push URL rewrites (url.<base>.pushInsteadOf) git would use, so it does not push (#317): ${(failureOf(r, helperBudget()).cause || r.stderr || r.error?.message || `git ended with ${r.status ?? r.signal}`).trim()}`);
    for (const entry of (r.status === 0 ? r.stdout : "").split("\0").filter(Boolean)) {
      const key = entry.split(GIT_OUTPUT, 1)[0]!;
      const base = key.slice("url.".length, -".pushinsteadof".length);
      if (judgeUrl(base) === "local") throw new Error(`Orchid pushes with no url.<base>.pushInsteadOf that leads to this machine (${base}): git would push there, and Orchid could not judge it (#317).`);
    }
  }
  const local = urls.filter((u) => judgeUrl(u) === "local");
  for (const u of local) {
    // A loopback host (ssh://localhost/..., git://127.0.0.1/...) is this machine, but its other side
    // is started by sshd, a git daemon or a web server, never with the hardened command (#341).
    if (overNetwork(u)) throw new Error(`Orchid reaches no repository on this machine through a network transport (${u}): its other side would run with that repository's own hooks and config. Name it by its path (#341).`);
    const p = localPath(u, dir);
    // Not a folder git opens (a remote helper, an unknown scheme): hardened below, and the protocol
    // allow-list refuses it in git.
    if (p === null) continue;
    // Every form git may open is judged, there or not (#341).
    if (p === undefined || reachesArea(p)) throw new Error(`Orchid runs git into the agent's repository ${u} only through agentRepoGit (#317).`);
  }
  const pack = PLAIN_TRANSPORT[sub];
  // Only a transport whose every URL is provably on another machine runs plain: one with no URL git
  // could name, or one Orchid cannot place (`x::y`, an unknown scheme), is hardened like a path.
  if (!pack || (urls.length && !local.length)) return inv;
  // The hardened other side is a program on this machine, which an ssh or https remote cannot run.
  if (local.length < urls.length) throw new Error(`Orchid runs no git ${sub} whose URLs lead both to this machine and another (${[...new Set(urls)].join(", ")}): one invocation cannot be hardened for both (#317).`);
  return { args: [...inv.args.slice(0, at + 1), pack(), ...inv.args.slice(at + 1)], env: inv.env };
}

/**
 * The work trees git run with `args` and `env` from `cwd` uses: its `--work-tree` options and
 * GIT_WORK_TREE; with none named, the folder it runs in (-C applied), from which git finds its
 * repository and work tree, or which it takes as its work tree when a git folder is named.
 */
function workTreesOf(args: string[], env: NodeJS.ProcessEnv | undefined, cwd: string): string[] {
  const at = subcommandAt(args);
  const head = at < 0 ? args : args.slice(0, at);
  let dir = cwd;
  const trees: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i]!;
    if (a === "-C" && head[i + 1] !== undefined) dir = join(dir, head[++i]!);
    else if (a === "--work-tree" && head[i + 1] !== undefined) trees.push(join(dir, head[++i]!));
    else if (a.startsWith("--work-tree=")) trees.push(join(dir, a.slice("--work-tree=".length)));
    else if (a === "--git-dir") i++;
    else if (a === "-c" || a === "--config-env" || a === "--namespace" || a === "--attr-source" || a === "--shallow-file") i++;
  }
  if (env?.GIT_WORK_TREE) trees.push(join(dir, env.GIT_WORK_TREE));
  // A git folder named with no work tree still makes git take the folder it runs in as one (core.bare
  // unset): that folder counts as its work tree too (#537 re-review).
  return trees.length ? trees : [dir];
}

/** The owner's global git config files that are there (globalFiles, and the ignore and attributes files beside the XDG one): a jailed git reads them as git outside would. */
function globalConfigFiles(env: NodeJS.ProcessEnv | undefined): string[] {
  const e = env ?? {};
  const xdg = path.dirname(globalFiles({ ...e, GIT_CONFIG_GLOBAL: undefined })[0]!);
  const files = [...globalFiles(e), path.join(xdg, "ignore"), path.join(xdg, "attributes")];
  return files.filter((f) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * The jail of a git whose work tree is an agent's place (#537 review): the process layer asks this
 * for every git it starts (setJailer below), so every read of a place's files, a snapshot's
 * `add -A`, a status, a diff, the checks of a nested repository, runs inside the place jail. The place
 * is bound read-only, so nothing git does writes into it; the git folders it names (a mirror,
 * backup.git and its index, a linked worktree's admin folder and the main .git) are bound writable,
 * the main repository's .git read-only (a mirror borrows its objects), and the owner's global config
 * files read-only; nothing else of the owner's. A link the agent swaps in leads only to what is
 * bound. Without a jail on this machine (native Windows, Linux without bubblewrap) git runs as
 * before: the agent then runs unsandboxed, as the owner, and reads those files itself.
 */
/** Subcommands that write nothing in a repository: the main .git is bound read-only to them (placeJailFor). */
const READS_ONLY = new Set(["status", "diff", "diff-files", "diff-index", "diff-tree", "ls-files", "ls-tree", "rev-parse", "rev-list", "log", "show", "cat-file", "for-each-ref", "describe", "merge-base", "blame", "annotate", "whatchanged", "check-ignore", "check-attr"]);

function placeJailFor(args: string[], env: NodeJS.ProcessEnv | undefined, cwd: string): string[] | undefined {
  const trees = workTreesOf(args, env, cwd).filter((t) => {
    try {
      return agentAreaOf(t) !== undefined;
    } catch {
      return true;
    }
  });
  if (!trees.length) return undefined;
  const jail = placeJail();
  if (!jail) return undefined;
  const places = trees.map((t) => {
    let p: AgentPlace | undefined;
    try {
      p = agentPlaceOf(t);
    } catch {
      p = undefined;
    }
    if (!p) throw new GitRefusal(`Orchid runs no git with the work tree ${t}: it is in the agents' area but not a place Orchid made.`);
    return p;
  });
  const at = subcommandAt(args);
  const head = at < 0 ? args : args.slice(0, at);
  let dir = cwd;
  const named: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i]!;
    if (a === "-C" && head[i + 1] !== undefined) dir = join(dir, head[++i]!);
    else if (a === "--git-dir" && head[i + 1] !== undefined) named.push(join(dir, head[++i]!));
    else if (a.startsWith("--git-dir=")) named.push(join(dir, a.slice("--git-dir=".length)));
    else if (a === "-c") i++;
  }
  for (const k of ["GIT_DIR", "GIT_COMMON_DIR"]) if (env?.[k]) named.push(join(dir, env[k]!));
  if (env?.GIT_INDEX_FILE) named.push(path.dirname(join(dir, env.GIT_INDEX_FILE)));
  // Bound read-only: the places; the main repository's .git (a linked worktree's git folder and
  // objects are there; only the place's own admin folder in it is writable, as it is to the agent); a
  // clone's own mirror when the git names it (writable: git locks its index), which holds only what
  // came from that clone or from the main .git (syncMirror); and the owner's global git config.
  // Agents read all of these themselves. Otherwise writable: only a folder made for this one git
  // (jailScratch). Nothing else Orchid keeps (backup.git, another place's mirror) is ever bound,
  // writable or not (#537 re-review): a link the agent swaps in resolves inside the jail, so
  // whatever is bound, git can be made to read.
  const mainGits = [...new Set(places.map((p) => path.join(p.root, ".git")))];
  const mirrors = places.flatMap((p) => (isRealDir(path.join(p.place, ".git")) ? [mirrorDir(p)] : []));
  const admins = places.flatMap((p) => {
    const admin = isRealDir(path.join(p.place, ".git")) ? undefined : linkedAdmin(p);
    return admin ? [admin] : [];
  });
  const ro = new Set<string>([...places.map((p) => p.place), ...mainGits.filter((g) => existsSync(g))]);
  const rw = new Set<string>();
  for (const d of named) {
    const scratch = jailScratchOf(d);
    if (scratch) rw.add(scratch);
    // The place's own admin folder of a linked worktree (.git/worktrees/<name>, found from the main
    // repository's records) is writable, as it is to the agent: git locks its index there. The rest
    // of the main .git (GIT_COMMON_DIR) is read-only to a git that only reads (READS_ONLY), and
    // writable to one that stores objects or moves refs (a stream's regenerated merge), as it is to
    // the agent that works in that linked worktree.
    else if (admins.includes(d)) rw.add(d);
    else if (mainGits.some((g) => d === g || d.startsWith(g + path.sep))) {
      if (!READS_ONLY.has(args[at] ?? "")) rw.add(d);
    }
    else if (mirrors.includes(d)) rw.add(d);
    else throw new GitRefusal(`Orchid runs no git on the place ${places[0]!.place} with ${d}: the place jail binds only the place, its repository's .git, its own mirror and a folder made for that one git, never another folder Orchid keeps.`);
  }
  return jailWords(jail, { ro: [...ro, ...globalConfigFiles(env)], rw: [...rw] }, gitProgram(), jailEnv(env), dir);
}

setJailer(placeJailFor);

function invocation(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined, options: Omit<GitOptions, "cwd">, agentRepo: boolean): { args: string[]; env: NodeJS.ProcessEnv } {
  placedCwd(cwd);
  const sub = subcommandAt(args);
  if (sub >= 0) refuseUnusedTransport(args, sub);
  if (!agentRepo) {
    const reached = agentRemote(args, cwd);
    if (reached) throw new Error(`Orchid runs git into the agent's repository ${reached} only through agentRepoGit (#317).`);
  }
  const placed = placedInvocation(args, cwd, env, options);
  let inv = { args: hardened(placed.args, placed.env, cwd), env: placed.env };
  const at = subcommandAt(inv.args);
  if (at < 0) return inv;
  inv = noNestedRepos(inv, at, cwd);
  if (!agentRepo) inv = hardenedTransport(inv, cwd);
  const global = inv.args.slice(0, at);
  const creds = gitCredentialEnv(inv.args.slice(at), inv.env, (remote, push) => remoteUrl(global, remote, push, cwd, inv.env));
  return { args: inv.args, env: { ...inv.env, ...creds } };
}

/**
 * Whether git run as `inv` from `cwd` works in an agents' area: whether the work tree git uses is
 * there (PR #283 round 5). Only a work tree matters, the folder whose files git compares: its
 * `--work-tree` or GIT_WORK_TREE (a place's pin, or a snapshot's) when named; else, with a git
 * folder named (`--git-dir`, GIT_DIR, `--bare`), the work tree that repository has (git asked, as
 * it reads the repository's own core.bare and core.worktree), none for a bare one; else, found from
 * the folder git runs in (`-C` applied), the folder holding the repository, which is that folder or
 * above it. The folder the process runs in is never judged: every call names its own (GitOptions),
 * and a hook or the orchestrator runs inside a place while its git works on backup.git.
 * Fails closed: a path Orchid cannot judge counts as one.
 *
 * core.worktree is not read when git runs outside the areas, for a repository found there or
 * named: such a repository (the project's own, backup.git, a mirror) is one agents cannot write.
 * Under the OS sandbox its config is write-denied, so no agent can point its work tree into a
 * place; in restricted mode (no OS sandbox) only Orchid's own checks keep agents from writing it,
 * as they refuse every write outside the agent's own place. A repository found from inside an area
 * is judged as working there whatever its core.worktree says.
 */
function worksInArea(inv: { args: string[]; env: NodeJS.ProcessEnv }, at: number, cwd: string): boolean {
  let dir = cwd;
  const trees: string[] = [];
  let gitDir = Boolean(inv.env.GIT_DIR);
  for (let i = 0; i < at; i++) {
    const a = inv.args[i]!;
    const next = inv.args[i + 1];
    if (a === "-C" && next !== undefined) dir = join(dir, inv.args[++i]!);
    else if (a === "--work-tree" && next !== undefined) trees.push(join(dir, inv.args[++i]!));
    else if (a.startsWith("--work-tree=")) trees.push(join(dir, a.slice("--work-tree=".length)));
    else if (a === "--git-dir") (gitDir = true), i++;
    else if (a.startsWith("--git-dir=") || a === "--bare") gitDir = true;
    else if (a === "-c" || a === "--config-env" || a === "--namespace" || a === "--attr-source" || a === "--shallow-file") i++;
  }
  // GIT_WORK_TREE is read after every -C.
  if (inv.env.GIT_WORK_TREE) trees.push(join(dir, inv.env.GIT_WORK_TREE));
  const inArea = (p: string) => {
    try {
      return agentAreaOf(p) !== undefined;
    } catch {
      return true;
    }
  };
  if (trees.length) return trees.some(inArea);
  // Found by discovery, or the folder git runs in for a named non-bare repository: `dir` or above.
  // Not in an area, so neither is anything above it.
  if (!inArea(dir)) return false;
  if (!gitDir) return true;
  // A named repository run from a place: git says whether it has a work tree, and where.
  const r = gitProcess([...inv.args.slice(0, at), "rev-parse", "--is-bare-repository", "--show-toplevel"], { cwd, env: inv.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: helperBudget() });
  // Git prints the top folder raw and ends it with its own LF: everything between the first line and
  // that LF is the path, a CR or LF in it included (#317, class 5: "x\r" never reads as a link "x").
  const out = r.stdout ?? "";
  const nl = out.indexOf(GIT_OUTPUT);
  const bare = nl < 0 ? out : out.slice(0, nl);
  const rest = nl < 0 ? "" : out.slice(nl + 1);
  const top = rest.endsWith(GIT_OUTPUT) ? rest.slice(0, -1) : rest;
  if (r.status === 0 && top) return inArea(top);
  return bare !== "true";
}

/**
 * The long options the checks for git in a place name (INTO_SUBMODULES, describe's, add's). Git
 * takes any unambiguous prefix of a long option (`--ignore-sub=none`, `describe --dirt`), so a
 * word that is a shorter prefix of one of these is refused there, never read as something else
 * (PR #283 round 5).
 */
const CHECKED_LONG = ["recurse-submodules", "submodule", "ignore-submodules", "dirty", "broken", "patch", "interactive", "edit", "pathspec-from-file", "all", "update", "no-ignore-removal"];

/** The checked long option `arg` abbreviates (`--dirt` for `dirty`), or undefined. */
function abbreviatesChecked(arg: string): string | undefined {
  const name = /^--([^=]+)/.exec(arg)?.[1];
  return name === undefined ? undefined : CHECKED_LONG.find((full) => full !== name && full.startsWith(name));
}

/** Options of `add` that read pathspecs from elsewhere or start an editor or a prompt: Orchid's pathspecs could not be added. */
const ADD_UNCHECKED = /^(--(pathspec-from-file|patch|interactive|edit)(=|$)|-[A-Za-z]*[pie])/;

/**
 * The one place that keeps git with an agent's place as its work tree out of nested repositories
 * (PR #283 round 4; Part of #317, class 2): execGit, spawnGit, agentRepoGit and the snapshots'
 * git all come through here. Only a subcommand of IN_PLACE (src/git/safe.ts) runs, with no option
 * that asks for a submodule's insides; `add` leaves out every gitlink the index records; and no
 * lazy fetch (GIT_NO_LAZY_FETCH), whose promisor remote the nested repository's config would name.
 */
function noNestedRepos(inv: { args: string[]; env: NodeJS.ProcessEnv }, at: number, cwd: string): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!worksInArea(inv, at, cwd)) return inv;
  const sub = inv.args[at]!;
  const rest = inv.args.slice(at + 1);
  const refuse = (why: string) => new Error(`Orchid runs no git ${sub} in an agent's place: ${why}, which would start git in a nested repository with that repository's own config (#317).`);
  const rule = IN_PLACE[sub];
  if (rule === undefined) throw refuse("it is not one of the subcommands checked against nested repositories");
  const dash = rest.indexOf("--");
  const options = dash < 0 ? rest : rest.slice(0, dash);
  const short = options.find((a) => abbreviatesChecked(a));
  if (short) throw refuse(`${short} abbreviates --${abbreviatesChecked(short)}, which git would read`);
  const into = rest.find((a) => INTO_SUBMODULES.test(a) && !(NO_PROGRAMS[sub] ?? []).includes(a));
  if (into) throw refuse(`${into} asks for a submodule's insides`);
  if (typeof rule === "function") {
    const why = rule(rest);
    if (why) throw refuse(why);
  }
  const env = { ...inv.env, ...NO_LAZY_FETCH };
  if (rule !== "skip-gitlinks") return { args: inv.args, env };
  const unchecked = options.find((a) => ADD_UNCHECKED.test(a));
  if (unchecked) throw refuse(`${unchecked} takes pathspecs Orchid cannot add to`);
  // With no pathspec and no -A or -u, add does nothing; exclusions alone would make it add everything.
  const paths = [...options.filter((a) => !a.startsWith("-")), ...(dash < 0 ? [] : rest.slice(dash + 1))];
  if (!paths.length && !options.some((a) => /^(-[A-Za-z]*[Au][A-Za-z]*|--all|--update|--no-ignore-removal)$/.test(a))) return { args: inv.args, env };
  // The index git would use, read as data: `ls-files --stage` compares nothing. All of it, named
  // from the top, whatever folder of the work tree git runs in (`add -A` with no pathspec is all of it).
  // On a git folder of Orchid's own made for this one git (a snapshot's scratch, jailScratch) the
  // index is read with no work tree and from that folder, so it needs no place jail of its own: it
  // reads nothing of the place's.
  const own = inv.env.GIT_DIR && path.isAbsolute(inv.env.GIT_DIR) && jailScratchOf(inv.env.GIT_DIR) && !inv.args.slice(0, at).some((a) => a === "-C" || a.startsWith("--work-tree") || a.startsWith("--git-dir")) ? inv.env.GIT_DIR : undefined;
  const { GIT_WORK_TREE: _tree, ...indexEnv } = env as NodeJS.ProcessEnv;
  const r = gitProcess([...inv.args.slice(0, at), "ls-files", "-z", "--stage", "--full-name", "--", ":(top)"], { cwd: own ?? cwd, env: own ? indexEnv : env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw refuse(`its index could not be read (${failureOf(r).cause || (r.stderr ?? "").trim() || r.error?.message})`);
  const gitlinks = r.stdout
    .split("\0")
    .filter((e) => e.startsWith("160000 "))
    .map((e) => e.slice(e.indexOf("\t") + 1));
  if (!gitlinks.length) return { args: inv.args, env };
  const excludes = gitlinks.map((g) => `:(top,exclude,literal)${g}`);
  return { args: [...inv.args, ...(dash < 0 ? ["--"] : []), ...excludes], env };
}

/** Where `subcommand` is in `args` (`--version` and `--help` included), or -1: git's own options read as the shell check reads them (git-args.ts). */
function subcommandAt(args: string[]): number {
  const { end } = parseGitArgs(args);
  return end < args.length ? end : -1;
}

/**
 * The URL git would use for `remote` (a remote's name or a URL), asked of git itself so url.insteadOf
 * and, for a push, the push URL and pushInsteadOf apply. No network: `remote get-url` and
 * `ls-remote --get-url` only read config. Undefined when git cannot say; throws for a URL judgeUrl refuses.
 */
function remoteUrl(global: string[], remote: string, push: boolean, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  // One URL, one line, judged (remote-url.ts): never trimmed, so a CR or LF in it is refused, not dropped.
  // `remote get-url`'s 2: no remote of that name (a URL was named), so ls-remote asks next.
  const ask = (args: string[], answers: number[] = []) => {
    const out = helperRead(global, args, cwd, env, answers, `the URL of ${remote}`, /^error: No such remote/);
    return out ? oneUrl(out) || undefined : undefined;
  };
  return (push ? ask(["remote", "get-url", "--push", "--", remote], [2]) : undefined) ?? ask(["ls-remote", "--get-url", "--", remote]);
}

function placedInvocation(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined, { exact = false }: Omit<GitOptions, "cwd"> = {}): { args: string[]; env: NodeJS.ProcessEnv } {
  const at = cwd;
  // Commands that use no repository of where they run (they name their own folder, or none).
  const sub = subcommand(args);
  if (sub === undefined || ["init", "clone", "version", "ls-remote", "--version", "help"].includes(sub)) {
    if (!["--version", "version", "help"].includes(sub ?? "")) {
      const env2 = baseEnv(env, exact);
      for (const k of LOCATION_VARS) if (!env?.[k]) delete env2[k];
      return { args, env: env2 };
    }
    return { args, env: baseEnv(env, exact) };
  }
  const dirs = repoDirs(args, at, env);
  // Orchid's scratch worktrees (#239): pinned to the repository that made them, or no git at all.
  const scratch = dirs.map(scratchPin);
  const refusedAt = dirs.find((_, i) => scratch[i] === "refused");
  if (refusedAt) throw new Error(`Orchid runs no git in ${refusedAt}: it is in Orchid's scratch folder but not a worktree Orchid made there for this run.`);
  const pin = scratch.find((s): s is NodeJS.ProcessEnv => typeof s === "object");
  if (pin) {
    if (scratch.some((s) => s && s !== pin)) throw new Error("Orchid runs no git across two scratch worktrees at once.");
    const pinned = baseEnv(env, exact);
    for (const k of LOCATION_VARS) delete pinned[k];
    return { args: withoutLocation(args), env: { ...pinned, ...pin } };
  }
  const places = dirs.map(agentPlaceOf);
  const place = places.find(Boolean);
  // Fail closed: a folder in an agents' area that is not one of its places (the area itself, a
  // link, a folder an agent made) runs no git at all.
  const stray = dirs.find((d, i) => {
    if (!agentAreaOf(d)) return false;
    const p = places[i];
    return !p || path.dirname(p.place) !== real(areaDir(p.root, p.area)) || !PLACE_NAME.test(path.basename(p.place)) && path.basename(p.place) !== ".orchestrator";
  });
  if (stray) throw new Error(`Orchid runs no git in ${stray}: it is in the agents' area but not a place Orchid made.`);
  if (!place) return { args, env: baseEnv(env, exact) };
  if (places.some((p) => p && p.place !== place.place)) throw new Error("Orchid runs no git across two agents' places at once.");
  const pinned = baseEnv(env, exact);
  for (const k of LOCATION_VARS) delete pinned[k];
  return { args: withoutLocation(args), env: { ...pinned, ...placeEnv(place) } };
}

/**
 * execFileSync(gitProgram(), ...), safely. git's stderr is captured, never passed to the terminal: a
 * failure carries it in the thrown error (its message and `.stderr`), so a caller that expects
 * git to fail (a lookup outside a repository) prints nothing. Pass `stdio` to choose otherwise.
 */
export function execGit(args: string[], options: ExecFileSyncOptions & GitOptions & { encoding: BufferEncoding }): string;
export function execGit(args: string[], options: ExecFileSyncOptions & GitOptions): string | Buffer;
export function execGit(args: string[], { exact, ...options }: ExecFileSyncOptions & GitOptions): string | Buffer {
  const inv = gitInvocation(args, placedCwd(options.cwd), options.env, { exact });
  try {
    return gitProcessOut(inv.args, { stdio: "pipe", ...options, cwd: options.cwd as string, env: inv.env });
  } catch (err) {
    throw unbornOr(err, inv.args, options.cwd as string, inv.env);
  }
}

/** One git run through runGit: its output and exit status, or why it failed. */
export type GitRun = { ok: true; out: string; status: number } | ({ ok: false; why: string } & Failure);

/** What runGit runs with: node's few options it passes on, the budget, and the exits that are answers. */
export interface RunGitOptions extends GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxBuffer?: number;
  /** This run's budget, in milliseconds; the default budget when not given (src/git/process.ts). */
  timeout?: number;
  /** Exit statuses besides 0 that are answers, not failures (merge-base --is-ancestor's 1). */
  answers?: number[];
  /** stderr lines an answer may come with (besides git's `hint:` advice); any other line makes it a failure. */
  quiet?: RegExp;
  /** Run as agentRepoGit: git on, from or into a repository an agent could have written. */
  agentRepo?: boolean;
  /** The words for what failed, in `why`: `git <subcommand>` when not given. */
  what?: string;
}

/**
 * The checked form of Orchid's git (#364, #375): `ok` with git's output and its exit status, or not,
 * with why, what to do and the kind of failure. A failed run has no `out` to mistake for an empty
 * one. An exit status besides 0 is an answer only when the caller names it (`answers`) and git said
 * nothing on stderr but advice and the lines `quiet` matches: a status that comes with a warning is a
 * failure, never the clean "no". Timed like every git (src/git/process.ts).
 */
export function runGit(args: string[], o: RunGitOptions): GitRun {
  const budget = budgetOf(o.timeout);
  const what = o.what ?? `git ${args[subcommandAt(args)] ?? args[0] ?? ""}`.trim();
  try {
    const options = { cwd: o.cwd, env: o.env, input: o.input, encoding: "utf8" as const, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] as ("ignore" | "pipe")[], maxBuffer: o.maxBuffer, timeout: budget, exact: o.exact };
    const out = o.agentRepo ? agentRepoGit(args, options) : execGit(args, options);
    return { ok: true, out, status: 0 };
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; code?: string; stdout?: string; stderr?: string };
    const stderr = String(e.stderr ?? "").trim();
    // git's advice ("hint: ...") says nothing about the run; every other line does.
    const clean = stderr.split(GIT_OUTPUT).every((l) => l.trim() === "" || l.startsWith("hint:") || (o.quiet !== undefined && o.quiet.test(l.trim())));
    if (typeof e.status === "number" && (o.answers ?? []).includes(e.status) && !e.signal && !e.code && clean && !(err instanceof GitRefusal)) return { ok: true, out: String(e.stdout ?? ""), status: e.status };
    const f = failureOf(err, budget);
    const said = stderr.split(GIT_OUTPUT).map((l) => l.trim()).find((l) => l && !l.startsWith("hint:"));
    return { ok: false, why: `${what} failed${f.cause ? `: ${f.cause}` : said ? `: ${said}` : typeof e.status === "number" ? ` (exit ${e.status})` : ""}`, ...f };
  }
}

/**
 * A read Orchid makes before the git it was asked for (a remote's URL, a config value): timed with
 * the helper budget, and its failure stops that git with the failure's kind (GitRefusal), never
 * read as "none" (#375). `answers` are the exits that mean "none", with nothing on stderr but what
 * `quiet` matches.
 */
function helperRead(global: string[], args: string[], cwd: string, env: NodeJS.ProcessEnv, answers: number[], what: string, quiet?: RegExp): string {
  const budget = helperBudget();
  const r = gitProcess([...global, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: budget });
  if (r.status === 0) return r.stdout;
  const stderr = String(r.stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).filter(Boolean);
  if (typeof r.status === "number" && answers.includes(r.status) && !r.error && !r.signal && stderr.every((l) => quiet?.test(l))) return "";
  // Run outside any repository (a fetch of a URL from a plain folder): no repository config, so nothing to read there.
  if (r.status === 128 && !r.error && !r.signal && /^fatal: not a git repository/.test(stderr[0] ?? "") && stderr.slice(1).every((l) => /^Stopping at filesystem boundary/.test(l))) return "";
  const f = failureOf(r, budget);
  throw new GitRefusal(`Orchid could not read ${what}, so it runs no git that needs it: ${f.cause || stderr[0] || `git ended with ${r.status}`}`, f.kind === "refused" ? "error" : f.kind, f.fix);
}

/** spawnSync(gitProgram(), ...), safely. Refusals come back as a failed run. */
export function spawnGit(args: string[], options: SpawnSyncOptions & { cwd: string }): SpawnSyncReturns<string> {
  let inv: { args: string[]; env: NodeJS.ProcessEnv };
  try {
    inv = gitInvocation(args, placedCwd(options.cwd), options.env);
  } catch (err) {
    return { pid: 0, output: [], stdout: "", stderr: (err as Error).message, status: 1, signal: null, error: err as Error };
  }
  try {
    return gitProcess(inv.args, { ...options, env: inv.env });
  } catch (err) {
    // Refused before it started (src/git/process.ts: under the ledger's write lock).
    return { pid: 0, output: [], stdout: "", stderr: (err as Error).message, status: 1, signal: null, error: err as Error };
  }
}

/**
 * A copy of `source`'s history Orchid owns, for reading a repository an agent could have written
 * that is not one of its places (the measured arm's repository, PR #283 review): a bare repository
 * in the scratch folder (scratchRepo), Orchid's config, filled by the same hardened local fetch as
 * the mirrors. Each of `refs` (`[what source names, the ref it becomes]`) is fetched with its
 * history. Git aimed at `dir` then reads only the copy. Call `drop` when done.
 */
/** How long a history copy's fetch may take: a local fetch of one repository's history. */
const HISTORY_COPY_TIMEOUT_MS = 5 * 60_000;

export function historyCopy(source: string, refs: [string, string][]): { dir: string; drop: () => void } {
  const { dir, gitdir } = scratchRepo("orchid-history-");
  try {
    // A repository that reads objects or refs from elsewhere is not read, judged as cloneProblem
    // judges a clone (#537 and its review): its `.git` a folder of its own, or a bare repository.
    const dotGit = path.join(source, ".git");
    const own = existsSync(dotGit) || isLink(dotGit);
    const problem = own && !isRealDir(dotGit) ? `${dotGit} is not a folder (a link, or a file pointing elsewhere)` : gitFolderProblem(own ? dotGit : source);
    if (problem) throw new Error(`Orchid reads no history from ${source}: ${problem}.`);
    execGit(["init", "-q", "--bare", gitdir], { cwd: dir, stdio: "ignore" });
    // The source is read inside the jail, confined to its own folder; with none on this machine,
    // through a checked copy of its git folder (#537 review, place-jail.ts).
    const from = realpathSync.native(source);
    let fetchFrom = from;
    if (!placeJail()) {
      fetchFrom = path.join(dir, "source.git");
      execGit(["init", "-q", "--bare", fetchFrom], { cwd: dir, stdio: "ignore" });
      copyGitFolder(own ? path.join(from, ".git") : from, fetchFrom);
      const copied = gitFolderProblem(fetchFrom);
      if (copied) throw new Error(`Orchid reads no history from ${source}: its copy ${copied}.`);
    }
    agentRepoGit([...HARDENED_FETCH, "fetch", "-q", "--no-tags", "--no-write-fetch-head", fetchFrom, ...refs.map(([from, to]) => `+${from}:${to}`)], { cwd: dir, stdio: "ignore", timeout: HISTORY_COPY_TIMEOUT_MS, killSignal: "SIGKILL", ...(fetchFrom === from ? { confine: from } : {}) });
  } catch (err) {
    dropScratchRepo(dir);
    throw err;
  }
  return { dir, drop: () => dropScratchRepo(dir) };
}

/**
 * Bring an agent's branch into the main repository (to push it, or check it): fetched from the
 * place's mirror, never from the clone itself. The base branch is never written this way.
 * Undefined when Orchid writes no such branch (the base, a name it does not take) or the place is
 * none of an agent's; throws when the clone can't be read or the fetch fails (a branch the clone no
 * longer has, say), so the caller says which stream did not come back and why (#537).
 */
export function bringBack(root: string, place: string, branch: string, base: string): string | undefined {
  if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(branch) || branch === base || branch.startsWith("refs/")) return undefined;
  const p = agentPlaceOf(place);
  if (!p) return undefined;
  const mirror = syncMirror(p);
  // A fetch that fails throws, in git's own words: the caller says which stream did not come back (#537).
  try {
    plain(["--git-dir", path.join(root, ".git"), ...HARDENED_FETCH, "fetch", "-q", "--no-tags", "--no-write-fetch-head", mirror, `+refs/heads/${branch}:refs/heads/${branch}`], root);
    return plain(["--git-dir", path.join(root, ".git"), "rev-parse", `refs/heads/${branch}`], root);
  } catch (err) {
    const said = String((err as { stderr?: unknown }).stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).find(Boolean);
    throw new Error(`git could not fetch ${branch} from ${place}${said ? ` (${said})` : ""}`);
  }
}

/**
 * The tip of the branch `branch` in the main repository, or "" when there is no such branch: git's
 * quiet 1, with nothing on stderr. A branch git can't read throws, so a place is never made from
 * the base while the branch's own work is there (#322 review).
 */
function existingTip(root: string, branch: string): string {
  ownReposOnly(["--git-dir", path.join(root, ".git")], root);
  const r = gitProcess(hardened(["--git-dir", path.join(root, ".git"), "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`], ownEnv(), root), { cwd: root, env: ownEnv(), encoding: "utf8" });
  if (r.status === 0) return r.stdout.trim();
  if (r.status === 1 && !r.stdout.trim() && !r.stderr.trim()) return "";
  throw new Error(`git could not read the branch ${branch}: ${(failureOf(r).cause || r.stderr || r.error?.message || `git ended with ${r.status ?? r.signal}`).trim()}`);
}

/**
 * Add the name and email git in the main repository commits with (its own config, the global, the
 * system's: one read) to a new clone's config file, which Orchid made in its staging folder where
 * no agent reaches. Written as git writes a quoted value; one with a line break is left out.
 */
function copyIdentity(root: string, config: string): void {
  let listed: string;
  try {
    listed = plain(["--git-dir", path.join(root, ".git"), "config", "--null", "--get-regexp", "^user\\.(name|email)$"], root);
  } catch {
    return; // Neither set (git's quiet 1), or unreadable: the clone commits as git would without them.
  }
  const values = new Map<string, string>();
  for (const entry of listed.split("\0").filter(Boolean)) {
    const at = entry.indexOf("\n");
    if (at > 0) values.set(entry.slice(0, at), entry.slice(at + 1));
  }
  const lines = ["name", "email"].flatMap((k) => {
    const v = values.get(`user.${k}`);
    return v && !/[\r\n]/.test(v) ? [`\t${k} = "${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`] : [];
  });
  if (lines.length) appendFileSync(config, `[user]\n${lines.join("\n")}\n`);
}

/**
 * Make an agent's place `<project>-<area>/<name>`: a clone of the main repository, built where
 * agents cannot reach (`.orchid/staging`, unreadable in the sandbox) and moved into place. Agents
 * choose only the name; Orchid computes the path. The area is not agent-writable (each place in
 * it is), so nothing can swap a link in on the way, and the area's real path is checked again just
 * before the move. `branch` is checked out (made from `from` when new), else `from` detached.
 */
export function makePlace(root: string, area: AgentPlace["area"], name: string, opts: { branch?: string; from: string; own?: boolean; snapshot?: (place: string) => void }): string {
  const valid = PLACE_NAME.test(name) || (opts.own === true && /^\.[a-z][a-z0-9-]{0,40}$/.test(name));
  if (!valid) throw new Error(`"${name}" is not a place name: use letters, digits, ".", "-" and "_", with no slashes.`);
  const areaPath = areaDir(root, area);
  const dest = path.join(areaPath, name);
  const staging = path.join(root, ".orchid", "staging", `${area}-${name}-${process.pid}-${Date.now()}`);
  mkdirSync(path.dirname(staging), { recursive: true });
  try {
    const sha = plain(["--git-dir", path.join(root, ".git"), "rev-parse", "--verify", `${opts.from}^{commit}`], root);
    // --no-local: objects are copied through git, not hard-linked to the main repository's files.
    plain([...HARDENED_FETCH, "clone", "-q", "--no-local", "--no-checkout", root, staging], root);
    const branchTip = opts.branch ? existingTip(root, opts.branch) : "";
    const want = branchTip || sha;
    plain(["--git-dir", path.join(staging, ".git"), ...HARDENED_FETCH, "fetch", "-q", UPLOAD_PACK(), "--no-tags", "--no-write-fetch-head", path.join(root, ".git"), want], root);
    const wt = ["--git-dir", path.join(staging, ".git"), "--work-tree", staging];
    if (opts.branch) plain([...wt, "checkout", "-q", "-B", opts.branch, want], root);
    else plain([...wt, "checkout", "-q", "--detach", want], root);
    // The name and email the owner's git commits with here, so an agent's commit in its clone has
    // them too: a clone has none of the main repository's own config, where `git config user.name`
    // without --global puts them (#489).
    copyIdentity(root, path.join(staging, ".git", "config"));
    if (!existsSync(areaPath)) mkdirSync(areaPath);
    const expected = path.join(real(path.dirname(root)), path.basename(areaPath));
    if (!lstatSync(areaPath).isDirectory() || realpathSync.native(areaPath) !== expected) throw new Error(`${areaPath} is not the agents' area folder Orchid made.`);
    // An earlier place of this name may hold an agent's uncommitted work: it is snapshotted right
    // before it goes, and stays if that fails. (A link or a file there is not work; rmSync removes
    // a link itself, never what it points to.)
    let there: ReturnType<typeof lstatSync> | undefined;
    try {
      there = lstatSync(dest);
    } catch {
      there = undefined;
    }
    if (there?.isDirectory()) {
      if (!opts.snapshot) throw new Error(`${dest} exists, and Orchid replaces a place only after snapshotting it.`);
      try {
        opts.snapshot(dest);
      } catch (err) {
        throw new Error(`Could not snapshot ${dest} before making it again, so it was left as it is: ${(err as Error).message}`);
      }
    }
    rmSync(dest, { recursive: true, force: true });
    if (realpathSync.native(areaPath) !== expected) throw new Error(`${areaPath} changed while Orchid made ${name}.`);
    // Beside the project, as a rule on the same disk; a move across disks fails rather than copy.
    renameSync(staging, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  // A mirror of an earlier place of this name is stale.
  rmSync(mirrorDir({ root, place: dest, area }), { recursive: true, force: true });
  return dest;
}
