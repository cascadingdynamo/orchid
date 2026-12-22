import { accessSync, constants as fsConstants, existsSync, lstatSync, readdirSync, type Dirent, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LINE_BREAK } from "../text/lines.js";
import { agentSocketPath } from "../daemon/rpc.js";
import { socketFolders, socketRoots, thisHost, type SocketHost } from "../daemon/socket-path.js";
import { otherWorkerTmps, workerTmpRoots } from "./worker-tmp.js";
import { orchestratorPlace, OWNER_SESSION_FILES, SESSION_FILES, worktreesRoot } from "../git/admin.js";
import { placesIn } from "../git/daemon-git.js";
import { enabledPluginDirs } from "../skills/skills.js";
import { allowEntryProblem } from "../supervisor/restricted.js";
import { appMenuDirs, claudeConfigDir, envFileDenies, holds, orchidPrivateDirs, orchidStateDirs, orchidStateFiles, runningUserDir } from "../setup/user-paths.js";
import { registriesIn } from "../setup/lockfile.js";
import { globStart, pathKey, streamless, tryReal, within } from "./real-path.js";
import { braceWords, componentRegex, globEscape, globUnescape, hasGlob, toolPattern } from "../shell/glob.js";

/**
 * The operating-system sandbox around every agent's shell commands (#80): Claude Code's own
 * sandbox (bubblewrap on Linux, Seatbelt on macOS), turned on through the Agent SDK's `sandbox`
 * option for every query Orchid starts. Orchid's command checks (judgeBash, the PreToolUse hook)
 * keep running inside it; they are no longer the boundary. Not to be confused with src/sandbox/,
 * which runs a stream's commands in Docker or over SSH.
 *
 * The plan is a pure function of the machine and the project, so it is unit-tested and the real
 * run (scripts/sandbox-real-run.ts) checks the same options against the operating system.
 */

/** The owner's keys for it in orchid.config.json (`agentSandbox`). */
export interface AgentSandboxConfig {
  /** Refuse to start agents without the OS sandbox. Default true; false runs them unsandboxed in restricted mode. */
  required: boolean;
  /** Hosts agents' shell commands may reach. Default: the registries of the project's lockfiles and manifests, else none. */
  allowedDomains?: string[];
  /** More places agents may write (a tool's cache, say). */
  extraWrite: string[];
  /** More places agents may not read. */
  extraDenyRead: string[];
  /** Restricted mode (unsandboxed): exact commands the owner allows without asking each time. */
  restricted: { allow: string[] };
}

export const DEFAULT_AGENT_SANDBOX: AgentSandboxConfig = { required: true, extraWrite: [], extraDenyRead: [], restricted: { allow: [] } };

/** Validate the `agentSandbox` section; `file` names the config in errors. */
function restrictedAllow(entries: string[], file: string): string[] {
  for (const e of entries) {
    const problem = allowEntryProblem(e);
    if (problem) throw new Error(`${file}: agentSandbox.restricted.allow: ${problem}.`);
  }
  return entries;
}

