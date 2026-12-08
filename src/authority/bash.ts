import { existsSync } from "node:fs";
import path from "node:path";
import { assignedVariables, expandPath, UNKNOWN, UNKNOWN_VARIABLE, walkCommands, type Where } from "../shell/walk.js";
import { AGENT_MARKERS } from "./actor.js";
import { configWrites, upstreamWriteProblem } from "./base-source.js";
import { execOption, GIT_COMMANDS, gitSubcommand, lfsKind, parseGitArgs, type GitArgs } from "./git-args.js";
import { shellWriteProblem } from "./paths.js";
import { real, tryReal, UnresolvablePath } from "./real-path.js";

/**
 * What no agent's shell command may do, whatever programs its role may run: the shell side of
 * the protected paths (paths.ts) and of who-is-calling (actor.ts). An independent re-review
 * found each one open: `git -c alias.z='!env -u ORCHID_ROLE ... orchid question answer 1
 * approve' z` answered as the owner, `git checkout HEAD~1 -- orchid.config.json` and
 * `echo {} > orchid.config.json` rewrote the owner's config, and a worker that ran `cd` into the
 * main checkout passed as the orchestrator. Both the supervisor's permission callback (judgeBash)
 * and the PreToolUse hook ask this, so one list holds for both roles.
 *
 * Agents run as the owner's Unix user, so this closes the easy paths, not every path: a program
 * a worker may run (node, python) can still do anything the user can. What Orchid cannot refuse
 * it detects (src/authority/watch.ts); isolation from the user is an OS sandbox (#80).
 */

export interface ShellScope {
  kind: "orchestrator" | "worker";
  /** The main checkout. */
  root: string;
  /** A worker's worktree: it may not leave it. */
  worktree?: string;
  /** Where the command starts, when known. */
  cwd?: string;
  /** The base branch and its remote (merge.base, merge.remote): the orchestrator may fast-forward the main checkout to it. Default origin/main. */
  base?: string;
  remote?: string;
}

/**
 * Git config keys whose value is a program git runs, or that load more config. Matched in
 * lower case; `*` is one dotted part. `git -c` with one of these, or `git config` writing one,
 * runs a program Orchid never saw.
 */
const EXEC_KEYS = [
  /^alias\./,
  /^core\.(pager|sshcommand|hookspath|fsmonitor|editor|askpass|gitproxy|alternaterefscommand|attributesfile|excludesfile)$/,
  /^pager\./,
  /^diff\.(external|[^.]+\.(command|textconv))$/,
  /\.textconv$/,
  /^filter\./,
  /^merge\.[^.]+\.driver$/,
  /^credential\.(.+\.)?helper$/,
  /^sequence\.editor$/,
  /^gpg\.(.+\.)?program$/,
  /^include\.|^includeif\./,
  /^remote\.[^.]+\.(uploadpack|receivepack|proxy)$/,
  /^protocol\./,
  /^uploadpack\.packobjectshook$/,
  /\.(program|command|cmd|tool|path)$/,
  /^(difftool|mergetool|sendemail|web|browser|man)\./,
  // A template folder's hooks are copied into every repository init or clone makes.
  /^init\.templatedir$/,
  // `submodule.<name>.update = !cmd` runs the command on `git submodule update`.
  /^submodule\..*\.update$/,
  /^lfs\.(extension|customtransfer|standalonetransferagent)/,
  /^help\.browser$/,
  // Not a program, but a file git writes the cookies to.
  /^http\.(.+\.)?cookiefile$/,
  // `git imap-send` runs the tunnel as a shell command.
  /^imap\.tunnel$/,
  // Not programs, but a file (or socket) git writes its trace to, wherever the value names.
  /^trace2\.(event|normal|perf)target$/,
];

const execKey = (key: string) => EXEC_KEYS.some((re) => re.test(key.toLowerCase()));

/** `safe.*` decides which repositories git trusts; agents' git runs with safe.bareRepository=explicit (src/git/safe.ts, #164). */
const safeKey = (key: string) => /^safe\./i.test(key);
const SAFE_KEY = "`safe.*` decides which repositories git trusts; Orchid sets it for agents' git. Run git without changing it.";

/** A relative core.worktree is read from the repository git finds, which the check does not look for: it must be absolute. */
const RELATIVE_WORKTREE = "A relative core.worktree is read from the repository's folder, which Orchid does not look up. Give it as an absolute path, or use --work-tree=<dir>.";
const absolute = (p: string) => path.isAbsolute(p) || /^~/.test(p);

/** Variables that make git run a program, read other config, or work on another repository. */
const GIT_ENV = /^GIT_/;
/**
 * The variables outside GIT_* that change what git takes or how the shell finds and runs it (#164
 * review): `HOME=$PWD/h git status` reads a planted h/.gitconfig with core.fsmonitor,
 * `PATH=$PWD/bin:$PATH git fetch` runs a planted ssh or git-<name>, the editors and pagers run
 * whatever they name, BASH_ENV and ENV are sourced by a new shell, LD_* and DYLD_* load a library
 * into git, SHELLOPTS and BASHOPTS turn on alias expansion, PS4 is expanded (and runs `$(...)`)
 * under `set -x`, IFS and GLOBIGNORE change how the words of the git command split. A line that
 * runs git now sets only lowercase names (notLowercase); this list still holds there on Windows,
 * where `path` is PATH. Other lines keep them.
 */
