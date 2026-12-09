import { existsSync } from "node:fs";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { braceWords, componentRegex, globUnescape, mayExpand, mayExpandPastTilde, mayStartWith, unmarked } from "../shell/glob.js";
import { parseShell } from "../shell/shell.js";
import { ANY_VARIABLE, assignedVariables, driveRelativeWord, expandPath, UNKNOWN, walkCommands, type Where } from "../shell/walk.js";
import { AGENT_MARKERS } from "./actor.js";
import { configWrites, upstreamWriteProblem } from "./base-source.js";
import { execOption, GIT_COMMANDS, gitSubcommand, lfsKind, parseGitArgs, type GitArgs } from "./git-args.js";
import { gitLineProblem, isGit, mayRunGit } from "./git-line.js";
import { shellWriteProblem } from "./paths.js";
import { pathKey, real, tryReal, UnresolvablePath } from "./real-path.js";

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

/** Variables that make git run a program, read other config, or work on another repository; Windows reads `git_dir` as GIT_DIR. */
const gitVariable = (name: string) => /^GIT_/.test(process.platform === "win32" ? name.toUpperCase() : name);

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
  return pathKey(rel[0] ?? "") === ".orchid";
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

/**
 * Why a path word cannot be placed (#180): a drive-relative path (`C:x`, `C:`), which Windows
 * resolves against that drive's own current folder, a place Orchid never sees. Git Bash reads an
 * unquoted `\` as an escape, so `C:\Users\x` reaches the program as `C:Usersx`, one of these.
 * Judged on every OS: the same words mean that on Windows, and a write there is refused.
 */
function unplaceable(word: string): string | undefined {
  if (!driveRelativeWord(word)) return undefined;
  return `\`${word}\` is a drive-relative path, so Orchid cannot tell where it lands. Git Bash reads an unquoted \\ as an escape (C:\\Users becomes C:Users): quote the path or write it with forward slashes.`;
}

/** Why writing `word` from `dir` is refused: the file itself, or a directory holding a protected file. */
function writeProblem(word: string, dir: string, scope: ShellScope, asTree = false): string | undefined {
  const unplaced = unplaceable(word);
  if (unplaced) return unplaced;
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
  const unplaced = unplaceable(word);
  if (unplaced) return unplaced;
  const p = expandPath(dir, word);
  if (p !== UNKNOWN) return gitTargetProblem(p, scope, repository);
  const problem = writeProblem(`${word}/_`, dir, scope);
  return problem ? `git would work in ${word} and write there: ${problem}` : undefined;
}

/** What localRepo makes of a word: the local paths git may read it as, or why it is refused. */
type LocalRepo = { paths: string[] } | { refused: string } | undefined;

/**
 * The repository a remote word names when it is a local one (#164): a `file://` URL, a path, or a
 * bare word naming an existing folder; undefined for a URL with another scheme, `host:path` (ssh)
 * and a remote's name. Pushing to it, or fetching with it, runs git inside that repository.
 *
 * A `file://` URL is read as git reads it (#180, #183 review), whole URL percent-decoded first
 * (`file://C%3a.orchid` is `file://C:.orchid`). With no host, the path (`file:///C:/x` is C:/x).
 * Git for Windows (connect.c) takes a host that starts with a drive as part of the path
 * (`file://C:x` is C:x, `file://D:/p` is D:/p) and any other host as a network path
 * (`\\host\...`); git elsewhere ignores the host. Judged on every OS: a drive host is judged both
 * ways, and any other host, `localhost` too, is refused, as is a URL that does not decode.
 */