export function agentSandboxConfig(raw: unknown, file: string): AgentSandboxConfig {
  if (raw === undefined) return { ...DEFAULT_AGENT_SANDBOX, restricted: { allow: [] } };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: agentSandbox must be an object`);
  const r = raw as Record<string, unknown>;
  const known = new Set(["required", "allowedDomains", "extraWrite", "extraDenyRead", "restricted"]);
  const extra = Object.keys(r).find((k) => !known.has(k));
  if (extra) throw new Error(`${file}: agentSandbox.${extra} is not a setting. Settings: ${[...known].join(", ")}`);
  if (r.required !== undefined && typeof r.required !== "boolean") throw new Error(`${file}: agentSandbox.required must be true or false`);
  const list = (key: string, v: unknown, check: (s: string) => boolean, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !check(s))) throw new Error(`${file}: agentSandbox.${key} must be a list of ${what}`);
    return v as string[];
  };
  const absolute = (s: string) => path.isAbsolute(s) || s.startsWith("~/");
  const domain = (s: string) => /^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(s) && s !== "*";
  const restricted = r.restricted === undefined ? {} : r.restricted;
  if (!restricted || typeof restricted !== "object" || Array.isArray(restricted)) throw new Error(`${file}: agentSandbox.restricted must be an object`);
  return {
    required: r.required ?? true,
    ...(r.allowedDomains !== undefined ? { allowedDomains: list("allowedDomains", r.allowedDomains, domain, "host names such as registry.npmjs.org (no bare *)") } : {}),
    extraWrite: list("extraWrite", r.extraWrite, absolute, "absolute or ~/ paths"),
    extraDenyRead: list("extraDenyRead", r.extraDenyRead, absolute, "absolute or ~/ paths"),
    restricted: { allow: restrictedAllow(list("restricted.allow", (restricted as { allow?: unknown }).allow, (s) => s.trim() !== "", "exact commands"), file) },
  };
}

/**
 * Secrets no agent reads, in the sandbox (denyRead) and in restricted mode (refused before it
 * runs). Claude Code itself reads its own login outside the sandbox, so denying
 * ~/.claude/.credentials.json to commands does not log the session out. Use credentialPaths(), which
 * adds Orchid's private folder wherever this environment puts it.
 */
export const CREDENTIAL_PATHS = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud",
  "~/.kube",
  "~/.docker/config.json",
  "~/.config/gh",
  "~/.config/glab-cli",
  "~/.config/tea",
  "~/.config/orchid",
  "~/.git-credentials",
  "~/.config/git/credentials",
  "~/.netrc",
  "~/.npmrc",
  "~/.yarnrc.yml",
  "~/.pypirc",
  "~/.cargo/credentials.toml",
  "~/.cargo/credentials",
  "~/.local/share/keyrings",
  "~/.local/share/kwalletd",
  "~/.kde/share/apps/kwallet",
  "~/.password-store",
  "~/.claude/.credentials.json",
  "~/.claude.json",
  "~/.local/share/orchid",
] as const;

/** `~/x` (on Windows `~\\x` too) to an absolute path. */
export function expandHome(p: string, home = os.homedir()): string {
  return p === "~" ? home : p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\")) ? path.join(home, p.slice(2)) : p;
}

/**
 * The credential paths, absolute: CREDENTIAL_PATHS plus Orchid's private user folder wherever it
 * may be ($XDG_CONFIG_HOME/orchid, %APPDATA%\orchid), from the same helper
 * the write side uses (src/setup/user-paths.ts), and the secrets file where ORCHID_ENV_FILE puts it
 * elsewhere (it holds the GitHub token, #80), with its folder when that is the file's own,
 * else the file alone (envFileDenies, #303; `places` are the folders that must stay reachable: the
 * project, its worktrees, what agents may write). Also Orchid's machine state wherever it may
 * be, and the account database (spend and usage of every project) and job queue with their SQLite
 * side files where ORCHID_ACCOUNT_DB and ORCHID_JOBS_DB put them elsewhere (#221): resolved by the
 * same helpers that open them, so the hidden file is the opened one.
 */
export function credentialPaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), places: string[] = []): string[] {
  const claude = claudeConfigDir(env, home);
  return [...new Set([...CREDENTIAL_PATHS.map((p) => expandHome(p, home)), path.join(claude, ".credentials.json"), path.join(claude, ".claude.json"), ...orchidPrivateDirs(env, home), ...envFileDenies(env, home, places), ...orchidStateDirs(env, home), ...orchidStateFiles(env, home)])];
}

/**
 * Each path and, when it is a symlink or under one, the place it really leads (#226): the sandbox
 * hides both, so a credentials folder linked into a dotfiles checkout is hidden there too.
 */
function withTargets(list: string[]): string[] {
  return list.flatMap((p) => {
    const r = tryReal(p);
    return r !== undefined && r !== p ? [p, r] : [p];
  });
}

/**
 * Folders no agent writes, in the sandbox (denyWrite, which wins over the owner's extraWrite) and
 * in every mode's refusals: the app menu, where an entry's Exec runs as the owner; Orchid's
 * machine state, which holds the empty folder git takes hooks from on Windows and tools run in
 * (src/setup/empty-dir.ts, #184); Orchid's private files (#303): its folder wherever it may
 * be, the folder the running Orchid recorded, and the secrets file (as credentialPaths); and the
 * per-user folders the daemon's sockets go in when a project's own is too long (#304). An agent
 * that wrote there could point the owner's commands at a folder it reads, or plant settings, or
 * put its own socket where another agent reaches the daemon.
 */
export function writeDeniedPaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), places: string[] = [], host: SocketHost = thisHost()): string[] {
  const running = runningUserDir(env, process.platform, home);
  return [...new Set([...appMenuDirs(env, home), ...withTargets([claudeConfigDir(env, home)]), ...orchidStateDirs(env, home), ...orchidPrivateDirs(env, home), ...(running ? [running] : []), ...envFileDenies(env, home, places), ...socketRoots(host)])];
}

/** Orchid's private files among writeDeniedPaths, for the refusal's wording. */
export function privateWriteDenied(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), places: string[] = []): string[] {
  const running = runningUserDir(env, process.platform, home);
  return [...new Set([...orchidPrivateDirs(env, home), ...(running ? [running] : []), ...envFileDenies(env, home, places)])];
}

/**
 * A path in both the forms a rule judges it by: where it really leads (links followed, `link/..`
 * as the OS walks it) and as written. Undefined when it cannot be resolved (a link loop).
 */
function bothForms(abs: string): string[] | undefined {
  // A stream (`id_rsa::$DATA`, or `https:` from a URL in a command) is judged as its file (#180).
  const real = tryReal(streamless(abs));
  return real === undefined ? undefined : [...new Set([real, path.resolve(abs)])];
}

/**
 * The protected places in both forms (#226): as given, and where each really leads, so a protected
 * folder that is a symlink (~/.config/gh into a dotfiles checkout) also hides the folder it leads
 * to. A protected place that cannot be resolved is judged as given.
 */
function protectedForms(list: string[], home: string): { name: string; forms: string[] }[] {
  return list.map((name) => {
    const given = path.resolve(expandHome(name, home));
    return { name, forms: bothForms(given) ?? [given] };
  });
}

/**
 * Whether `file` is one of `list` (or under one), judged where it really leads and as written,
 * against each protected place where it really leads and as given (#226); undefined when not or
 * when `allowed` covers it. A path that cannot be resolved (a link loop) counts as a hit unless
 * `unresolved` is "pass" (a caller whose other checks refuse it already).
 *
 * `file` is a glob source (src/shell/glob.ts): a path whose characters are all literal (none, or
 * only marked, glob characters: plain text, or globEscape of a known path) is judged as a literal
 * path, never cut at a `[` or `*` its name holds. A pattern (a glob in a command or the Glob tool,
 * `dir/*` for a search root) is judged as written too, the word bash keeps when nothing matches,
 * and by what it may match from its literal part (globStart): its folder is judged as a path, and
 * any protected place under that folder whose next name starts with the literal rest is a hit:
 * `~/.ssh/id_*` and `~/.git-credential?` are hits, `<worktree>/*.md` and `~/notes*` are not.
 */
function pathUnder(file: string, list: string[], home: string, allowed: string[], unresolved: "hit" | "pass" = "hit"): string | undefined {
  return judgeAgainst(list, home, allowed, unresolved)(file);
}

/**
 * pathUnder as a function of the path, with the protected places resolved once (each walked on
 * disk, so this is the costly part): for a check that judges many paths at once, such as every
 * word of one command. Build one per check, never keep one across checks: a link may change.
 */
function judgeAgainst(list: string[], home: string, allowed: string[], unresolved: "hit" | "pass" = "hit"): (file: string) => string | undefined {
  const places = protectedForms(list, home);
  const free = allowed.map((a) => path.resolve(expandHome(a, home)));
  return (file) => {
    // `~` only where it is not marked literal; the home folder and the cwd are literal text.
    const raw = file === "~" ? globEscape(home) : file.startsWith("~/") || (process.platform === "win32" && file.startsWith("~\\")) ? globEscape(home) + path.sep + file.slice(2) : file;
    const abs = path.isAbsolute(globUnescape(raw)) ? raw : globEscape(process.cwd()) + path.sep + raw;
    const literal = globStart(abs) < 0;
    return judgeUnder(globUnescape(file), abs, literal, places, free, unresolved);
  };
}

/**
 * pathUnder for an absolute glob source, with the protected places and allowed folders already
 * resolved. `literal`: the source holds no glob (globStart), so it is one path, resolved as written
 * and where it leads; otherwise a pattern, judged as described at pathUnder.
 */
function judgeUnder(file: string, abs: string, literal: boolean, places: { name: string; forms: string[] }[], free: string[], unresolved: "hit" | "pass"): string | undefined {
  if (literal) {
    const forms = bothForms(globUnescape(abs));
    if (forms === undefined) return unresolved === "hit" ? file : undefined;
    // Orchid's own install lives under ~/.local/share/orchid (the keeper's copy) and must stay readable.
    for (const at of forms) {
      if (free.some((a) => within(at, a))) continue;
      const hit = places.find((p) => p.forms.some((f) => within(at, f)));
      if (hit) return hit.name;
    }
    return undefined;
  }
  // The word as written: bash leaves a pattern that matches nothing as it is, a literal path.
  const written = judgeUnder(file, globEscape(globUnescape(abs)), true, places, free, unresolved);
  if (written !== undefined) return written;
  // A pattern: its literal folder, and the start of the next name.
  const glob = globStart(abs);
  const literalPart = globUnescape(abs.slice(0, glob));
  const cut = Math.max(literalPart.lastIndexOf("/"), process.platform === "win32" ? literalPart.lastIndexOf("\\") : -1);
  const dir = literalPart.slice(0, cut + 1);
  const partial = pathKey(literalPart.slice(cut + 1));
  const inside = judgeUnder(file, globEscape(dir), true, places, free, unresolved);
  if (inside !== undefined) return inside;
  const forms = bothForms(dir);
  if (forms === undefined) return unresolved === "hit" ? file : undefined;
  for (const at of forms) {
    if (free.some((a) => within(at, a))) continue;
    const top = pathKey(at.endsWith(path.sep) ? at : at + path.sep);
    const hit = places.find((p) => p.forms.some((f) => {
      const k = pathKey(f);
      return k.startsWith(top) && k.slice(top.length).startsWith(partial);
    }));
    if (hit) return hit.name;
  }
  return undefined;
}

/** Whether `file` is one of the credential paths (or under one), for restricted mode and the Read tool. */
export function credentialPath(file: string, extra: string[] = [], home = os.homedir(), allowed: string[] = [], env: NodeJS.ProcessEnv = process.env, places: string[] = []): string | undefined {
  return credentialJudge(extra, home, allowed, env, places)(file);
}

/** credentialPath for many paths in one check (every word of a command), the credential paths resolved once. */
export function credentialJudge(extra: string[] = [], home = os.homedir(), allowed: string[] = [], env: NodeJS.ProcessEnv = process.env, places: string[] = [], unresolved: "hit" | "pass" = "hit"): (file: string) => string | undefined {
  return judgeAgainst([...credentialPaths(env, home, places), ...extra], home, allowed, unresolved);
}

/**
 * Other processes' memory and environment under /proc: `environ` holds a session's key
 * (ORCHID_SESSION_KEY) and any secret a process started with, `cmdline`, `mem` and the maps what it
 * runs. The Read, Grep and Glob tools are not sandboxed, so they refuse /proc itself (a recursive
 * Grep would read every process) and every process folder in it (/proc/<pid>, self, thread-self,
 * and a glob standing for one), whatever file inside. System-wide files (/proc/cpuinfo) stay
 * readable. The OS sandbox hides other processes from Bash (its own process namespace).
 */
export function processSecretPath(file: string): string | undefined {
  if (!file) return undefined;
  const candidates = [path.posix.normalize(file.replace(/\\/g, "/"))];
  const real = tryReal(file);
  if (real) candidates.push(path.posix.normalize(real.replace(/\\/g, "/")));
  for (const c of candidates) {
    const m = /^\/proc(?:\/+([^/]*))?/.exec(c);
    if (!m) continue;
    const first = m[1] ?? "";
    if (!first || /^\d+$/.test(first) || first === "self" || first === "thread-self" || /[*?[\]{}]/.test(first)) return PROCESS_SECRET;
  }
  return undefined;
}

const PROCESS_SECRET = "another process's memory, command line or environment (/proc)";

/**
 * processSecretPath for a glob source (the Glob tool's pattern, src/shell/glob.ts), decided from the
 * pattern alone, never from what it matches on disk (#447): each brace alternative, from `root` when
 * it is relative (`{/proc/self,x}` holds an absolute one) and with `.` and `..` folded by name, whose first folder may be `proc` (`/proc`, `/pro?`, `/{proc,x}`)
 * and whose next name is a process folder (digits, self, thread-self) or a glob that may stand for
 * one. A pattern with too many alternatives is left to the caller's cap, which refuses it. Matching
 * is componentRegex's, as wide as the expander's, so no pattern the expander would lead into a
 * process folder passes here.
 */
export function processSecretPattern(source: string, root: string): string | undefined {
  const alts = braceWords(source);
  if (alts === undefined) return undefined;
  const sep = process.platform === "win32" ? /[\\/]/ : /\//;
  for (const alt of alts) {
    const parts: string[] = [];
    for (const c of (path.isAbsolute(globUnescape(alt)) ? alt : globEscape(root) + path.sep + alt).split(sep)) {
      if (c === "" || c === ".") continue;
      if (c === "..") parts.pop();
      else parts.push(c);
    }
    const [top, next] = parts;
    if (top === undefined || !(hasGlob(top) ? componentRegex(top).test("proc") : globUnescape(top) === "proc")) continue;
    if (next === undefined ? !hasGlob(top) : hasGlob(next) || /^(\d+|self|thread-self)$/.test(globUnescape(next))) return PROCESS_SECRET;
  }
  return undefined;
}

/** The tools that read files outside the OS sandbox: the permission callback and the PreToolUse hook check the same set. */
export const READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);

/**
 * Why a read tool's call reaches another process's memory or environment (processSecretPath), by
 * any path it names, Glob's pattern included; else undefined. Relative paths count from `base`, and
 * Glob's pattern from its `path` when it names one (#353), as the tool reads it.
 *
 * Decided by names and the pattern only (#447), so the permission callback asks it before anything
 * else reads the disk: before a glob is expanded (a host with more than MATCH_CAP processes answered
 * with the glob cap) and before a path's links are followed (a live process of the user answered as a
 * credential). Which rule refuses a call into /proc does not depend on what runs on the machine.
 */
export function readToolProcessProblem(tool: string, input: Record<string, unknown>, base: string): string | undefined {
  if (!READ_TOOLS.has(tool)) return undefined;
  for (const named of [input.file_path, input.path, input.notebook_path, tool === "Glob" ? input.pattern : undefined]) {
    if (typeof named !== "string" || !named) continue;
    const proc = processSecretPath(path.isAbsolute(named) ? named : path.join(base, named));
    if (proc) return `Orchid denied this: ${named} is ${proc}, which no agent reads.`;
  }
  const pattern = tool === "Glob" && typeof input.pattern === "string" ? input.pattern : "";
  if (pattern) {
    const given = typeof input.path === "string" && input.path ? input.path : undefined;
    const root = given === undefined ? base : path.isAbsolute(given) ? given : path.join(base, given);
    const proc = processSecretPattern(toolPattern(pattern), root);
    if (proc) return `Orchid denied this: ${pattern} is ${proc}, which no agent reads.`;
  }
  return undefined;
}

/** Whether `file` is in a folder no agent writes (writeDeniedPaths), for the Write/Edit tools and Bash. */
export function writeDeniedPath(file: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir(), places: string[] = []): string | undefined {
  // An unresolvable path is refused by the edit and shell checks, with their own reason.
  return pathUnder(file, writeDeniedPaths(env, home, places), home, [], "pass");
}

/** Where a project's stream worktrees go: `<project>-worktrees/` next to it, like `<project>-checks/`. */
export { worktreesRoot };

export function checksRoot(root: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-checks`);
}

/**
 * What agents of one project may write, without a session's narrowing: every place in the
 * project's two areas, their package caches, the temp folder and the owner's extraWrite. The
 * doctor and the tool checks use it; a session's sandbox writes only its own place and cache.
 */
export function projectWritable(root: string, extraWrite: string[], home = os.homedir(), tmp = os.tmpdir()): string[] {
  return [...placesIn(root, "worktrees"), ...placesIn(root, "checks"), agentCacheDir(root), tmp, ...extraWrite.map((p) => expandHome(p, home))];
}

/**
 * What must stay reachable to a project's agents, so a secrets file beside it is denied by name,
 * never its whole folder (#303): the project, its worktrees and checks areas, and `writable` (what
 * agents write). The sandbox plan, the tool checks and the doctor all pass this to the deny side.
 */
export function agentReach(root: string, writable: string[]): string[] {
  return [root, worktreesRoot(root), checksRoot(root), ...writable];
}

/**
 * The areas agents can write in, wholes: the worktrees and checks areas (every place is in one),
 * the temp folder and the owner's extraWrite. A secrets file inside one is open to a rename of a
 * folder above it, which on Linux carries the file out from under a mask by name (#303 review).
 */
export function agentWriteAreas(root: string, extraWrite: string[], home = os.homedir(), tmp = os.tmpdir()): string[] {
  return [worktreesRoot(root), checksRoot(root), tmp, ...extraWrite.map((p) => expandHome(p, home))];
}

/** Agents' own package caches, so a poisoned cache never reaches the owner's own npm or tools. */
export function agentCacheDir(root: string): string {
  return path.join(worktreesRoot(root), ".agent-cache");
}

/**
 * One agent's own package caches, inside agentCacheDir: a session's sandbox writes only its own (#106).
 * It goes on the write list, so an id that is not one folder name directly inside is refused.
 */
export function sessionCacheDir(root: string, agent: string): string {
  const all = path.resolve(agentCacheDir(root));
  const dir = path.resolve(all, agent);
  if (path.dirname(dir) !== all || path.basename(dir) !== agent) throw new Error(`Agent id ${JSON.stringify(agent.slice(0, 80))} does not name a folder of its own in ${all}.`);
  return dir;
}

/** The other agents' caches beside `own` in agentCacheDir. */
function otherCaches(root: string, own: string): string[] {
  const dir = agentCacheDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(dir, e.name))
    .filter((p) => p !== own);
}

/**
 * Unix sockets that reach past the sandbox: the session and system buses (`systemd-run --user`
 * starts a process outside it), Docker, the SSH and GPG agents. On Linux the sandbox's seccomp
 * filter blocks every Unix socket unless all are allowed (allowUnixSockets is honoured on macOS
 * only), and agents need one, the daemon's; so all are allowed and these are hidden instead.
 * Abstract sockets are bound to the network namespace, which the sandbox does not share. The
 * owner's own servers in the shared folders (tmux, screen, a terminal's remote control) are found
 * by rule instead, in ownerSocketDenies (#536).
 */
export function socketDenies(env: NodeJS.ProcessEnv = process.env, uid: number | undefined = process.getuid?.()): string[] {
  return [
    ...(uid !== undefined ? [`/run/user/${uid}`] : []),
    ...(env.XDG_RUNTIME_DIR ? [env.XDG_RUNTIME_DIR] : []),
    "/run/dbus",
    "/var/run/dbus",
    "/run/docker.sock",
    "/var/run/docker.sock",
    "/run/containerd",
    "/run/podman",
    "/run/systemd/private",
    ...(env.SSH_AUTH_SOCK ? [path.dirname(env.SSH_AUTH_SOCK)] : []),
    "/tmp/.X11-unix",
  ];
}

/**
 * The host sockets themselves, for when their folder in socketDenies can't be hidden (it is the
 * temp folder or an extraWrite, #408): the ssh-agent's socket and the session bus. A denied file
 * is a /dev/null bind over it under bubblewrap, so connecting to it fails while its folder stays
 * writable.
 */
export function socketFileDenies(env: NodeJS.ProcessEnv = process.env, uid: number | undefined = process.getuid?.()): string[] {
  const bus = env.DBUS_SESSION_BUS_ADDRESS?.match(/(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/)?.[1];
  return [
    ...(env.SSH_AUTH_SOCK ? [env.SSH_AUTH_SOCK] : []),
    ...(bus ? [bus] : []),
    ...(uid !== undefined ? [`/run/user/${uid}/bus`] : []),
    ...(env.XDG_RUNTIME_DIR ? [path.join(env.XDG_RUNTIME_DIR, "bus")] : []),
  ];
}

/** The sandbox runtime's own network bridges (sandbox-runtime's claude-http-/claude-socks- sockets): bound in by it, and left alone. */
const RUNTIME_SOCKET = /^claude-(?:http|socks)-.*\.sock$/;

/** The settings where terminal multiplexers are told to keep their sockets (tmux, GNU screen, zellij). */
const SOCKET_FOLDER_VARS = ["TMUX_TMPDIR", "SCREENDIR", "ZELLIJ_SOCKET_DIR"];

/**
 * How deep below a shared folder the scan looks: /tmp/zellij-<uid>/<version>/<session> and
 * /run/screen/S-<user>/<pid>.<tty> are 3. Folder entries are read with their types, so only a
 * socket costs a stat (for its owner): about a tenth of a second for a /tmp of 2,000 entries.
 */
const SOCKET_SCAN_DEPTH = 3;

/** The folders any process of the machine shares, where the owner's servers put their sockets. */
export function sharedSocketPlaces(tmp: string = os.tmpdir()): string[] {
  return [tmp, os.tmpdir(), "/tmp", "/var/tmp", "/dev/shm", "/run", "/var/run"];
}

/**
 * Where tmux, GNU screen and zellij keep the owner's server sockets, by their documented defaults
 * and settings, whether the folder is there yet or not (#536 review): tmux's tmux-<uid> in
 * TMUX_TMPDIR and /tmp, zellij's zellij-<uid> (or ZELLIJ_SOCKET_DIR), screen's S-<user> under
 * /run/screen and /var/run/screen, /tmp/screens, or SCREENDIR; and Claude Code's. A backstop for ownerSocketDenies'
 * rule, which can only see a socket that is there when the plan is made.
 */
export function multiplexerFolders(env: NodeJS.ProcessEnv, uid: number, user?: string): string[] {
  const name = user ?? env.USER ?? env.LOGNAME ?? safeUserName();
  const abs = (v: string | undefined) => (v && path.isAbsolute(v) ? [v] : []);
  return [
    ...abs(env.TMUX_TMPDIR).map((d) => path.join(d, `tmux-${uid}`)),
    `/tmp/tmux-${uid}`,
    `/tmp/zellij-${uid}`,
    ...abs(env.ZELLIJ_SOCKET_DIR),
    ...(name ? [`/run/screen/S-${name}`, `/var/run/screen/S-${name}`] : []),
    "/tmp/screens",
    ...abs(env.SCREENDIR),
    // Claude Code's own sessions and background service (2.1.345), elsewhere only with a runtime folder, hidden whole (#602).
    ...["/tmp", ...abs(env.CLAUDE_CODE_TMPDIR)].flatMap((d) => [path.join(d, "cc-socks"), path.join(d, `cc-socks-${uid}`), path.join(d, `cc-daemon-${uid}`)]),
  ];
}

function safeUserName(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

export interface OwnerSocketScan {
  env: NodeJS.ProcessEnv;
  /** The owner's uid: the daemon's. */
  uid: number | undefined;
  /** The shared folders to look in (sharedSocketPlaces): their entries are judged, never the folder itself. */
  places?: string[];
  /** What the session must reach: never hidden, and not looked inside. */
  needed: string[];
  /** What the session writes: never hidden as a whole, but looked inside (#408: a deny inside a written folder holds). */
  writes: string[];
  /** The owner's login name, for GNU screen's S-<user> folder; else the process's. */
  user?: string;
  /** What the plan hides already: not hidden again, and a folder holding one is looked inside instead (bubblewrap masks nothing inside a folder it emptied). */
  hidden?: string[];
}

/**
 * Every Unix socket of the owner's that a sandboxed process could reach in the shared temp and
 * runtime folders (#536), as the paths to hide: on Linux all Unix sockets are allowed (socketDenies),
 * so any server the owner runs there (tmux, GNU screen, zellij, kitty or wezterm remote control, an
 * editor's server) would take commands from an agent, as the owner, outside the sandbox. The rule
 * is the class, not a list of programs: an entry of those folders is hidden when it is one of the
 * owner's sockets, or a folder holding one (the folder, so a socket made in it later is hidden too).
 * Also the owner's sockets the environment names (TMUX, KITTY_LISTEN_ON, WEZTERM_UNIX_SOCKET, ...)
 * and the folders the multiplexers' settings name (SOCKET_FOLDER_VARS). Another user's socket is
 * that user's to guard (the kernel checks its folder's permissions); the privileged ones are in
 * socketDenies. Abstract sockets are bound to the network namespace, which the sandbox does not share.
 */
export function ownerSocketDenies(scan: OwnerSocketScan): string[] {
  const { uid, env } = scan;
  if (uid === undefined) return [];
  const spellings = (ps: string[]) => [...new Set(ps.flatMap((p) => [path.resolve(p), tryReal(p)]).filter((p): p is string => !!p))];
  const hidden = spellings(scan.hidden ?? []);
  const skip = spellings([...scan.needed, ...(scan.hidden ?? [])]);
  const reach = spellings([...scan.needed, ...scan.writes, ...(scan.hidden ?? [])]);
  const inside = (dir: string, p: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  // A folder it cannot list but may pass through (search permission only) is one a command could
  // still connect through to a socket whose name it knows: counted as holding one (fail closed).
  const list = (dir: string): Dirent[] | "unlistable" => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") return [];
      try {
        accessSync(dir, fsConstants.X_OK);
        return "unlistable";
      } catch {
        return [];
      }
    }
  };
  const owners = (p: string) => {
    if (RUNTIME_SOCKET.test(path.basename(p))) return false;
    try {
      const st = lstatSync(p);
      return st.isSocket() && st.uid === uid;
    } catch {
      return false;
    }
  };
  const holdsSocket = (dir: string, depth: number): boolean => {
    if (depth <= 0) return false;
    const entries = list(dir);
    if (entries === "unlistable") return true;
    return entries.some((e) => (e.isSocket() && owners(path.join(dir, e.name))) || (e.isDirectory() && holdsSocket(path.join(dir, e.name), depth - 1)));
  };
  const out = new Set<string>();
  const visit = (p: string, kind: "socket" | "dir", depth: number) => {
    if (skip.some((n) => inside(n, p))) return;
    if (reach.some((r) => inside(p, r))) {
      if (kind === "dir") look(p, depth);
      return;
    }
    if (kind === "socket" ? owners(p) : holdsSocket(p, depth)) out.add(p);
  };
  const look = (dir: string, depth: number) => {
    // A shared folder, or one holding what the session reaches, is never hidden whole: unlistable, it is passed over.
    const entries = depth > 0 ? list(dir) : [];
    if (entries === "unlistable") return;
    for (const e of entries) if (e.isSocket() || e.isDirectory()) visit(path.join(dir, e.name), e.isSocket() ? "socket" : "dir", depth - 1);
  };
  const places = [...new Set((scan.places ?? sharedSocketPlaces()).map((p) => tryReal(p)).filter((p): p is string => !!p))];
  for (const place of places) if (!skip.some((n) => inside(n, place))) look(place, SOCKET_SCAN_DEPTH);
  // A folder the multiplexers' settings name: hidden whole when it is the owner's own and private
  // (SCREENDIR=~/.screen, 0700), so a session started later is hidden too; else looked inside, as above.
  for (const v of SOCKET_FOLDER_VARS) {
    const dir = env[v] && path.isAbsolute(env[v]!) ? tryReal(env[v]!) : undefined;
    let st: Stats | undefined;
    try {
      st = dir ? lstatSync(dir) : undefined;
    } catch {
      st = undefined;
    }
    if (!dir || !st?.isDirectory()) continue;
    if (st.uid === uid && (st.mode & 0o077) === 0) visit(dir, "dir", SOCKET_SCAN_DEPTH);
    else if (!skip.some((n) => inside(n, dir))) look(dir, SOCKET_SCAN_DEPTH);
  }
  // The multiplexers' own folders, there or not (#536 review): one that holds no socket when the plan
  // is made (absent, or left empty by a server that exited) would let a server started later through.
  // sandbox-runtime decides a deny when it wraps each command: a folder that is absent then is not
  // mounted over, and one made since is hidden from that command on, so a worker's plan, made once,
  // still covers a server started after it. Not one that holds what the session reaches.
  for (const p of multiplexerFolders(env, uid, scan.user)) {
    const at = tryReal(p) ?? path.resolve(p);
    if (!skip.some((n) => inside(n, at)) && !reach.some((r) => inside(at, r))) out.add(at);
  }
  // A socket the environment names: a path, TMUX's "<socket>,<pid>,<session>", or kitty's "unix:<path>".
  for (const value of Object.values(env)) {
    if (!value) continue;
    for (const p of new Set([value, value.split(",")[0]!, value.replace(/^unix:/, "")])) {
      if (path.isAbsolute(p) && !skip.some((n) => inside(n, path.resolve(p))) && owners(p)) out.add(path.resolve(p));
    }
  }
  // Only the outermost of nested paths, and none inside what the plan hides already: bubblewrap
  // cannot mask a file inside a folder it already emptied.
  const all = [...out].filter((p) => !hidden.some((h) => inside(h, p)));
  return all.filter((p) => !all.some((q) => q !== p && inside(q, p)));
}

/**
 * The default allowlist: the registries of the lockfiles and manifests (src/setup/lockfile.ts) at the
 * top of the main checkout and, for a worker, of its own place, where a new project's first manifest
 * is written (#597). A project Orchid can't read gets none (#250).
 */
export function defaultDomains(root: string, exists: (p: string) => boolean = existsSync, place?: string): string[] {
  return [...new Set([root, ...(place ? [place] : [])].flatMap((d) => registriesIn(d, exists)))];
}

/** What the sandbox needs on this machine. */
export interface SandboxSupport {
  supported: boolean;
  /** Programs it needs that are missing (Linux). */
  missing: string[];
  /** Why it is unsupported, in one line. */
  reason?: string;
}

/** Whether a program is on PATH. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return dirs.some((d) => existsSync(path.join(d, name)));
}

/**
 * Checked against Claude Code's docs (sandboxing.md, 2026-12-05) and the SDK's types (0.3.336):
 * macOS uses Seatbelt, Linux and WSL2 bubblewrap plus socat, native Windows has no sandbox.
 */
export function sandboxSupport(platform: NodeJS.Platform = process.platform, has: (name: string) => boolean = (n) => onPath(n)): SandboxSupport {
  if (platform === "darwin") return { supported: true, missing: [] };
  if (platform === "linux") {
    const missing = ["bwrap", "socat"].filter((p) => !has(p));
    return missing.length ? { supported: false, missing, reason: `the sandbox needs ${missing.join(" and ")}, which ${missing.length > 1 ? "are" : "is"} not installed` } : { supported: true, missing: [] };
  }
  if (platform === "win32") return { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
  return { supported: false, missing: [], reason: `Claude Code has no sandbox on ${platform}` };
}

/** The two ways forward on native Windows (#111): WSL2 with the sandbox, or restricted mode. */
const WINDOWS_FIX = [
  "Either run Orchid under WSL2, where the sandbox works: `wsl -l -v` must show VERSION 2; keep the project on WSL's own disk (not under /mnt/<drive>, e.g. /mnt/c or /mnt/d) and install Claude Code inside WSL along with Linux Node.js, npm and Orchid. Check with `which -a node npm claude orchid`.",
  'Or set "agentSandbox": { "required": false } in orchid.config.json to run agents unsandboxed in restricted mode, where every command past reading asks you first.',
];

/** The install commands doctor and the alert give for missing Linux programs. */
export function installHelp(support: SandboxSupport): string[] {
  if (!support.missing.length) return [];
  return [
    "Arch-based: sudo pacman -S bubblewrap socat",
    "Ubuntu-based: sudo apt install bubblewrap socat",
    "On Ubuntu 24.04 and later AppArmor may stop bubblewrap: if `sysctl kernel.apparmor_restrict_unprivileged_userns` prints 1, add the bwrap profile from https://code.claude.com/docs/en/sandboxing (Set up Linux and WSL2), then `sudo systemctl reload apparmor`.",
  ];
}

/** The SDK's sandbox settings, in the shape `query({ options: { sandbox } })` takes. */
// A type, not an interface, so it fits the SDK's index-signature type as it is.
export type SandboxSettings = {
  enabled: boolean;
  failIfUnavailable: boolean;
  autoAllowBashIfSandboxed: boolean;
  allowUnsandboxedCommands: boolean;
  excludedCommands: string[];
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
  network: { allowedDomains: string[]; strictAllowlist: boolean; allowLocalBinding: boolean; allowUnixSockets: string[]; allowAllUnixSockets: boolean };
};

export type SandboxMode = "sandboxed" | "restricted" | "refused";

export interface SandboxPlan {
  mode: SandboxMode;
  /** Set when sandboxed. */
  settings?: SandboxSettings;
  /** Environment for the session: agents' own caches. */
  env: Record<string, string>;
  /** Directories that must exist before the session starts (bubblewrap ignores a missing allowWrite path). */
  mkdirs: string[];
  /** Why it is restricted or refused. */
  reason?: string;
  /** What to do about it. */
  fix: string[];
}

export interface PlanInput {
  root: string;
  platform?: NodeJS.Platform;
  /** The environment the socket denies read (XDG_RUNTIME_DIR, SSH_AUTH_SOCK). */
  env?: NodeJS.ProcessEnv;
  config: AgentSandboxConfig;
  base: string;
  remote: string;
  home?: string;
  tmp?: string;
  /** Orchid's own install, which stays readable even under ~/.local/share/orchid. */
  orchidRoot?: string;
  support?: SandboxSupport;
  exists?: (p: string) => boolean;
  /** The places agents may write (tests); else the real folders in the project's two areas. */
  places?: string[];
  /** One agent session's own sandbox (#106): see SessionSandbox. */
  session?: SessionSandbox;
  /** The owner's uid for the socket scan (tests; null for none); else the daemon's. */
  uid?: number | null;
  /** The shared folders the socket scan looks in (tests); else sharedSocketPlaces. */
  socketPlaces?: string[];
  /**
   * The daemon's host, whose temp folder and user decide where its sockets go (src/daemon/socket-path.ts).
   * Production never sets it, so it is always thisHost(); it exists so tests can plan for other socket layouts.
   */
  socketHost?: SocketHost;
  /**
   * Plugin folders the session reports loading (its init message, #266). The enabled plugins in
   * installed_plugins.json are added either way; skillReadPaths keeps only plugin code.
   */
  plugins?: string[];
  /** Hosts the owner allowed one by one (src/authority/network.ts), on top of the config's or the default. */
  hosts?: string[];
}

/** The folders under ~/.claude/plugins that hold plugin code; the rest (data/, the plugin lists) stays hidden. */
const PLUGIN_CODE = ["cache", "marketplaces", "synced"];

/**
 * What commands may read inside Claude Code's hidden folder, read-only (#264): ~/.claude/skills and
 * the folders of the plugins the session loads, so a skill's bundled scripts run. A plugin folder
 * counts only strictly inside one of PLUGIN_CODE, judged where it really leads (the sandbox binds a
 * link's target), so no entry can show transcripts, credentials, plugin data or anything outside.
 */
export function skillReadPaths(root: string, home: string, plugins: string[] = [], claude = claudeConfigDir(process.env, home)): string[] {
  const real = tryReal;
  const claudeReal = real(claude);
  if (!claudeReal) return [];
  const inside = (p: string, dir: string) => p.startsWith(dir + path.sep);
  const out: string[] = [];
  const skills = path.join(claude, "skills");
  if (real(skills) === path.join(claudeReal, "skills")) out.push(skills);
  const areas = PLUGIN_CODE.map((a) => path.join(claudeReal, "plugins", a));
  for (const dir of [...enabledPluginDirs(root, home, claude), ...plugins]) {
    const at = real(path.resolve(dir));
    if (at && areas.some((a) => inside(at, a))) out.push(at);
  }
  return [...new Set(out)];
}

/** Error text that means a file could not be read. */
const READ_FAILED = /No such file|cannot access|can't open|cannot find|not found|does not exist/i;
/** Absolute or ~/ paths in a piece of text. */
const PATH_WORDS = /(?<![\w.\-/~$])(?:~(?=\/)|\/)[^\s'"`:;,()<>|&]+/g;

/** A redirect and its target (`>`, `>>`, `2>`, `&>`, `>|`). */
const REDIRECT = /[0-9&]?>>?\|?\s*\S+/g;
/** A `tee` and its arguments, up to the end of its command. */
const TEE = /(?<![\w.\-/])tee\b[^|;&<>\n]*/g;

/**
 * Path functions for judging what the sandbox sees. The OS sandbox exists only on Linux and macOS
 * (sandboxSupport), so its paths and the commands inside it are POSIX on every host: judging them with
 * the host's `path` would turn `/home/u/x` into `C:\\home\\u\\x` on Windows and match nothing (#317, class 4).
 */
const posix = path.posix;

/** A path the sandbox hid from a command (hiddenRead). */
export interface HiddenHit {
  path: string;
  /** The denied folder that covers it. */
  folder: string;
  /** Whether an error line named it; false when only the command did. */
  inError: boolean;
  /**
   * Whether the command itself names it, or a folder above it inside `folder` (after ~ and $HOME are
   * expanded). False means the path came only from text the command printed, such as a file, a web
   * page or a log, which the agent does not control.
   */
  named: boolean;
  /** What the command did with it: write for a redirect or tee target, read otherwise. */
  access: "read" | "write";
}

/**
 * Whether a failed command's "No such file" was the sandbox hiding a path, not a missing file (#264):
 * a path that a denied folder covers and no allowed read does. The path comes from the error lines
 * themselves when they name any, so a failure elsewhere is never blamed on a hidden path the command
 * only wrote to; only when they name none, the paths the command reads (redirect and tee targets
 * left out). Of several hidden paths, one the command names comes first (#296).
 */
export function hiddenRead(command: string, output: string, fs: { denyRead: string[]; allowRead: string[] }, home = os.homedir()): HiddenHit | undefined {
  const errors = output.split(LINE_BREAK).filter((l) => READ_FAILED.test(l));
  if (!errors.length) return undefined;
  const expand = (word: string) => posix.resolve(word.startsWith("~") ? posix.join(home, word.slice(1)) : word);
  // $HOME and ${HOME}, bare or in quotes, become `~/`, never the home path itself: a home with a space,
  // quote or other path-word break would lose the read. expand() joins the real home later. Plain text,
  // no quote tracking: it may over-match, which only alerts more (#321 tracks reading quoting properly).
  const cmd = command.replace(/"?\$(?:HOME(?!\w)|\{HOME\})"?\/?/g, "~/");
  const targets = [...(cmd.match(REDIRECT) ?? []), ...(cmd.match(TEE) ?? [])];
  const writes = targets.flatMap((t) => t.match(PATH_WORDS) ?? []).map(expand);
  const reads = (cmd.replace(REDIRECT, " ").replace(TEE, " ").match(PATH_WORDS) ?? []).map(expand);
  const inErrors = errors.flatMap((l) => l.match(PATH_WORDS) ?? []).map(expand);
  const inError = inErrors.length > 0;
  const under = (p: string, dir: string) => p === dir || p.startsWith(dir + posix.sep);
  const hits: HiddenHit[] = [];
  for (const p of inError ? inErrors : reads) {
    const folder = fs.denyRead.find((d) => under(p, d));
    if (!folder || fs.allowRead.some((a) => under(p, a))) continue;
    const names = (list: string[]) => list.some((c) => under(p, c) && under(c, folder));
    const read = names(reads);
    const write = !read && names(writes);
    hits.push({ path: p, folder, inError, named: read || write, access: write ? "write" : "read" });
  }
  return hits.find((h) => h.named) ?? hits[0];
}

/**
 * `folders` to give back to read inside a denied folder, without binding a read-only folder over one
 * the session writes. sandbox-runtime (0.0.83, linux-sandbox-utils pushReadDenyDirMounts) binds the
 * write paths back over a denied folder first and the read paths after, so a read path that holds a
 * write path would make it read-only (#403: the worktrees area over a worker's own place). Such a
 * folder is given back as its entries instead, down to the written folders, which come back
 * writable (and readable) on their own. An entry inside a deny nested in the folder (the agents'
 * cache folder in the worktrees area) is left out: that deny wins. A folder that holds no write
 * path is given back whole, as before, even inside a written folder, and so is one that cannot be
 * listed. The entries are listed when the plan is made, and every session's plan
 * is made again before its commands (SessionLife.refresh).
 */
export function readableAround(folders: string[], writes: string[], denyRead: string[]): string[] {
  const out: string[] = [];
  for (const top of folders) {
    const nested = denyRead.filter((d) => holds(top, d) && !holds(d, top));
    const walk = (f: string): void => {
      // A folder the session writes comes back on its own. One merely inside a written folder is still
      // given back: a deny may lie between them (an extraWrite of home holds the worker's socket in
      // the denied .orchid/run), and sandbox-runtime skips the read bind where a write was re-bound.
      if (writes.some((w) => holds(w, f) && holds(f, w)) || nested.some((d) => holds(d, f))) return;
      if (!writes.some((w) => holds(f, w))) {
        out.push(f);
        return;
      }
      let names: string[];
      try {
        names = readdirSync(f);
      } catch {
        return;
      }
      for (const n of names) walk(path.join(f, n));
    };
    walk(top);
  }
  return out;
}

/**
 * What one agent session owns: its sandbox writes only these (and the owner's extraWrite), and of
 * the daemon's sockets in `.orchid/run/` it reaches only its own.
 */
export interface SessionSandbox {
  /** Its place: a stream's clone, or the orchestrator's place. */
  place: string;
  /** The socket the daemon serves it on, bound to it (src/daemon/rpc.ts). */
  socket: string;
  /** Its own package caches (sessionCacheDir). */
  cache: string;
  /** Its own temp folder. */
  tmp: string;
}

/**
 * What the sandbox allows, for one project. Agents write only their own places (clones beside the
 * project, src/git/admin.ts), the temp folder and their caches: the main repository, its `.git`
 * included, is read-only to them, and so is Orchid's machine state. The orchestrator's cwd is its
 * own place, so Claude Code's always-writable cwd is not the main checkout. Of the daemon's sockets
 * each session reaches only its own: the shared socket for the orchestrator, or `session.socket`.
 * With `session`, the plan is that one session's: only its place, cache and temp folder are writable.
 */
export function sandboxPlan(input: PlanInput): SandboxPlan {
  const home = input.home ?? os.homedir();
  const session = input.session;
  const tmp = session?.tmp ?? input.tmp ?? os.tmpdir();
  const root = input.root;
  const cache = session?.cache ?? agentCacheDir(root);
  const env: Record<string, string> = { npm_config_cache: path.join(cache, "npm"), XDG_CACHE_HOME: cache, PIP_CACHE_DIR: path.join(cache, "pip"), YARN_CACHE_FOLDER: path.join(cache, "yarn"), PNPM_HOME: path.join(cache, "pnpm"), CARGO_HOME: path.join(cache, "cargo"), GOPATH: path.join(cache, "go"), ...(session ? { TMPDIR: tmp } : {}) };
  const support = input.support ?? sandboxSupport();
  const fix = installHelp(support);
  if (!support.supported) {
    if (input.config.required) {
      return {
        mode: "refused",
        env,
        mkdirs: [],
        reason: `${support.reason}, and agentSandbox.required is on, so Orchid starts no agents.`,
        fix: fix.length ? fix : (input.platform ?? process.platform) === "win32" ? WINDOWS_FIX : ["Run Orchid under WSL2 (Windows) or Linux, or set agentSandbox.required to false in orchid.config.json to run agents unsandboxed in restricted mode."],
      };
    }
    return { mode: "restricted", env, mkdirs: [cache], reason: `${support.reason}; agentSandbox.required is off, so agents run unsandboxed in restricted mode.`, fix };
  }
  const exists = input.exists ?? existsSync;
  const expand = (p: string) => expandHome(p, home);
  const wt = worktreesRoot(root);
  // Each place Orchid made, never the areas themselves: only Orchid creates places (a folder an
  // agent made at an area's top, or its .git, would be somewhere Orchid's git might run). The plan
  // is made again before every command, so a place made mid-session is writable from then on.
  const allPlaces = input.places ?? [...placesIn(root, "worktrees"), ...placesIn(root, "checks")];
  const places = session ? [session.place] : allPlaces;
  // A session's own place and cache only, whatever extraWrite covers: every other place and agent
  // cache stays read-only to it (denyWrite wins over allowWrite).
  const others = session ? [...allPlaces.filter((p) => p !== session.place), ...otherCaches(root, session.cache)] : [];
  const allowWrite = [...places, cache, tmp, ...input.config.extraWrite.map(expand)];
  // The whole main checkout (and its .git, .orchid with the ledger, mirrors and backup.git), and the
  // Claude Code files the orchestrator's session reads from its cwd.
  const place = orchestratorPlace(root);
  const planEnv = input.env ?? process.env;
  // What must stay reachable, so a secrets file beside it is denied by name, not its folder (#303).
  const reach = agentReach(root, allowWrite);
  // A worker's own place: the owner's local Claude Code files Orchid copied in (#265) stay its own,
  // while the project's tracked Claude Code files there are the worker's to change.
  const ownerFiles = session ? OWNER_SESSION_FILES.map((f) => path.join(session.place, f)) : [];
  const socketHost = input.socketHost ?? thisHost();
  // Workers' temp folders outside the agent cache (#498): the orchestrator writes none, a worker only its own.
  // Only roots that are there (prepareWorkerTmpRoots makes them before any session starts): a deny of a
  // missing path would leave bubblewrap's placeholder where a worker's start then makes the folder (#392).
  // input.socketHost as given: without one (production, and tests' own root) workerTmpRoots uses this host.
  const tmpRoots = workerTmpRoots(input.socketHost).filter((r) => exists(r));
  // A root that doesn't hold the session's own folder is denied whole, so a worker made there later is
  // covered too. In the root that holds its own (a deny there would make its own read-only too), each
  // other worker's folder is denied as found when the plan is made: on Linux the read deny hides any
  // made later as well; on macOS one made later is writable to a worker whose extraWrite holds the root.
  const ownRoot = session ? tmpRoots.find((r) => holds(r, session.tmp)) : undefined;
  const tmpDenies = session ? [...tmpRoots.filter((r) => r !== ownRoot), ...otherWorkerTmps(session.tmp, input.socketHost).filter((p) => ownRoot !== undefined && holds(ownRoot, p))] : tmpRoots;
  const denyWrite = [root, ...others, ...SESSION_FILES.map((f) => path.join(place, f)), ...ownerFiles, ...writeDeniedPaths(planEnv, home, reach, socketHost), ...tmpDenies];
  // Other projects next to this one stay unread: the folder that holds them is denied, and what this
  // session must reach in it is given back (allowRead below). Only a folder of projects inside the
  // home directory (~/Projects): never home itself, a folder above it, /tmp or /.
  const parent = path.dirname(root);
  const projectsFolder = holds(home, parent) && !holds(parent, home);
  const linux = (input.platform ?? process.platform) === "linux";
  // What the session must reach: the project, its two areas and everything it writes (its place,
  // cache and temp folder, the owner's extraWrite). An area deny (the folder of projects, a host
  // socket folder) is skipped only when one of these IS that folder: hiding it would hide what the
  // session must reach (on Linux sandbox-runtime binds a write path back over its own deny anyway).
  // One inside the deny is given back instead (#403: a worker's temp folder is always inside the
  // folder of projects). A deny inside a written folder is kept: bubblewrap mounts it after the write
  // binds, and Seatbelt's deny applies inside a write root (#408: /tmp/.X11-unix and the ssh-agent's
  // folder inside the system temp folder; the folder of projects inside an extraWrite of home).
  const mustReach = [root, wt, checksRoot(root), ...allowWrite];
  const keep = (deny: string) => !mustReach.some((p) => holds(p, deny) && holds(deny, p));
  const siblings = projectsFolder && keep(parent) ? [parent] : [];
  const sockets = linux ? socketDenies(planEnv).filter(keep) : [];
  // A socket whose folder was skipped above is denied as a file instead (an ssh-agent socket
  // directly in the temp folder, the session bus when /run/user/<uid> is an extraWrite).
  const socketFiles = linux ? [...new Set(socketFileDenies(planEnv))].filter((f) => !sockets.some((d) => holds(d, f))) : [];
  // Claude Code's own folder (transcripts of every session, settings) and the daemon's mirrors of
  // agents' clones. Orchid's machine state (the job queue, account readings, update requests) is in
  // credentialPaths, so the Read tool and the shell's name check refuse it too.
  const claude = claudeConfigDir(planEnv, home);
  const private_ = [...withTargets([...new Set([claudeConfigDir({}, home), claude])]), path.join(root, ".orchid", "mirrors"), path.join(root, ".orchid", "backup.git"), path.join(root, ".orchid", "staging")];
  // Every session, the orchestrator's included, reaches the daemon only through its own socket: every
  // folder a socket of this project may go in is hidden (socketFolders: .orchid/run/ and the per-user
  // socket folders, other projects' sockets too), the own socket aside (#304, #393). They come from the
  // list orchidSocketPath places sockets from, so a socket can't land outside them.
  // A worker's sandbox hides other agents' caches and temp folders too: the agents' cache folder is
  // hidden, and the session's own is written, so it comes back (and supervisor/sandboxing.ts gives it
  // back to read).
  const own = session?.socket ?? agentSocketPath(root, socketHost);
  const run = [...socketFolders(root, socketHost), ...(session ? [agentCacheDir(root)] : [])];
  const credentials = withTargets(credentialPaths(planEnv, home, reach));
  const ownerDenies = input.config.extraDenyRead.map(expand);
  // Every other socket of the owner's in the shared temp and runtime folders, and those the
  // environment names (#536): a tmux or screen server, a terminal's remote control. Its folder is
  // hidden, or the socket itself inside a folder the session writes (the orchestrator's temp folder).
  // Not what the session must reach, nor what a deny above already hides.
  // Claude Code's own temp folder (claude-<uid>, where a command's output and working directory are
  // kept) is written from inside the sandbox: a socket in it is hidden by itself, never the folder.
  // Every worker's temp folder in the per-user roots (other projects' too) is hidden as well, and the
  // scan leaves them to that deny: a worker's own comes back as written inside (#498).
  const others_ = [...credentials, ...private_, ...siblings, ...sockets, ...run, ...tmpRoots, ...ownerDenies];
  const owner = input.uid === undefined ? process.getuid?.() : input.uid ?? undefined;
  const socketPlaces = input.socketPlaces ?? sharedSocketPlaces(input.tmp ?? os.tmpdir());
  const ownerSockets = linux
    ? ownerSocketDenies({
        env: planEnv,
        uid: owner,
        places: socketPlaces,
        needed: [root, wt, checksRoot(root), ...places, cache, own, ...run, ...(input.orchidRoot ? [input.orchidRoot] : [])],
        writes: [...allowWrite, ...socketPlaces.map((p) => path.join(p, `claude-${owner}`))],
        hidden: others_,
      })
    : [];
  const fileDenies = socketFiles.filter((f) => !ownerSockets.some((d) => holds(d, f) && !holds(f, d)));
  const denyRead = [...credentials, ...private_, ...siblings, ...sockets, ...fileDenies, ...ownerSockets, ...run, ...tmpRoots, ...ownerDenies];
  // What the session writes inside a folder denied above is given back to read too: on Linux bubblewrap
  // binds a write path back over the deny's empty folder anyway, but macOS's Seatbelt profile reads
  // only allowRead back (sandbox-runtime's generateReadRules), so without it a file written there
  // could not be read back. Credentials and the owner's extraDenyRead are never given back, even
  // for a folder also in extraWrite (on macOS an allowRead equal to the deny would win over it).
  const areas = [...siblings, ...sockets, ...private_, ...tmpRoots];
  const writtenInside = allowWrite.filter((w) => areas.some((d) => holds(d, w) && !holds(w, d)) && ![...credentials, ...ownerDenies].some((d) => holds(d, w)));
  // Claude Code sources its shell snapshot from ~/.claude before each command.
  // Skills' and plugins' own folders, read-only, so a skill's bundled scripts run (#264).
  const readBack = [...(siblings.length ? [root, wt, checksRoot(root)] : []), ...(input.orchidRoot ? [input.orchidRoot] : []), path.join(claude, "shell-snapshots"), ...skillReadPaths(root, home, input.plugins, claude)];
  // The own socket is given back as itself, the one file, never its folder, and without looking at it:
  // not through readableAround, whose holds() resolves links (realpath), and not through `exists`.
  // On Windows it is a named pipe, and a file-system probe of a pipe (existsSync: an access and a stat;
  // realpath: an open) opens it as a client, taking one of the few pipe instances the daemon keeps
  // waiting. In production this code does not run on native Windows (sandboxSupport says unsupported,
  // so the plan returns above); the fake session runner reports a sandbox there, so Windows CI reached
  // it, and a few probes in a row made the pipe look gone (#304). Not probing keeps it safe should
  // Windows ever get a sandbox, and the guard (test/daemon/socket-path-guard.test.ts) holds it.
  const allowRead = [...readableAround(readBack, allowWrite, denyRead), ...writtenInside, own];
  const mkdirs = session ? [wt, checksRoot(root), cache, tmp] : [wt, checksRoot(root), cache].filter((d) => d !== tmp);
  return {
    mode: "sandboxed",
    env,
    mkdirs,
    fix: [],
    settings: {
      enabled: true,
      // The SDK's default for enabled: true is already true; set it so a change of default cannot run agents unsandboxed.
      failIfUnavailable: true,
      // False: every sandboxed command still goes through Orchid's canUseTool (judgeBash, the destructive and approval checks).
      autoAllowBashIfSandboxed: false,
      // False: Claude Code ignores dangerouslyDisableSandbox, so no allow rule can approve an unsandboxed retry.
      allowUnsandboxedCommands: false,
      excludedCommands: [],
      filesystem: { allowWrite: [...new Set(allowWrite)], denyWrite: [...new Set(denyWrite)], denyRead: [...new Set(denyRead)], allowRead: [...new Set(allowRead)].filter((p) => p === root || p === own || mkdirs.includes(p) || exists(p)) },
      network: {
        allowedDomains: [...new Set([...(input.config.allowedDomains ?? defaultDomains(root, exists, session?.place)), ...(input.hosts ?? [])])],
        strictAllowlist: true,
        allowLocalBinding: false,
        // The daemon's socket (a session's own, with `session`), through which agents' `orchid` commands run (src/daemon/rpc.ts). Honoured
        // on macOS; on Linux the list is ignored, so all Unix sockets are open and socketDenies and ownerSocketDenies hide the dangerous ones.
        allowUnixSockets: [own],
        allowAllUnixSockets: linux,
      },
    },
  };
}

/** The lasting label for agents running without the OS sandbox: Discord presence, the board, `orchid status`, doctor. */
export const UNSANDBOXED_BADGE = "Unsandboxed: restricted";

/** Where the ledger keeps the mode the current session runs in, for `orchid status`, Discord and doctor. */
export const MODE_SETTING = "sandbox.mode";

/** The lasting badge for status and Discord, or undefined when agents run sandboxed (or not at all). */
export function modeBadge(ledger: { getSetting(key: string): string | undefined }): string | undefined {
  return ledger.getSetting(MODE_SETTING) === "restricted" ? UNSANDBOXED_BADGE : undefined;
}