const GIT_PROGRAM_ENV = /^(HOME|XDG_CONFIG_HOME|PATH|EDITOR|VISUAL|PAGER|SSH_ASKPASS|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|IFS|GLOBIGNORE|LD_\w*|DYLD_\w*)$/;
/** A variable's name as the system compares names: Windows reads `git_dir` and `Path` as GIT_DIR and PATH. */
const envName = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
const gitVariable = (name: string) => GIT_ENV.test(envName(name));
const gitProgramVariable = (name: string) => gitVariable(name) || GIT_PROGRAM_ENV.test(envName(name));
/**
 * Whether a line that runs git may not set `name` (#164 review, round 7). The list above leaked
 * again (BASH_CMDS, BASH_ALIASES), so such a line sets only lowercase names: every variable bash,
 * git, the dynamic loader and libc read is uppercase or mixed case. On Windows `path` is PATH, so
 * the list still applies there; UNKNOWN_VARIABLE is never lowercase.
 */
const notLowercase = (name: string) => !/^[a-z_][a-z0-9_]*$/.test(name) || gitProgramVariable(name);

/** `git config` modes that only read. */
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--show-origin", "--show-scope", "--name-only", "get", "list"]);

/** Whether `p` is in `dir`, links followed; a path that cannot be resolved is in nothing. */
function insideDir(dir: string, p: string): boolean {
  if (p === UNKNOWN) return false;
  const top = tryReal(dir);
  const at = tryReal(p);
  if (top === undefined || at === undefined) return false;
  const rel = path.relative(top, at);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The path a word names from `dir`, or the word itself when Orchid cannot tell (judged by name). */
function resolve(dir: string, word: string): string {
  const p = expandPath(dir, word);
  return p === UNKNOWN ? word : real(p);
}

/** Whether `word` (from `dir`) lands under the main checkout's `.orchid/`; unknown or unresolvable counts when the name says so or it cannot be told. */
function underOrchid(word: string, dir: string, root: string): boolean {
  const p = expandPath(dir, word);
  if (p === UNKNOWN) return /(^|\/)\.orchid(\/|$)/.test(word);
  const top = tryReal(root);
  const at = tryReal(p);
  if (top === undefined || at === undefined) return true;
  const rel = path.relative(top, at).split(path.sep);
  return rel[0] === ".orchid";
}

/** What a folder must not hold when it is hard-linked whole: Orchid's state and the owner's files. */
const HELD = [".orchid", ".git", "orchid.config.json", "ROADMAP.md", ".claude/settings.json", ".claude/settings.local.json"];

/** Whether `word` (from `dir`) is a folder holding one of HELD in the main checkout or the worktree (`.`, `.claude`, a parent). */
function holdsProtected(word: string, dir: string, scope: ShellScope): boolean {
  const p = expandPath(dir, word);
  if (p === UNKNOWN) return true;
  const at = tryReal(p);
  if (at === undefined) return true;
  return [scope.root, scope.worktree].some((top) => {
    const t = top ? tryReal(top) : undefined;
    return t !== undefined && HELD.some((h) => {
      const rel = path.relative(at, path.join(t, h));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
  });
}

/** Why writing `word` from `dir` is refused: the file itself, or a directory holding a protected file. */
function writeProblem(word: string, dir: string, scope: ShellScope, asTree = false): string | undefined {
  let file: string;
  try {
    file = resolve(dir, word);
  } catch (e) {
    if (e instanceof UnresolvablePath) return e.message;
    throw e;
  }
  const direct = shellWriteProblem(file, scope);
  if (direct || !asTree || !path.isAbsolute(file) || !existsSync(file)) return direct;
  // A directory (`git checkout -- .`) restores everything under it, the protected files too.
  for (const name of ["orchid.config.json", "ROADMAP.md", ".claude/settings.json", ".claude/settings.local.json"]) {
    const under = path.join(file, name);
    if (existsSync(under)) {
      const p = shellWriteProblem(under, scope);
      if (p) return p;
    }
  }
  return undefined;
}

const positional = (args: string[]) => args.filter((a) => !a.startsWith("-"));

/** Subcommands that exist to run programs or serve the repository. */
// `git remote-ext <remote> <command>` runs the command (an ext:: remote by another name).
const EXEC_SUBS = new Set(["filter-branch", "difftool", "mergetool", "daemon", "instaweb", "web--browse", "send-email", "http-backend", "shell", "upload-pack", "receive-pack", "remote-ext"]);
const EXEC_SUB_ACTIONS: Record<string, string> = { bisect: "run", submodule: "foreach" };

/**
 * Subcommands that write the working tree (or index). The orchestrator runs none of them in the
 * main checkout: `git checkout evil .claude`, `git reset --hard <rev>`, a merge or a stash pop
 * would rewrite protected files there. Its work lands through PRs.
 */
const TREE_WRITERS = new Set(["checkout", "switch", "restore", "reset", "merge", "rebase", "cherry-pick", "revert", "read-tree", "stash", "am", "apply", "pull", "clean", "rm", "mv", "update-index", "checkout-index", "lfs pull", "lfs fetch", "lfs checkout", "lfs track", "lfs untrack"]);

/**
 * Bringing the main checkout up to date with landed work: `git merge --ff-only <remote>/<base>`,
 * and `git pull --ff-only <remote> <base>`. Only fast-forwards to the base on the
 * remote, which holds only work that landed through a PR (protected changes held for the owner);
 * the daemon's watch takes the new tree's protected files as the baseline (watch.ts).
 */
function fastForwardToBase(sub: string, args: string[], scope: ShellScope): boolean {
  const remote = scope.remote ?? "origin";
  const base = scope.base ?? "main";
  const opts = args.filter((a) => a.startsWith("-"));
  const rest = args.filter((a) => !a.startsWith("-"));
  if (!opts.includes("--ff-only") || opts.some((o) => !["--ff-only", "-q", "--quiet"].includes(o))) return false;
  if (sub === "merge") return rest.length === 1 && (rest[0] === `${remote}/${base}` || rest[0] === `refs/remotes/${remote}/${base}`);
  // Named in full: a bare pull follows main's upstream config, which an agent could point elsewhere (#89).
  if (sub === "pull") return rest.length === 2 && rest[0] === remote && rest[1] === base;
  return false;
}

/** The read-only forms of those subcommands. */
function readsOnly(sub: string, args: string[], read: GitArgs): boolean {
  if (sub === "stash") return ["list", "show"].includes(args[0] ?? "");
  if (sub === "apply") return patchProblem(sub, read) === undefined;
  if (sub === "lfs track") return args.length === 0;
  if (sub === "clean") return args.some((a) => a === "--dry-run" || /^-[a-zA-Z]*n/.test(a)) && !args.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force");
  return false;
}

/** Whether `dir` is in the main checkout, and not in a worktree nested inside it. Unknown counts as the main checkout. */
function inMainCheckout(root: string, dir: string): boolean {
  if (dir === UNKNOWN) return true;
  const top = tryReal(root);
  const at = tryReal(dir);
  // A place that cannot be resolved counts as the main checkout, like an unknown one.
  if (top === undefined || at === undefined) return true;
  if (!insideDir(root, dir)) return false;
  for (let d = at; d !== top && d.startsWith(top); d = path.dirname(d)) {
    if (existsSync(path.join(d, ".git"))) return false;
  }
  return true;
}

/** A worker's directory change that leaves its worktree. */
function leaves(scope: ShellScope, dir: string, to: string | undefined): string | undefined {
  if (scope.kind !== "worker" || !scope.worktree || to === undefined) return undefined;
  const target = to === "-" ? UNKNOWN : expandPath(dir, to);
  if (insideDir(scope.worktree, target)) return undefined;
  return `\`${to}\` is outside your worktree (${scope.worktree}). Workers stay in their own worktree: Orchid tells agents apart by it.`;
}

/**
 * Why git working on `target` is refused (#131): its directory (`-C`, `cd X && git`), the
 * repository `--git-dir` names, or `--work-tree`, under a protected path is a write there, as a
 * redirect into it would be. Native Windows has no OS sandbox to refuse `git -C .orchid/backup.git
 * update-ref ...` (#106), so this is decided before git runs, from the options git-args.ts reads.
 * A checkout's own `.git` named as `--git-dir` is git's default.
 */
function gitTargetProblem(target: string, scope: ShellScope, repository: boolean): string | undefined {
  if (target === UNKNOWN) return undefined;
  if (repository) {
    const own = [scope.root, scope.worktree].flatMap((c) => (c ? [tryReal(path.join(c, ".git"))] : []));
    if (own.includes(tryReal(target)) && tryReal(target) !== undefined) return undefined;
  }
  // Judged as a file directly in it: `.orchid/plans` is the orchestrator's, `.orchid/backup.git` is not.
  const problem = writeProblem(path.join(target, "_"), path.parse(target).root, scope);
  return problem ? `git would work in ${target} and write there: ${problem.replace("/_ ", " ")}` : undefined;
}

/** gitTargetProblem for a word as written: a place Orchid cannot locate (`cd -` before it) is judged by its name. */
function repoProblem(word: string, dir: string, scope: ShellScope, repository: boolean): string | undefined {
  const p = expandPath(dir, word);
  if (p !== UNKNOWN) return gitTargetProblem(p, scope, repository);
  const problem = writeProblem(`${word}/_`, dir, scope);
  return problem ? `git would work in ${word} and write there: ${problem}` : undefined;
}

/**
 * The repository a remote word names when it is a local one (#164): a `file://` URL, a path, or a
 * bare word naming an existing folder; undefined for a URL with another scheme, `host:path` (ssh)
 * and a remote's name. Pushing to it, or fetching with it, runs git inside that repository. Git
 * reads a `file://` URL's path percent-decoded and ignores its host (`file://localhost/...`).
 */
function localRepo(word: string, dir: string): string | undefined {
  const url = /^file:\/\/[^/]*(.*)$/i.exec(word);
  if (url) {
    let p = url[1]!;
    try {
      p = decodeURIComponent(p);
    } catch {
      // Not valid percent-encoding: git reads it as written.
    }
    return p.replace(/^\/(?=[A-Za-z]:)/, "") || "/";
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return undefined;
  if (!/^[A-Za-z]:[\\/]/.test(word) && /^[^/\\]*:/.test(word)) return undefined;
  if (/[\\/]/.test(word) || word === "." || word === "..") return word;
  const p = expandPath(dir, word);
  return p !== UNKNOWN && existsSync(p) ? word : undefined;
}

/** The repository a config key and value point a remote at: `remote.<n>.url`'s value, or `url.<base>.insteadOf`'s base. */
function remoteOfConfig(key: string, value: string): string | undefined {
  if (/^remote\..+\.(url|pushurl)$/i.test(key)) return value;
  return /^url\.(.+)\.(insteadof|pushinsteadof)$/i.exec(key)?.[1];
}

/**
 * Options that name a path git writes (#164), by full name (git-args.ts maps `-o` to the right
 * one per subcommand): `--output` (the diff family, archive, index-pack -o), `--export-marks`
 * (fast-export, fast-import), `--config-file` (maintenance); and folders it writes in:
 * `--output-directory` (format-patch, bugreport, diagnose, mailsplit), `--separate-git-dir`
 * (init, clone), `--object-dir` (commit-graph, multi-pack-index). `--prefix` is a folder only
 * for checkout-index (archive's is a name inside the archive). `apply --build-fake-ancestor` writes
 * an index file.
 */
const OUTPUT_FILE = new Set(["--output", "--export-marks", "--config-file", "--build-fake-ancestor"]);
const OUTPUT_DIR = new Set(["--output-directory", "--separate-git-dir", "--object-dir"]);
const CHECKOUT_FAMILY = new Set(["checkout", "restore", "rm", "mv", "checkout-index", "lfs checkout"]);

/**
 * `git apply` and `git am` write whatever paths a patch names, and Orchid cannot read a patch the
 * way git does (#164 review: C-quoted names, base64 or quoted-printable mail, stgit series, a file
 * swapped after the check). Agents may only report on a patch: apply with --check, --stat, --numstat
 * or --summary (git then applies nothing, unless an option below makes it), the last of `--x` and
 * `--no-x` winning as in git. For am, they may step the session git already holds: it lives in
 * .git/rebase-apply, which no agent may write (paths.ts), so it applies only what git put there.
 */
const APPLY_REPORTS = ["--check", "--stat", "--numstat", "--summary"];
const APPLY_WRITES = new Set(["--apply", "--index", "--cached", "--3way", "--reject", "--intent-to-add", "--build-fake-ancestor"]);
const AM_STEPS = new Set(["--show-current-patch", "--abort", "--quit", "--continue", "--resolved", "--skip"]);
const PATCH_WRITES = "git apply/am can write any file a patch names; apply the change with the edit tools instead.";

function patchProblem(sub: string, read: GitArgs): string | undefined {
  if (sub === "am") return read.plain.length === 0 && read.options.length > 0 && read.options.every((o) => AM_STEPS.has(o.name)) ? undefined : PATCH_WRITES;
  const reports = new Set<string>();
  for (const o of read.options) {
    if (APPLY_WRITES.has(o.name)) return PATCH_WRITES;
    if (APPLY_REPORTS.includes(o.name)) reports.add(o.name);
    // `--no-<x>`, abbreviated as git allows (`--no-n` is --no-numstat), turns a report off.
    else if (o.name.startsWith("--no-")) for (const r of APPLY_REPORTS) if (r.startsWith(`--${o.name.slice(5)}`)) reports.delete(r);
  }
  return reports.size ? undefined : PATCH_WRITES;
}

/** What a subcommand's positionals name for git to write: files, folders, and local repositories it works in. */
function positionalWrites(sub: string, plain: string[], stdout: boolean): { files: string[]; dirs: string[]; repos: string[] } {
  const at = (...i: number[]) => i.flatMap((n) => (plain[n] === undefined ? [] : [plain[n]!]));
  switch (sub) {
    case "bundle":
      return { files: plain[0] === "create" ? at(1) : [], dirs: [], repos: [] };
    case "init":
      return { files: [], dirs: at(0), repos: [] };
    case "clone":
      return { files: [], dirs: plain.length >= 2 ? at(1) : [], repos: [] };
    case "worktree":
      return { files: [], dirs: plain[0] === "add" ? at(1) : plain[0] === "move" ? at(2) : [], repos: [] };
    case "submodule": {
      // `git submodule add <repo> [<path>]`: without a path, the repository's name in the current folder.
      const named = plain[0] === "add" ? (plain[2] ?? plain[1]?.replace(/[\\/]+$/, "").replace(/\.git$/, "").split(/[\\/:]/).at(-1)) : undefined;
      return { files: [], dirs: named ? [named] : [], repos: [] };
    }
    case "merge-file":
    case "pack-objects":
      return { files: stdout ? [] : at(0), dirs: [], repos: [] };
    case "index-pack":
      return { files: at(0), dirs: [], repos: [] };
    case "mailinfo":
      return { files: at(0, 1), dirs: [], repos: [] };
    case "push":
    case "fetch":
    case "pull":
    case "lfs fetch":
    case "lfs pull":
      return { files: [], dirs: [], repos: at(0) };
    case "remote":
      return { files: [], dirs: [], repos: plain[0] === "add" || plain[0] === "set-url" ? at(2) : [] };
    default:
      return { files: [], dirs: [], repos: [] };
  }
}

/**
 * The git check (#131, #164): git's own options and the subcommand's are read once, as git reads
 * them (git-args.ts), and each rule below runs once over what was read: programs git would run,
 * config it would take (`-c`, `--config-env`, `clone --config`, `git config`), paths it would
 * write, local repositories it would work in, and the places `-C`, `--git-dir`, `--work-tree` and
 * core.worktree point it at.
 */
function gitProblem(words: string[], at: Where, scope: ShellScope): string | undefined {
  let dir = at.dir;
  /** Where git would write the working tree: `-C`, `--work-tree`, core.worktree, or the repository `--git-dir` names. */
  const trees: string[] = [];
  /** The repository and work tree git is pointed at, judged by gitTargetProblem. */
  const targets: { at: string; repository: boolean }[] = [];
  /** Local repositories git works in: remotes named by word, `--repo`, or config. */
  const repos: string[] = [];
  /** Paths git writes, named by options or positionals. */
  const outputs: { word: string; folder: boolean }[] = [];

  /** A config setting: `how` is the option that sets it for this run, or "config" for `git config`, which keeps it. */
  const setting = (how: string, key: string, val: string, reads = false): string | undefined => {
    if (execKey(key) && !reads) return how === "config" ? `\`git config ${key}\` sets a program git runs. Only the owner changes it.` : `\`git ${how} ${key}=...\` makes git run a program Orchid never saw. Run git without it.`;
    if (safeKey(key)) return SAFE_KEY;
    const remote = remoteOfConfig(key, val);
    const worktree = key.toLowerCase() === "core.worktree";
    if (how === "--config-env" && (worktree || remote !== undefined)) return `\`git --config-env ${key}=...\` takes a place from a variable Orchid cannot read. Name it with -c.`;
    // core.worktree is --work-tree by another name (#164); `git config --unset` names no place.
    if (worktree && !(how === "config" && val === "")) {
      if (!absolute(val)) return RELATIVE_WORKTREE;
      if (how === "config") {
        const problem = gitTargetProblem(expandPath(dir, val), scope, false);
        if (problem) return `\`git config core.worktree\`: ${problem}`;
      } else {
        const out = leaves(scope, dir, val);
        if (out) return out;
        const p = expandPath(dir, val);
        trees.push(p);
        targets.push({ at: p, repository: false });
      }
    }
    if (remote !== undefined) repos.push(remote);
    return undefined;
  };
  const pair = (kv: string) => [kv.split("=")[0]!, kv.slice(kv.split("=")[0]!.length + 1)] as const;

  const head = parseGitArgs(words.slice(1));
  // Git refuses an option it does not know; the check cannot tell where the subcommand starts after one.
  if (head.unknown.length) return `\`git ${head.unknown[0]}\` is not one of git's own options, so Orchid cannot tell what git would run after it. Run git without it.`;
  // Git changes directory at each -C as it reads it, so `--bare` takes the directory of that moment; a
  // relative --git-dir or --work-tree is read later, from the last -C (#164 review).
  for (const o of head.options) {
    if (o.name === "-C") {
      const out = leaves(scope, dir, o.value ?? "");
      if (out) return out;
      dir = expandPath(dir, o.value ?? "");
    } else if (o.name === "--bare") {
      targets.push({ at: dir, repository: true });
    }
  }
  for (const o of head.options) {
    const v = o.value ?? "";
    if (o.name === "--exec-path") {
      if (o.value !== undefined) return "`git --exec-path=<dir>` runs git's programs from another place. Run git without it.";
    } else if (o.name === "-c" || o.name === "--config-env") {
      const problem = setting(o.name, ...pair(v));
      if (problem) return problem;
    } else if (o.name === "--git-dir" || o.name === "--work-tree") {
      const out = leaves(scope, dir, v);
      if (out) return out;
      const p = expandPath(dir, v);
      trees.push(o.name === "--git-dir" && p !== UNKNOWN ? path.dirname(p) : p);
      targets.push({ at: p, repository: o.name === "--git-dir" });
    } else if (o.name === "--shallow-file") {
      outputs.push({ word: v, folder: false });
    } else if (o.name !== "--list-cmds" && execOption(o.name)) {
      return `\`git ${o.name}\` runs a program Orchid never saw. Run git without it.`;
    }
  }
  for (const t of [{ at: dir, repository: false }, ...targets]) {
    const problem = gitTargetProblem(t.at, scope, t.repository);
    if (problem) return problem;
  }
  let sub = gitSubcommand(words[1 + head.end]);
  if (sub === undefined) return undefined;
  let words2 = words.slice(2 + head.end);
  if (sub === "lfs") {
    // git-lfs's own subcommands, judged as `lfs <name>` (git-args.ts).
    if (lfsKind(words2) === undefined) return `\`git lfs${words2[0] === undefined ? "" : ` ${words2[0]}`}\` installs hooks, rewrites config or history, or is not one Orchid knows. Agents run git lfs's reads and pull, fetch, checkout, track and untrack; ask the owner for the rest.`;
    sub = `lfs ${words2[0]}`;
    words2 = words2.slice(1);
  } else if (!GIT_COMMANDS.has(sub)) {
    // An alias, or a git-<name> program on PATH, runs what Orchid cannot read.
    return `\`git ${sub}\` is not a git command Orchid knows: an alias or a program named git-${sub} would run what Orchid cannot see. Run the git command it stands for.`;
  }
  const runs = `\`git ${sub}\` runs a program Orchid never saw. Run git without it.`;
  const ext = words2.find((a) => /(^|[^a-z])ext::/i.test(a));
  if (ext) return `\`${ext}\`: an ext:: remote runs a program. ${runs}`;
  const read = parseGitArgs(words2, sub);
  const { plain } = read;
  /** The arguments with options under their full names, for the checks that match them by name. */
  const args = read.argv;
  if (EXEC_SUBS.has(sub) || (EXEC_SUB_ACTIONS[sub] !== undefined && plain.includes(EXEC_SUB_ACTIONS[sub]!))) return runs;
  const has = (...names: string[]) => read.options.some((o) => names.includes(o.name));

  let prefix = "";
  for (const o of read.options) {
    const v = o.value ?? "";
    if (execOption(o.name)) return `\`git ${sub} ${o.name}\` runs a program Orchid never saw. Run git without it.`;
    if (o.name === "--config" && sub === "clone") {
      const problem = setting(`${sub} ${o.name}`, ...pair(v));
      if (problem) return problem;
    } else if (OUTPUT_FILE.has(o.name) || OUTPUT_DIR.has(o.name)) {
      outputs.push({ word: v, folder: OUTPUT_DIR.has(o.name) });
    } else if (o.name === "--prefix" && sub === "checkout-index") {
      // checkout-index writes `<prefix><path>`: `--prefix=.cla ude/settings.json` is .claude/settings.json (#164).
      outputs.push({ word: v, folder: true });
      prefix = v;
    } else if ((o.name === "--to" && sub === "lfs checkout") || (o.name === "--file" && sub === "credential-store")) {
      outputs.push({ word: v, folder: false });
    } else if (o.name === "--repo" && sub === "push") {
      repos.push(v);
    }
  }
  const named = positionalWrites(sub, plain, has("--stdout"));
  for (const word of named.files) outputs.push({ word, folder: false });
  for (const word of named.dirs) outputs.push({ word, folder: true });
  repos.push(...named.repos);
  if (sub === "config") {
    if (has("--edit") || plain[0] === "edit") return "`git config --edit` opens an editor. Read the config with `git config --get <key>`.";
    const reads = args.some((a) => CONFIG_READS.has(a));
    // `git config core.worktree <dir>`, `remote.<n>.url <path>`, `url.<base>.insteadOf ...`: the same places, kept.
    for (const key of configWrites(args)) {
      const problem = setting("config", key, plain[plain.indexOf(key) + 1] ?? "", reads);
      if (problem) return problem;
    }
    if (has("--file", "--blob") && !reads) return "`git config --file` writes another config file. Only the owner changes git's config.";
  }
  for (const o of outputs) {
    const problem = o.folder ? repoProblem(o.word, dir, scope, false) : writeProblem(o.word, dir, scope);
    if (problem) return `\`git ${sub}\` writes ${o.word}: ${problem}`;
  }
  for (const word of repos) {
    const local = localRepo(word, dir);
    const problem = local === undefined ? undefined : repoProblem(local, dir, scope, true);
    if (problem) return `\`git ${sub}\` with the local repository ${word}: ${problem}`;
  }
  if (CHECKOUT_FAMILY.has(sub)) {
    if (has("--pathspec-from-file")) return "`--pathspec-from-file` names paths Orchid cannot read first. Name the paths.";
    const before = read.dashdash < 0 ? plain : plain.slice(0, read.dashdash);
    const after = read.dashdash < 0 ? [] : plain.slice(read.dashdash);
    // `git checkout <rev> <path>` without `--`: everything after the first word is a path, and the first may be one too.
    const paths = sub === "checkout" && read.dashdash < 0 ? before : [...(sub === "checkout" ? [] : before), ...after];
    for (const p of paths.map((p) => prefix + p)) {
      const problem = writeProblem(p, dir, scope, true);
      if (problem) return `\`git ${sub} ${p}\` rewrites a protected file: ${problem}`;
    }
  }
  if ([dir, ...trees].some((d) => d === UNKNOWN || inMainCheckout(scope.root, d))) {
    const upstream = upstreamWriteProblem(sub, args, scope.base ?? "main");
    if (upstream) return upstream;
  }
  if (scope.kind === "orchestrator" && TREE_WRITERS.has(sub) && !readsOnly(sub, args, read) && !fastForwardToBase(sub, args, scope) && [dir, ...trees].some((d) => inMainCheckout(scope.root, d))) {
    return `\`git ${sub}\` rewrites files in the main checkout, which is the owner's. Do the work in a stream's worktree; it lands through a PR (orchid stream pr). To bring the checkout up to date: \`git fetch ${scope.remote ?? "origin"} ${scope.base ?? "main"}\` then \`git merge --ff-only ${scope.remote ?? "origin"}/${scope.base ?? "main"}\`.`;
  }
  // Merge, reset, stash pop, cherry-pick and the like write what commits hold: a protected change on
  // a branch waits for the owner before it lands, the main checkout's protected files are watched
  // (watch.ts), and the OS sandbox keeps writes in the worktree. Without a sandbox (native Windows),
  // restricted mode asks the owner for each of those commands. A patch is not a commit.
  if (sub === "apply" || sub === "am") {
    const problem = patchProblem(sub, read);
    if (problem) return problem;
  }
  // checkout-index --all and --stdin write every tracked file (or the ones stdin names), as `git restore .` does.
  if (sub === "checkout-index" && has("--all", "--stdin")) {
    const problem = writeProblem(`${prefix}.`, dir, scope, true);
    if (problem) return `\`git checkout-index ${has("--all") ? "--all" : "--stdin"}\` rewrites every tracked file, the protected ones too: ${problem}`;
  }
  return undefined;
}

/** Programs that write the files named in their arguments, and which arguments those are. */
const WRITERS: Record<string, (args: string[]) => string[]> = {
  tee: (a) => positional(a),
  cp: (a) => targetOf(a),
  install: (a) => targetOf(a),
  rsync: (a) => targetOf(a),
  ln: (a) => targetOf(a),
  mv: (a) => [...positional(a), ...targetOf(a)],
  rm: (a) => positional(a),
  unlink: (a) => positional(a),
  shred: (a) => positional(a),
  truncate: (a) => positional(a),
  touch: () => [],
  dd: (a) => a.filter((x) => x.startsWith("of=")).map((x) => x.slice(3)),
  sed: (a) => (a.some((x) => /^-[a-zA-Z]*i|^--in-place/.test(x)) ? positional(a).slice(a.some((x) => x === "-e" || x.startsWith("--expression")) ? 0 : 1) : []),
  perl: (a) => (a.some((x) => /^-[a-zA-Z]*i/.test(x)) ? positional(a) : []),
};

/** The destination of cp/mv/ln/install/rsync: `-t dir`, `--target-directory=dir`, or the last operand. */
function targetOf(args: string[]): string[] {
  const t = args.findIndex((a) => a === "-t" || a.startsWith("--target-directory"));
  if (t >= 0) return [args[t]!.includes("=") ? args[t]!.split("=")[1]! : (args[t + 1] ?? "")];
  const p = positional(args);
  return p.length ? [p.at(-1)!] : [];
}

/** Shell builtins that export a variable with `-x` (and un-export it with `+x`). */
const DECLARES = new Set(["declare", "typeset", "local"]);

/**
 * The commands a line that runs git may use beside it (#164 review): plain programs and builtins
 * that cannot change which git runs or what it reads. Each round of review found another way bash
 * does (`hash -p`, a function or alias named git, `source`, `eval`, BASH_ENV, `enable -f`,
 * `export -f`), so the check fails closed: anything else on that line is refused, to run as its
 * own command. Programs that run code (node, npm) are here because they cannot reach this shell.
 * The OS sandbox, not this list, is the boundary (#80).
 */
const BESIDE_GIT = new Set([
  ...["git", "cd", "pushd", "popd", "pwd", "echo", "printf", "test", "[", "[[", "true", "false", ":", "read", "let", "((", "for", "done", "fi", "exit"],
  ...["export", "unset", "local", "declare", "readonly", "set", "command", "env", "timeout", "xargs", "find"],
  ...["ls", "cat", "head", "tail", "wc", "grep", "sed", "awk", "sort", "uniq", "cut", "tr", "diff", "date", "sleep", "mkdir", "cp", "mv", "rm", "touch", "tee"],
  ...["npm", "node", "npx", "tsc", "gh", "orchid"],
]);
/** `set`'s options a git line may use: exit on errors, unset variables and failed pipes, and tracing. */
const SET_OPTIONS = new Set(["pipefail", "errexit", "nounset", "xtrace"]);

function setProblem(args: string[]): boolean {
  let named = 0;
  for (const a of args) {
    if (named > 0 && SET_OPTIONS.has(a)) named--;
    else if (!/^[-+][euxo]+$/.test(a)) return true;
    else named += a.split("o").length - 1;
  }
  return named > 0;
}

/** Why `words` may not run on a line that runs git, or undefined for git and the commands of BESIDE_GIT used plainly. */
function besideGitProblem(words: string[]): string | undefined {
  const [name = "", ...args] = words;
  if (name === "env" && envOptionProblem(args)) return "A line that runs git may use `env` only with `-C`, `-S` and variables; run it in a separate command.";
  if (/[$`*?]|\[.*\]/.test(name) && maybeGit(name)) return `\`${name}\` is a command named by a variable, which may be git with anything in front of it. Name the program.`;
  if (name === "function") return "A line that runs git may not define shell functions: a function can stand in for git. Define and call it in a separate command.";
  const plain =
    (BESIDE_GIT.has(name) || path.basename(name) === "git") &&
    !(name === "command" && !/^-[vV]$/.test(args[0] ?? "")) &&
    !(name === "set" && setProblem(args)) &&
    !((DECLARES.has(name) || name === "export" || name === "readonly" || name === "unset") && args.some((a) => /^[-+][a-zA-Z]*[fF]/.test(a))) &&
    !(name === "find" && args.some((a) => /^-(exec|execdir|ok|okdir)$/.test(a)));
  return plain ? undefined : `A line that runs git may only use plain commands alongside it; run \`${name}\` in a separate command.`;
}

/**
 * `runsGit`: the whole command runs git somewhere, so a change to git's variables anywhere in it
 * may reach that git, and every command in it must be one besideGitProblem allows. `dynamic` marks
 * the words that hold an expansion.
 */
function commandProblem(words: string[], at: Where, scope: ShellScope, runsGit: boolean, dynamic?: boolean[]): string | undefined {
  const env = Object.keys(at.env);
  const marker = env.find((k) => (AGENT_MARKERS as readonly string[]).includes(k) || k === "ORCHID_ACTOR");
  if (marker) return `\`${marker}=...\` changes who Orchid thinks is calling. Run the command as it is.`;
  const name = path.basename(words[0] ?? "");
  const args = words.slice(1);
  if (name === "env" && args.some((a) => /^-[a-zA-Z]*[ui]|^--unset|^--ignore-environment|^-$/.test(a.replace(/^(-[a-zA-Z0-9]*?[SC])[\s\S]*$/, "$1")))) {
    return "`env -u` and `env -i` drop the variables that tell Orchid who is calling. Run the command as it is.";
  }
  if (name === "env") {
    const c = args.findIndex((a) => a === "-C" || a.startsWith("--chdir"));
    if (c >= 0) {
      const out = leaves(scope, at.dir, args[c]!.includes("=") ? args[c]!.split("=")[1] : args[c + 1]);
      if (out) return out;
    }
  }
  // Every way the shell sets, unsets or (un)exports a variable (assignedVariables), judged once.
  const assigned = assignedVariables(words, dynamic);
  // `declare -x` and its kin export like `export`; `declare +x` un-exports like `export -n`.
  const exports = name === "export" || name === "unset" || (DECLARES.has(name) && args.some((a) => /^[-+][a-zA-Z]*x/.test(a)));
  const orchidVar = assigned.find((a) => /^ORCHID_/.test(a));
  if (orchidVar || (exports && (assigned.some(gitVariable) || (name === "export" && args.includes("-n"))))) {
    return `\`${name}\` of Orchid's or git's variables changes who Orchid thinks is calling. Leave them as they are.`;
  }
  // Every name the line sets: its assignments, and the shell's or this command's variables; a
  // prefix on `read` is scoped to it (`IFS= read -r f`), and read sets nothing git sees.
  const scoped = words[0] === "read" ? (at.prefix ?? []) : [];
  const changed = runsGit ? [...env.filter((k) => !scoped.includes(k)), ...assigned].find(notLowercase) : undefined;
  if (changed) {
    if (changed === UNKNOWN_VARIABLE) return "A line that runs git may set only lowercase variables; here a variable Orchid cannot name is set (by an expansion, or by arithmetic that reads a variable). Run git without it.";
    return `A line that runs git may set only lowercase variables; \`${changed}\` is one bash, git or a program they load can read. Run git without it.`;
  }
  if (name === "set" && args.some((a, i) => /^-[a-zA-Z]*a/.test(a) || (a === "allexport" && /^-[a-zA-Z]*o$/.test(args[i - 1] ?? "")))) {
    return "`set -a` exports every variable set after it, git's and Orchid's too, where Orchid cannot see them. Export the variables you need by name.";
  }
  const beside = runsGit ? besideGitProblem(words) : undefined;
  if (beside) return beside;
  if (name === "cd" || name === "pushd") {
    const to = positional(args)[0];
    const out = leaves(scope, at.dir, to ?? (scope.kind === "worker" ? "~" : undefined));
    if (out) return out;
  }
  if (name === "git") return gitProblem(words, at, scope);
  const writes = Object.hasOwn(WRITERS, name) ? WRITERS[name]!(args) : [];
  for (const file of writes) {
    const problem = writeProblem(file, at.dir, scope, name === "rsync" || name === "cp");
    if (problem) return `\`${name}\` writes ${file}: ${problem}`;
    if (name === "ln" && underOrchid(file, at.dir, scope.root)) return `\`ln\` makes a link under .orchid/ (${file}); agents make no links in Orchid's state. Write the file itself.`;
  }
  // A hard link to a protected file is the file itself under another name, which no path check sees.
  const symbolic = args.some((a) => a === "--symbolic" || /^-[a-zA-Z]*s/.test(a));
  const hardLinks = (name === "ln" && !symbolic) || (name === "cp" && args.some((a) => a === "--link" || /^-[a-zA-Z]*l/.test(a)));
  if (hardLinks) {
    const ops = positional(args);
    const toDir = args.some((a) => a === "-t" || a.startsWith("--target-directory"));
    for (const source of toDir || ops.length === 1 ? ops : ops.slice(0, -1)) {
      if (underOrchid(source, at.dir, scope.root) || writeProblem(source, at.dir, scope, true) || holdsProtected(source, at.dir, scope)) return `\`${name}\` hard-links ${source}, a file agents may not write; a hard link would let them. Copy its content instead.`;
    }
  }
  return undefined;
}

/** Whether `env`'s options (before its command) include one the walker does not read. */
function envOptionProblem(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--" || !a.startsWith("-")) return false;
    if (a === "-C" || a === "--chdir") i++;
    else if (!/^(--chdir=|-[a-zA-Z0-9]*S|--split-string)/.test(a)) return true;
  }
  return false;
}

const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

/** The part of a command name after its last `/` outside an expansion: `$(echo /x/git)` has none. */
function lastPart(word: string): string {
  let depth = 0;
  let tick = false;
  let last = -1;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === "`") tick = !tick;
    else if (c === "$" && (word[i + 1] === "(" || word[i + 1] === "{")) {
      depth++;
      i++;
    } else if (depth > 0 && (c === "(" || c === "{")) depth++;
    else if (depth > 0 && (c === ")" || c === "}")) depth--;
    else if (c === "/" && depth === 0 && !tick) last = i;
  }
  return word.slice(last + 1);
}

/**
 * Whether a command name could be git: git itself, or a name whose last part is only known when
 * it runs (`$G`, `/usr/bin/$x`, `/usr/bin/gi?`). A known name under an unknown folder
 * (`$HOME/bin/tool`) is that program.
 */
const maybeGit = (word: string) => {
  const last = lastPart(word);
  return path.basename(word) === "git" || last === "git" || /[$`*?]|\[.*\]/.test(last);
};

/** Why an agent may not run `command`, or undefined. Shell Orchid cannot read is judged by judgeBash, unless it may run git. */
export function shellAuthorityProblem(command: string, scope: ShellScope): string | undefined {
  const start = scope.cwd ?? (scope.kind === "worker" ? (scope.worktree ?? UNKNOWN) : scope.root);
  let unread = false;
  // find's -exec, -execdir, -ok and -okdir run their command, git too.
  const runs = (words: string[]) => maybeGit(words[0] ?? "") || (path.basename(words[0] ?? "") === "find" && words.some((x, i) => /^-(exec|execdir|ok|okdir)$/.test(words[i - 1] ?? "") && maybeGit(x)));
  const seen = walkCommands<boolean>(command, start, (words) => (runs(words) ? true : undefined), () => {
    unread = true;
    return false;
  });
  // A line Orchid cannot read all of (`git() { ... }`, `eval "git $x"`) runs git when git is in its text.
  const runsGit = seen === true || (unread && /(^|[^\w.-])git($|[^\w-])/.test(command.replace(/[\\'"]/g, "")));
  return walkCommands<string | undefined>(
    command,
    start,
    (words, at, _depth, dynamic) => commandProblem(words, at, scope, runsGit, dynamic),
    () => (runsGit ? "Orchid cannot read all of this line, and it runs git. Run git on a line of its own, with plain commands beside it." : undefined),
    0,
    (r, at) => {
      if (!WRITE_OPS.has(r.op) || /^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) return undefined;
      const problem = writeProblem(r.target.text, at.dir, scope);
      return problem ? `\`${r.op} ${r.target.text}\` writes a protected file: ${problem}` : undefined;
    },
  );
}