function localRepo(word: string, dir: string): LocalRepo {
  if (/^file:\/\//i.test(word)) {
    let w: string;
    try {
      w = decodeURIComponent(word);
    } catch {
      return { refused: `\`${word}\` does not percent-decode cleanly, so Orchid cannot tell which repository git would open. Write the path plainly.` };
    }
    const [, host, rest] = /^file:\/\/([^/]*)(.*)$/is.exec(w)!;
    if (host === "") return { paths: [rest!.replace(/^\/(?=[A-Za-z]:)/, "") || "/"] };
    if (/^[A-Za-z]:/.test(host!)) return { paths: [host! + rest!, rest! || "/"] };
    return { refused: `\`${word}\` names the host ${host}: Git for Windows opens it as the network path \\\\${host}\\..., which Orchid cannot place. Write the local path with file:/// (three slashes).` };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return undefined;
  // Git for Windows reads a one-letter host as a drive (`C:x` is a path, not ssh), on any OS here.
  if (!/^[A-Za-z]:/.test(word) && /^[^/\\]*:/.test(word)) return undefined;
  if (/^[A-Za-z]:(?![\\/])/.test(word)) return { refused: `\`${word}\`: Git for Windows reads a one-letter host as a drive, so this is the drive-relative path ${word}, not an ssh remote, and Orchid cannot tell where it lands. Use an ssh host of two or more letters, ssh://, or a full path.` };
  if (/[\\/]/.test(word) || /^[A-Za-z]:/.test(word) || word === "." || word === "..") return { paths: [word] };
  const p = expandPath(dir, word);
  return p !== UNKNOWN && existsSync(p) ? { paths: [word] } : undefined;
}

/** The repository a config key and value point a remote at: `remote.<n>.url`'s value. */
function remoteOfConfig(key: string, value: string): string | undefined {
  return /^remote\..+\.(url|pushurl)$/i.test(key) ? value : undefined;
}

/**
 * `url.<base>.insteadOf` and `pushInsteadOf` rewrite every URL git opens that starts with another
 * prefix (#183 review): `url./.insteadOf=https://x/` turns `https://x/<path>` into a local path,
 * which the check read as a URL. No agent sets them, for any base, wherever config is set.
 */
const rewriteKey = (key: string) => /^url\..*\.(insteadof|pushinsteadof)$/i.test(key);
const REWRITE_KEY = "`url.<base>.insteadOf` and `pushInsteadOf` rewrite the URLs git opens, so Orchid could not tell which repository a git command works in. Name the repository's URL in full.";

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
    if (rewriteKey(key) && !reads) return REWRITE_KEY;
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
    const unplaced = ["-C", "--git-dir", "--work-tree", "--shallow-file"].includes(o.name) ? unplaceable(o.value ?? "") : undefined;
    if (unplaced) return `\`git ${o.name}\`: ${unplaced}`;
  }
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
  // ext:: runs a program; fd:: talks over a file descriptor Orchid cannot see. In any word, `-c` values too.
  const ext = words.slice(1).find((a) => /(^|[^a-z])(ext|fd)::/i.test(a));
  if (ext) return `\`${ext}\`: an ext:: or fd:: remote runs a program or talks to one Orchid never saw. ${runs}`;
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
    // `--rename-section foo url./` moves keys into a url section: an insteadOf by another road.
    if ((has("--rename-section", "--copy-section") || ["rename-section", "copy-section"].includes(plain[0] ?? "")) && plain.some((a) => /^url\./i.test(a))) return REWRITE_KEY;
    if (has("--file", "--blob") && !reads) return "`git config --file` writes another config file. Only the owner changes git's config.";
  }
  for (const o of outputs) {
    const problem = o.folder ? repoProblem(o.word, dir, scope, false) : writeProblem(o.word, dir, scope);
    if (problem) return `\`git ${sub}\` writes ${o.word}: ${problem}`;
  }
  for (const word of repos) {
    const local = localRepo(word, dir);
    if (local && "refused" in local) return `\`git ${sub}\`: ${local.refused}`;
    for (const p of local?.paths ?? []) {
      const problem = repoProblem(p, dir, scope, true);
      if (problem) return `\`git ${sub}\` with the local repository ${word}: ${problem}`;
    }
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

/** A command word as the write checks read it: its text and its glob source (src/shell/glob.ts). */
interface Arg {
  text: string;
  source: string;
}

/** The words that are no option: an option word bash may rewrite was refused before (optionMayHide). */
const operands = (args: Arg[]) => args.filter((a) => !a.text.startsWith("-"));

/**
 * Programs that write the files named in their arguments, and which arguments those are, each with
 * its glob source, judged by writtenProblem (round 12). The option words they read are as written:
 * commandProblem refuses first a word bash may turn into one of their options (optionMayHide).
 */
const WRITERS: Record<string, (args: Arg[]) => Arg[]> = {
  tee: (a) => operands(a),
  cp: (a) => targetOf(a),
  install: (a) => targetOf(a),
  rsync: (a) => targetOf(a),
  ln: (a) => targetOf(a),
  mv: (a) => [...operands(a), ...targetOf(a)],
  rm: (a) => operands(a),
  unlink: (a) => operands(a),
  shred: (a) => operands(a),
  truncate: (a) => operands(a),
  touch: () => [],
  dd: (a) => a.filter((x) => x.text.startsWith("of=")).map((x) => ({ text: x.text.slice(3), source: x.source.slice(3) })),
  sed: (a) => (a.some((x) => /^-[a-zA-Z]*i|^--in-place/.test(x.text)) ? operands(a).slice(a.some((x) => x.text === "-e" || x.text.startsWith("--expression")) ? 0 : 1) : []),
  perl: (a) => (a.some((x) => /^-[a-zA-Z]*i/.test(x.text)) ? operands(a) : []),
};

/** The destination of cp/mv/ln/install/rsync: `-t dir`, `--target-directory=dir`, or the last operand. */
function targetOf(args: Arg[]): Arg[] {
  const t = args.findIndex((a) => a.text === "-t" || a.text.startsWith("--target-directory"));
  if (t >= 0) {
    const eq = args[t]!.text.indexOf("=");
    if (eq >= 0) return [{ text: args[t]!.text.slice(eq + 1), source: args[t]!.source.slice(args[t]!.source.indexOf("=") + 1) }];
    return [args[t + 1] ?? { text: "", source: "" }];
  }
  const p = operands(args);
  return p.length ? [p.at(-1)!] : [];
}

/**
 * The names a glob in a written word is judged as (round 12): every name a protected path is made of
 * (paths.ts PROTECTED), and `x` for any other. A component bash may rewrite is matched against each
 * by its pattern alone (componentRegex, wider than bash's), never against the folder on disk, which
 * may change between the check and the run. So `R*` may be ROADMAP.md, `*.ts` may not, and `*` may
 * be any of them.
 */
const PROTECTED_NAMES = [".git", ".gitconfig", ".config", "git", ".claude", "settings.json", "settings.local.json", ".orchid", "orchid.db", "supervisor.json", "orchid.config.json", "ROADMAP.md", "x"];
/** The most candidate paths one written word is judged as before it is refused as too many. */
const CANDIDATE_CAP = 2000;

/**
 * THE ONE CHECK of a written word (round 12, #317 class 1): why writing `word` from `dir` is refused.
 * A word bash leaves as written is judged as the path it names (writeProblem). One it may rewrite is
 * judged as every path it may name: braces expanded, then each component that may expand read as
 * each protected name its pattern matches (PROTECTED_NAMES), `.` and `..` when it may start with a
 * dot. A `$` or backtick, which may make any path, and a folder before the glob Orchid cannot place,
 * are refused. It only over-refuses: `cp a.ts R*` and `rm R*` are refused as `cp a.ts ROADMAP.md` is.
 */
function writtenProblem(word: Arg, dir: string, scope: ShellScope, asTree = false): string | undefined {
  if (!mayExpand(word.source)) return writeProblem(word.text, dir, scope, asTree);
  const refuse = (why: string) => `\`${word.text}\` ${why}, so Orchid can't tell whether it names a protected file. Write the file's name out.`;
  const alts = braceWords(word.source);
  if (alts === undefined) return refuse("makes too many names once bash expands its braces");
  for (const alt of alts) {
    if (unmarked(alt, "$`") >= 0) return refuse("holds a variable or command whose value Orchid can't see");
    const parts = alt.split("/");
    const k = parts.findIndex((p, i) => (i === 0 ? mayExpandPastTilde(p) : mayExpand(p)));
    if (k < 0) {
      const problem = writeProblem(globUnescape(alt), dir, scope, asTree);
      if (problem) return problem;
      continue;
    }
    const prefix = globUnescape(parts.slice(0, k).join("/"));
    const base = k === 0 ? dir : prefix === "" ? "/" : expandPath(dir, prefix);
    if (base === UNKNOWN) return refuse("is in a folder Orchid can't place before it runs");
    let candidates = [""];
    for (const part of parts.slice(k)) {
      const names = mayExpand(part) ? [...PROTECTED_NAMES.filter((n) => n === "x" || componentRegex(part).test(n)), ...(mayStartWith(part, ".") ? [".", ".."] : [])] : [globUnescape(part)];
      // `**` (globstar) may also be no folder at all.
      if (part === "**") names.push("");
      candidates = candidates.flatMap((c) => names.map((n) => (n === "" ? c : c === "" ? n : `${c}/${n}`)));
      if (candidates.length > CANDIDATE_CAP) return refuse("may name too many paths to check");
    }
    for (const c of candidates) {
      const problem = writeProblem(c === "" ? "." : c, base, scope, asTree);
      if (problem) return `\`${word.text}\` may be ${c} once bash expands it. ${problem}`;
    }
  }
  return undefined;
}

/**
 * Programs whose option words commandProblem reads as text (round 12): env, the builtins that set or
 * export variables, and the writers. A word bash may turn into one of their options (`?u` with a file
 * named -u there, `*` with one named -t) is refused first, so the text checks below read words bash
 * leaves as written.
 */
const OPTION_TEXT_READERS = new Set(["env", "export", "unset", "declare", "typeset", "local", "set", "ln", "cp", ...Object.keys(WRITERS)]);

/** The first argument of such a program that bash may turn into an option, or undefined. */
const optionMayHide = (name: string, args: Arg[]): Arg | undefined => (OPTION_TEXT_READERS.has(name) ? args.find((a) => mayExpand(a.source) && mayStartWith(a.source, "-")) : undefined);

/** Shell builtins that export a variable with `-x` (and un-export it with `+x`). */
const DECLARES = new Set(["declare", "typeset", "local"]);

/** One command as the walk sees it; `dynamic` marks the words that hold an expansion, `sources` are their glob sources. */
function commandProblem(words: string[], at: Where, scope: ShellScope, dynamic?: boolean[], sources?: string[]): string | undefined {
  const env = Object.keys(at.env);
  const marker = env.find((k) => (AGENT_MARKERS as readonly string[]).includes(k) || k === "ORCHID_ACTOR");
  if (marker) return `\`${marker}=...\` changes who Orchid thinks is calling. Run the command as it is.`;
  const name = commandName(words[0] ?? "");
  const args = words.slice(1);
  const argWords: Arg[] = args.map((text, k) => ({ text, source: sources?.[k + 1] ?? text }));
  const hidden = optionMayHide(name, argWords);
  if (hidden) return `\`${hidden.text}\` may become an option of ${name} once bash expands it (a file named -t or -u there, say), so Orchid can't tell what ${name} does. Write ./${hidden.text} instead of ${hidden.text}, and put file names after --.`;
  if (name === "env" && args.some((a) => /^-[a-zA-Z]*[ui]|^--unset|^--ignore-environment|^-$/.test(a.replace(/^(-[a-zA-Z0-9]*?[SC])[\s\S]*$/, "$1")))) {
    return "`env -u` and `env -i` drop the variables that tell Orchid who is calling. Run the command as it is.";
  }
  // env's own options and variables, up to its command: `-C dir`, `-Cdir`, `--chdir[=]dir`.
  for (let i = 0; name === "env" && i < args.length && /^-|^\w+=/.test(args[i]!); i++) {
    const a = args[i]!;
    const to = a === "-C" || a === "--chdir" ? args[++i] : /^(?:-C|--chdir=)(.+)$/s.exec(a)?.[1];
    const out = to === undefined ? undefined : leaves(scope, at.dir, to);
    if (out) return out;
    if (/^-[uS]$|^--(unset|split-string)$/.test(a)) i++;
  }
  // Every way the shell sets, unsets or (un)exports a variable (assignedVariables), judged once.
  const assigned = assignedVariables(words, dynamic);
  // `declare -x` and its kin export like `export`; `declare +x` un-exports like `export -n`.
  const exports = name === "export" || name === "unset" || (DECLARES.has(name) && args.some((a) => /^[-+][a-zA-Z]*x/.test(a)));
  const orchidVar = assigned.find((a) => a === ANY_VARIABLE || /^ORCHID_/.test(a));
  if (orchidVar || (exports && (assigned.some((a) => a === ANY_VARIABLE || gitVariable(a)) || (name === "export" && args.includes("-n"))))) {
    return `\`${name}\` of Orchid's or git's variables changes who Orchid thinks is calling. Leave them as they are.`;
  }
  if (name === "set" && args.some((a, i) => /^-[a-zA-Z]*a/.test(a) || (a === "allexport" && /^-[a-zA-Z]*o$/.test(args[i - 1] ?? "")))) {
    return "`set -a` exports every variable set after it, git's and Orchid's too, where Orchid cannot see them. Export the variables you need by name.";
  }
  if (name === "cd" || name === "pushd") {
    const to = positional(args)[0];
    const out = leaves(scope, at.dir, to ?? (scope.kind === "worker" ? "~" : undefined));
    if (out) return out;
  }
  if (isGit(words[0] ?? "")) return gitProblem(words, at, scope);
  const writes = Object.hasOwn(WRITERS, name) ? WRITERS[name]!(argWords) : [];
  for (const file of writes) {
    const problem = writtenProblem(file, at.dir, scope, name === "rsync" || name === "cp");
    if (problem) return `\`${name}\` writes ${file.text}: ${problem}`;
    if (name === "ln" && underOrchid(file.text, at.dir, scope.root)) return `\`ln\` makes a link under .orchid/ (${file.text}); agents make no links in Orchid's state. Write the file itself.`;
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

const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

/**
 * Why an agent may not run `command`, or undefined. A line that may run git is first held to the
 * grammar of git-line.ts; shell Orchid cannot read is judged by judgeBash, unless it may run git.
 */
export function shellAuthorityProblem(command: string, scope: ShellScope): string | undefined {
  const start = scope.cwd ?? (scope.kind === "worker" ? (scope.worktree ?? UNKNOWN) : scope.root);
  const parsed = parseShell(command);
  const git = mayRunGit(command, parsed, start);
  const grammar = git ? gitLineProblem(parsed, git) : undefined;
  if (grammar) return grammar;
  return walkCommands<string | undefined>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => commandProblem(words, at, scope, dynamic, sources),
    () => (git ? "Orchid cannot read all of this line, and it may run git. Run git on a line of its own, with plain words beside it." : undefined),
    0,
    (r, at) => {
      if (!WRITE_OPS.has(r.op) || /^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) return undefined;
      // bash writes a redirect to the one name its glob matches (`> R*` with only ROADMAP.md there): judged as every name it may be.
      const problem = writtenProblem({ text: r.target.text, source: r.target.source ?? r.target.text }, at.dir, scope);
      return problem ? `\`${r.op} ${r.target.text}\` writes a protected file: ${problem}` : undefined;
    },
  );
}
