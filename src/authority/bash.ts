import { existsSync, statSync, lstatSync } from "node:fs";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { asFileAdvice, braceWords, globEscape, globUnescape, hasGlob, LIT, mayExpand, mayExpandPastTilde, mayStartWith, meetName, unmarked } from "../shell/glob.js";
import { parseShell } from "../shell/shell.js";
import { UNRESOLVED_BASE } from "../git/base-branch.js";
import { ANY_VARIABLE, assignedVariables, driveRelativeWord, expandPath, expandWord, UNKNOWN, walkCommands, type Unsure, type Where } from "../shell/walk.js";
import { AGENT_MARKERS, OWNER_LABEL_VAR, SESSION_KEY_VAR } from "./actor.js";
import { configWrites, upstreamWriteProblem } from "./base-source.js";
import { execOption, GIT_COMMANDS, gitSubcommand, lfsKind, parseGitArgs, type GitArgs } from "./git-args.js";
import { gitLineProblems, isGit, mayRunGit, sandboxedMayRunGit, shellOfTmpScript, UNREADABLE } from "./git-line.js";
import { inSessionTmp, lineTargets, notFollowed, writeTarget, type LineTargets } from "../shell/write-target.js";
import { discoveredRepoProblem, namedRepoProblem, ownGitPlaces, PLANTED_ADVICE } from "./git-repo.js";
import { protectedNames, protectedTopFiles, SETTINGS_NAME, shellWriteProblem } from "./paths.js";
import { ownerDirection } from "./owner-files.js";
import { LineDisk, STEADY, type DiskView } from "./line-disk.js";
import { oneLook, pathKey, PROCESS_WHY, processPath, real, tryReal, UnresolvablePath } from "./real-path.js";
import { localPathWords } from "./remote.js";
import { programHardLinks, programWrites, WRITER_NAMES, type Arg, type Written } from "./writes.js";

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
  /** The base branch and its remote (baseOf, remoteOf: the resolved base, src/git/base-branch.ts): the orchestrator may fast-forward the main checkout to it. Every caller passes them; unset, the resolver's last resort. */
  base?: string;
  remote?: string;
  /**
   * The line runs in the OS sandbox, which is the control (docs/decisions/2026-12-11-sandboxed-workers-run-any-program.md):
   * only rules that guard what the sandbox doesn't still refuse. Unset is strict: restricted mode, Windows, no supervisor.
   */
  sandboxed?: boolean;
  /** A sandboxed worker's line that names no protected file: a write Orchid can't place is the sandbox's, and the landing hold's, to judge. Set by shellDecision. */
  unseen?: boolean;
  /** An `unseen` line that names no link and no `ln`: a file it copies or moves is not taken for a link. */
  linkFree?: boolean;
  /** What the other commands of the line may do to the disk (line-disk.ts); set per command by shellAuthorityProblem. */
  disk?: DiskView;
  /** What the line makes known about its variables (write-target.ts); set by shellDecision. */
  targets?: LineTargets;
}

/**
 * A word a command writes, its variables read out by the one write-target reader where the line makes
 * them known (#634): judged as each path it may be written out as (`f=orchid.config.json; > "$f"` is
 * that file; `D=$(mktemp -d); > $D/x` is a fresh folder's x, or /x where mktemp failed). A fresh folder
 * with no path to name it by holds no protected file: nothing to judge. Unknown: the word as written.
 */
function readOut<T extends { text: string; source: string }>(word: T, at: Where, scope: ShellScope): T[] {
  if (!scope.targets || !mayExpand(word.source)) return [word];
  const t = writeTarget(word, at, scope.targets);
  if (!t || (!t.paths.length && !t.vanishes && t.tmp !== "fresh")) return [word];
  return t.paths.map((p) => ({ ...word, text: p, source: globEscape(p) }));
}

/**
 * Git config keys whose value is a program git runs, or that load more config. Matched in
 * lower case; `*` is one dotted part. A subsection may hold a CR or LF, which git keeps in the key,
 * so a `.` that spans one carries the `s` flag (#317, class 5). `git -c` with one of these, or `git config` writing one,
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
  /^credential\.(.+\.)?helper$/s,
  /^sequence\.editor$/,
  /^gpg\.(.+\.)?program$/s,
  /^include\.|^includeif\./,
  /^remote\.[^.]+\.(uploadpack|receivepack|proxy)$/,
  /^protocol\./,
  /^uploadpack\.packobjectshook$/,
  // Run by gc, repack and prune to name objects to keep; a list, so no value can override it.
  /^gc\.recentobjectshook$/,
  /\.(program|command|cmd|tool|path)$/,
  /^(difftool|mergetool|sendemail|web|browser|man)\./,
  // A template folder's hooks are copied into every repository init or clone makes.
  /^init\.templatedir$/,
  // `submodule.<name>.update = !cmd` runs the command on `git submodule update`.
  /^submodule\..*\.update$/s,
  /^lfs\.(extension|customtransfer|standalonetransferagent)/,
  /^help\.browser$/,
  // Not a program, but a file git writes the cookies to.
  /^http\.(.+\.)?cookiefile$/s,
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

/** What a folder must not hold when it is hard-linked whole: Orchid's state and the owner's files, the configured roadmap among them (#343). */
const held = (scope: ShellScope) => [".orchid", ".git", ...protectedTopFiles(ownerDirection(scope.root))];

/** Whether `word` (from `dir`) is a folder holding one of held() in the main checkout or the worktree (`.`, `.claude`, a parent). */
function holdsProtected(word: string, dir: string, scope: ShellScope): boolean {
  const p = expandPath(dir, word);
  if (p === UNKNOWN) return true;
  const at = tryReal(p);
  if (at === undefined) return true;
  // Where another command of the line may change the links on it, also as each spelling is written (line-disk.ts).
  const line = disk(scope).at(p);
  const places = line.relinked ? [at, ...line.spellings.map((s) => path.resolve(s))] : [at];
  const HELD = held(scope);
  return [scope.root, scope.worktree].some((top) => {
    const tops = top ? [tryReal(top), path.resolve(top)] : [];
    return tops.some((t) => t !== undefined && places.some((a) => HELD.some((h) => {
      const rel = path.relative(a, path.join(t, h));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    })));
  });
}

const disk = (scope: ShellScope): DiskView => scope.disk ?? STEADY;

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

/** A settings file's name (`settings.json`), for judging a folder that may be a `.claude`: one would land in it. */
const SETTINGS_FILE = SETTINGS_NAME.replace("*", "");

/**
 * Why writing `word` from `dir` is refused: the file itself, or, `asTree`, a folder written whole (a
 * restore, a recursive copy): a `.claude` folder anywhere, which a settings file would land in, or
 * one that holds a protected file.
 */
function writeProblem(word: string, dir: string, scope: ShellScope, asTree = false): string | undefined {
  const unplaced = unplaceable(word);
  if (unplaced) return unplaced;
  const named = expandPath(dir, word);
  if (named !== UNKNOWN) {
    // /proc/self/cwd and its kin: an irregular form, refused outright, never modelled (round 16).
    if (processPath(named, "write")) return processRefusal(word);
    const line = disk(scope).at(named, asTree);
    if (line.linked && !scope.linkFree) return `\`${word}\` may be a link another command on this line makes (or a path through one), which Orchid can't follow before it is there. Run the command that makes the link on a line of its own first.`;
    // Links are no proof of safety where another command may change them: each spelling judged as written too.
    if (line.relinked) {
      for (const s of line.spellings) {
        const problem = writtenAsNamed(s, scope, asTree && !scope.unseen);
        if (problem) return problem;
      }
    }
  }
  let file: string;
  try {
    file = resolve(dir, word);
  } catch (e) {
    if (e instanceof UnresolvablePath) return e.message;
    throw e;
  }
  const direct = shellWriteProblem(file, scope);
  if (direct || !asTree) return direct;
  const settings = shellWriteProblem(path.join(file, SETTINGS_FILE), scope);
  // What a folder holds now is no proof where another command of the line may change it.
  // (On an `unseen` line no command names a protected file, so none is taken to put one there.)
  const steady = scope.unseen || named === UNKNOWN || !disk(scope).at(named).relinked;
  if (settings || !path.isAbsolute(file) || (steady && !existsSync(file))) return settings;
  // A directory (`git checkout -- .`) restores everything under it, the protected files too.
  for (const name of protectedTopFiles(ownerDirection(scope.root))) {
    const under = path.join(file, name);
    if (!steady || existsSync(under)) {
      const p = shellWriteProblem(under, scope);
      if (p) return p;
    }
  }
  return undefined;
}

/** `rel`, a path of the checkout, judged by its name (links not followed), and as a folder written whole: what lands under it by name. */
function nameProblem(rel: string, scope: ShellScope, asTree: boolean): string | undefined {
  const names = asTree ? [rel, path.posix.join(rel, SETTINGS_FILE), ...protectedTopFiles(ownerDirection(scope.root)).map((n) => path.posix.join(rel, n))] : [rel];
  for (const n of names) {
    const problem = shellWriteProblem(n, scope, "checkout");
    if (problem) return problem;
  }
  return undefined;
}

/**
 * THE refusal for a write through /proc/<pid>/cwd, root, exe, fd or map_files, /proc/thread-self,
 * /dev/fd or /dev/stdin (round 16, the irregular-path class): it leads to wherever the process that
 * opens it is, which no check can place. Refused whatever follows it; rounds 14 and 15 modelled it
 * and each opened a new hole.
 */
export const processRefusal = (word: string) =>
  `\`${word}\` ${PROCESS_WHY}, so Orchid can't tell which file it writes. Write the path from the folder the command runs in, or as an absolute path.`;

/** A path judged as written, its links not followed (round 15): by its name in whichever checkout it names. */
function writtenAsNamed(abs: string, scope: ShellScope, asTree: boolean): string | undefined {
  const at = path.resolve(abs);
  for (const top of [scope.worktree, scope.root]) {
    if (!top) continue;
    for (const t of new Set([path.resolve(top), tryReal(top) ?? path.resolve(top)])) {
      const rel = path.relative(t, at);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const problem = nameProblem(rel.split(path.sep).join("/") || ".", scope, asTree);
      if (problem) return problem;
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
/** The scope's base branch, as its caller resolved it (baseOf). */
const scopeBase = (scope: ShellScope) => scope.base ?? UNRESOLVED_BASE;

function fastForwardToBase(sub: string, args: string[], scope: ShellScope): boolean {
  const remote = scope.remote ?? "origin";
  const base = scopeBase(scope);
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
  // Where it lands is only known when it runs: the sandbox writes nowhere else, and the session's socket says who it is.
  if (scope.sandboxed && target === UNKNOWN) return undefined;
  return `\`${to}\` is outside your worktree (${scope.worktree}). Workers stay in their own worktree: Orchid tells agents apart by it. To read files elsewhere, give their full path (\`cat /path/to/file\`) or use the Read tool.`;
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

/**
 * Why git may not open `target` as its repository (#228): `--git-dir` or `--bare` naming a folder
 * that is not a `.git` folder (or inside one), followed through a `.git` file or link as git does
 * (git-repo.ts). Agents cannot write in a `.git` folder (the protected paths), but they can make a
 * bare repository anywhere else and write its config by any means: `url.<base>.insteadOf` sends a
 * push to a place the check never saw, and `core.fsmonitor`, `remote.<name>.uploadpack` and hooks
 * run programs it never saw. Git discovers no bare repository for agents
 * (safe.bareRepository=explicit, #164); naming one is refused here, and a `.git` file or link that
 * leads to one is refused where git would find it (discoveredRepoProblem).
 */
function plantedRepoProblem(word: string, at: string, scope: ShellScope): string | undefined {
  if (at !== UNKNOWN) return namedRepoProblem(at, word, ownPlaces(scope));
  if (word.split(/[\\/]/).some((c) => pathKey(c) === ".git")) return undefined;
  return `\`${word}\` is not a .git folder, so its config may be one an agent wrote, and git would follow it (a URL rewrite, a program to run). ${PLANTED_ADVICE}`;
}

/** Where a `.git` file or link of the agent's may lead (git-repo.ts): its own worktree, or the main checkout for the orchestrator. */
function ownPlaces(scope: ShellScope): string[] {
  return ownGitPlaces(scope.kind === "worker" && scope.worktree ? scope.worktree : scope.root, scope.root);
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
  return /^remote\..+\.(url|pushurl)$/is.test(key) ? value : undefined;
}

/**
 * `url.<base>.insteadOf` and `pushInsteadOf` rewrite every URL git opens that starts with another
 * prefix (#183 review): `url./.insteadOf=https://x/` turns `https://x/<path>` into a local path,
 * which the check read as a URL. No agent sets them, for any base, wherever config is set.
 */
const rewriteKey = (key: string) => /^url\..*\.(insteadof|pushinsteadof)$/is.test(key);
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
      const planted = plantedRepoProblem(dir === UNKNOWN ? "." : dir, dir, scope);
      if (planted) return `\`git --bare\`: ${planted}`;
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
      const planted = o.name === "--git-dir" ? plantedRepoProblem(v, p, scope) : undefined;
      if (planted) return `\`git --git-dir\`: ${planted}`;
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
  // Without --git-dir or --bare, git finds its repository from where it runs: a `.git` file or link there may lead anywhere.
  if (sub !== "version" && sub !== "help" && dir !== UNKNOWN && !head.options.some((o) => o.name === "--git-dir" || o.name === "--bare")) {
    const found = discoveredRepoProblem(dir, dir, ownPlaces(scope));
    if (found) return `\`git ${sub}\` in ${dir}: ${found}`;
  }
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
    // #228: the new repository's git folder would be an ordinary folder, its config writable by agents.
    if (o.name === "--separate-git-dir") return `\`git ${sub} --separate-git-dir\` puts the repository's git folder outside a .git folder, where its config could be one an agent wrote. Run git ${sub} without it.`;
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
    const upstream = upstreamWriteProblem(sub, args, scopeBase(scope));
    if (upstream) return upstream;
  }
  if (scope.kind === "orchestrator" && TREE_WRITERS.has(sub) && !readsOnly(sub, args, read) && !fastForwardToBase(sub, args, scope) && [dir, ...trees].some((d) => inMainCheckout(scope.root, d))) {
    return `\`git ${sub}\` rewrites files in the main checkout, which is the owner's. Do the work in a stream's worktree; it lands through a PR (orchid stream pr). To bring the checkout up to date: \`git fetch ${scope.remote ?? "origin"} ${scopeBase(scope)}\` then \`git merge --ff-only ${scope.remote ?? "origin"}/${scopeBase(scope)}\`.`;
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

/**
 * The names a glob in a written word is judged as (round 12): each name a protected path is made of
 * (src/authority/paths.ts protectedNames, the patterns the rules are made from, round 13) that the
 * component's pattern may meet (meetName: `settings-*` meets `settings*.json` on settings-.json),
 * and `x` for any other. A component bash may rewrite is matched by its pattern alone, never against
 * the folder on disk, which may change between the check and the run. So `R*` may be ROADMAP.md,
 * `*.ts` may not, and `*` may be any of them. A name that starts with a dot meets a pattern that does
 * not only when dotglob is on (round 14): it is kept, since Claude Code's shell snapshot replays the
 * owner's shopt settings, but marked, so a refusal says so and names a plain name first.
 */
function globNames(part: string, scope: ShellScope): { name: string; dotglob: boolean }[] {
  const dot = mayStartWith(part, ".");
  // bash matches a leading dot only by a dot written as one (an extglob's own, `@(.x)`, counted too).
  const plain = part.replace(/^[@!+*?]\(/, "");
  const written = plain.startsWith(".") || plain.startsWith(`${LIT}.`);
  const met = protectedNames(ownerDirection(scope.root)).flatMap((n) => meetName(part, n) ?? []).map((name) => ({ name, dotglob: name.startsWith(".") && !written }));
  return [...met, { name: "x", dotglob: false }, ...(dot ? [".", ".."].map((name) => ({ name, dotglob: false })) : [])];
}
/** The most candidate paths one written word is judged as before it is refused as too many. */
const CANDIDATE_CAP = 2000;

/**
 * THE ONE CHECK of a written word (round 12, #317 class 1): why writing `word` from `dir` is refused.
 * A word bash leaves as written is judged as the path it names (writeProblem). One it may rewrite is
 * judged as every path it may name: braces expanded, then each component that may expand read as
 * each protected name its pattern meets (globNames), `.` and `..` when it may start with a
 * dot. A `$` or backtick, which may make any path, and a folder Orchid cannot place, with a glob or
 * without (`cd .c* && echo x > settings.json`, round 13), are refused. It only over-refuses: `cp a.ts
 * R*` and `rm R*` are refused as `cp a.ts ROADMAP.md` is. The hook and the permission callback both
 * judge writes here (src/supervisor/permissions.ts judgeBash runs shellAuthorityProblem).
 */
function writtenProblem(word: Arg, dir: string, scope: ShellScope, asTree = false, plantedIn?: string): string | undefined {
  const refuse = (why: string) => `\`${word.text}\` ${why}, so Orchid can't tell whether it names a protected file. Write the file's name out.`;
  const plain = (text: string) => {
    const unplaced = unplaceable(text);
    if (unplaced) return unplaced;
    if (expandPath(dir, text) === UNKNOWN && !scope.unseen) return refuse("is written from a folder Orchid can't place (a cd to a glob, a variable or braces before it)");
    return writeProblem(text, dir, scope, asTree);
  };
  if (!mayExpand(word.source)) return plain(word.text);
  const alts = braceWords(word.source);
  if (alts === undefined) return refuse("makes too many names once bash expands its braces");
  for (const alt of alts) {
    if (unmarked(alt, "$`") >= 0 && scope.unseen) continue;
    if (unmarked(alt, "$`") >= 0) return refuse("holds a variable or command whose value Orchid can't see");
    const parts = alt.split("/");
    const k = parts.findIndex((p, i) => (i === 0 ? mayExpandPastTilde(p) : mayExpand(p)));
    if (k < 0) {
      const problem = plain(globUnescape(alt));
      if (problem) return problem;
      continue;
    }
    const prefix = globUnescape(parts.slice(0, k).join("/"));
    const base = k === 0 ? dir : prefix === "" ? "/" : expandPath(dir, prefix);
    if (base === UNKNOWN && scope.unseen) continue;
    if (base === UNKNOWN) return refuse("is in a folder Orchid can't place before it runs");
    let candidates = [{ path: "", dotglob: false }];
    for (const part of parts.slice(k)) {
      const names = mayExpand(part) ? globNames(part, scope) : [{ name: globUnescape(part), dotglob: false }];
      // `**` (globstar) may also be no folder at all.
      if (part === "**") names.push({ name: "", dotglob: false });
      candidates = candidates.flatMap((c) => names.map((n) => ({ path: n.name === "" ? c.path : c.path === "" ? n.name : `${c.path}/${n.name}`, dotglob: c.dotglob || n.dotglob })));
      if (candidates.length > CANDIDATE_CAP) return refuse("may name too many paths to check");
    }
    // The names bash makes without dotglob first, so a refusal names one it surely may.
    for (const c of [...candidates.filter((x) => !x.dotglob), ...candidates.filter((x) => x.dotglob)]) {
      // A name another command may put in a glob source's folder is judged where it is put (round 16):
      // one protected there too is refused when a command Orchid reads writes it, and a command whose
      // names Orchid can't tell could write it here itself (#337). What is there now is judged by name.
      if (plantedIn !== undefined && writeProblem(c.path === "" ? "." : c.path, plantedIn, { ...scope, disk: STEADY }, asTree)) continue;
      const problem = writeProblem(c.path === "" ? "." : c.path, base, scope, asTree);
      if (problem) return `\`${word.text}\` may be ${[prefix, c.path].filter((x) => x !== "").join("/") || "."} once bash expands it${c.dotglob ? " with dotglob on (a glob matches a name that starts with a dot only then, and the owner's shell settings may turn it on)" : ""}. ${problem}`;
    }
  }
  return undefined;
}

/**
 * Why a folder another folder's contents land in may not be written (round 13): it is protected, a
 * `.claude` folder or one holding a protected file (writtenProblem as a tree), or a place one of HELD
 * lies under, in the main checkout or the worktree (`.`, a parent). Which names land is the source's
 * contents, which may change before the copy runs; so the folder is judged by the protected places in
 * it, not by each name. A folder Orchid can't place is refused.
 */
function contentsProblem(t: Arg, dir: string, scope: ShellScope): string | undefined {
  const problem = writtenProblem(t, dir, scope, true);
  if (problem) return problem;
  if (mayExpand(t.source) || holdsProtected(t.text, dir, scope)) return `${t.text} holds protected files (the owner's settings and config, the roadmap, .git, .orchid), and a folder's contents copied into it may replace them. Copy into a folder of its own.`;
  return undefined;
}

/**
 * Programs whose option words commandProblem reads as text (round 12): env, the builtins that set or
 * export variables, and the writers. A word bash may turn into one of their options (`?u` with a file
 * named -u there, `*` with one named -t) is refused first, so the text checks below read words bash
 * leaves as written.
 */
const OPTION_TEXT_READERS = new Set(["env", "export", "unset", "declare", "typeset", "local", "set", ...WRITER_NAMES]);

/** The option letter that would change what each program does, for the refusal (round 13): a file named that, there, becomes it. */
const RISKY_LETTER: Record<string, string> = {
  sed: "-i", tee: "-a", rm: "-r or -f", cp: "-t or -u", mv: "-t or -u", ln: "-t or -s", install: "-t or -m", rsync: "-e or --delete", unlink: "--help",
  shred: "-u", truncate: "-s", touch: "-r", perl: "-i or -e", env: "-u", export: "-n", unset: "-f", declare: "-x", typeset: "-x", local: "-x", set: "-a", dd: "--help",
  sort: "-o", uniq: "-u", find: "-fprint or -exec", tree: "-o", tar: "-f", gtar: "-f", bsdtar: "-f", zip: "-O", xxd: "-r", patch: "-o", ed: "-p", ex: "-c",
};

/** The archivers, where a word bash may rewrite may also become an `@` word (src/supervisor/permissions.ts atSentence). */
const ARCHIVERS = new Set(["tar", "gtar", "bsdtar", "zip"]);

/** Whether a word names a folder now, links followed (round 14, the disk rule): undefined when bash may rewrite it or Orchid can't place it. */
function folderNow(word: Arg, dir: string, scope: ShellScope): boolean | undefined {
  if (word.made || mayExpand(word.source)) return undefined;
  const p = expandPath(dir, word.text);
  if (p === UNKNOWN) return undefined;
  // Another command on the line may make it a folder, or take one away, before this runs (round 15).
  if (disk(scope).at(p).disturbed) return undefined;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Why a source landing in a target may not be written (round 14, the reviewer's disk rule): when the
 * target is no folder now (links followed), the copy writes the target's name alone (judged as the
 * target itself), so nothing lands; rsync lands in it anyway for a target ending in /, more than one
 * source, -R or --mkpath, or a source that is a folder (Landing.always, ifSourceFolder). When it is a
 * folder, each source lands as `<target>/<its name>`; a glob source's names are the ones it matches
 * on disk now. Residual race: the target or the source folder may change between the check and the
 * run (a folder made, a link swapped), the same race every check here has; the OS sandbox's write-deny
 * closes it on the main checkout. A glob that matches nothing, a word Orchid made (xargs' input,
 * find's {}) and a target Orchid can't tell is a folder are judged by pattern, as every name they may be.
 */
function landedProblem(file: Written, dir: string, scope: ShellScope): string | undefined {
  const l = file.lands!;
  const folder = folderNow(l.target, dir, scope);
  if (folder === false && !l.always && !(l.ifSourceFolder && folderNow(l.source, dir, scope) !== false)) return undefined;
  const changing = globChanges(l.source, dir, scope);
  // A target another command may make a folder (`mkdir -p out && cp src/* out/`) takes the names the source matches as one that is.
  const placed = folder === true || (folder === undefined && !l.target.made && !mayExpand(l.target.source) && expandPath(dir, l.target.text) !== UNKNOWN);
  const glob = placed && l.how === "name" && !l.source.made && mayExpand(l.source.source);
  if (glob) {
    // What the glob matches now, each judged where it lands.
    const expanded = expandWord(dir, l.source.source);
    const found = "paths" in expanded ? expanded.paths.filter((p) => !hasGlob(p) && existsSync(globUnescape(p))) : [];
    const into = globEscape(l.target.text.replace(/\/+$/, ""));
    for (const p of found) {
      const name = globEscape(path.basename(globUnescape(p)));
      const source = `${into}/${name}${l.suffix?.source ?? ""}`;
      const problem = writtenProblem({ text: globUnescape(source), source }, dir, scope, file.tree === true);
      if (problem) return problem;
    }
    if (found.length && !changing) return undefined;
  }
  // Another command may change what the glob matches (round 15): judged by its pattern, each name where it is put too.
  return writtenProblem(file, dir, scope, file.tree === true, glob && changing ? plantFolder(l.source, dir) : undefined);
}

/** The folder a glob source's names are in, when only its last part may expand (`dist/*` is dist), or undefined. */
function plantFolder(source: Arg, dir: string): string | undefined {
  const parts = source.source.split("/");
  if (parts.slice(0, -1).some((p) => mayExpand(p))) return undefined;
  const prefix = globUnescape(parts.slice(0, -1).join("/"));
  const base = prefix === "" ? (source.source.startsWith("/") ? "/" : dir) : expandPath(dir, prefix);
  return base === UNKNOWN ? undefined : base;
}

/** Whether another command of the line may change what a glob source matches: anything in the folder it is read from (round 15). */
function globChanges(source: Arg, dir: string, scope: ShellScope): boolean {
  if (source.made || !mayExpand(source.source)) return false;
  const parts = source.source.split("/");
  const k = parts.findIndex((p) => mayExpand(p));
  const prefix = globUnescape(parts.slice(0, Math.max(k, 0)).join("/"));
  const base = prefix === "" ? (source.source.startsWith("/") ? "/" : dir) : expandPath(dir, prefix);
  return base === UNKNOWN || disk(scope).at(base).disturbed;
}

/**
 * The first argument of such a program that bash may turn into an option, or undefined. Up to a
 * literal `--` (round 13): every one of these programs reads the words after it as operands, as sed,
 * cp and grep's checks agree (src/supervisor/readonly.ts expandingOptionWord, src/shell/options.ts).
 */
function optionMayHide(name: string, args: Arg[]): Arg | undefined {
  if (!OPTION_TEXT_READERS.has(name)) return undefined;
  for (const a of args) {
    if (a.text === "--" && !mayExpand(a.source)) return undefined;
    if (mayExpand(a.source) && mayStartWith(a.source, "-")) return a;
  }
  return undefined;
}

/** Shell builtins that export a variable with `-x` (and un-export it with `+x`). */
const DECLARES = new Set(["declare", "typeset", "local"]);

/** One command as the walk sees it; `dynamic` marks the words that hold an expansion, `sources` are their glob sources. */
function commandProblem(words: string[], at: Where, scope: ShellScope, dynamic?: boolean[], sources?: string[]): string | undefined {
  const env = Object.keys(at.env);
  const marker = env.find((k) => (AGENT_MARKERS as readonly string[]).includes(k) || k === OWNER_LABEL_VAR || k === SESSION_KEY_VAR);
  if (marker) return `\`${marker}=...\` changes who Orchid thinks is calling. Run the command as it is.`;
  const name = commandName(words[0] ?? "");
  const args = words.slice(1);
  // A word Orchid made (xargs' input) may be any name: a glob that is never matched on disk.
  const argWords: Arg[] = args.map((text, k) => {
    const source = sources?.[k + 1] ?? text;
    return dynamic?.[k + 1] && !mayExpand(source) ? { text, source: "*", made: true } : { text, source };
  });
  const hidden = optionMayHide(name, argWords);
  if (hidden && ARCHIVERS.has(name)) return `\`${hidden.text}\` may expand to a name that starts with @ or - once bash expands it (a file named @spec or ${RISKY_LETTER[name]} there, say), which ${name === "zip" ? "zip reads as a file of patterns or an option" : "bsdtar reads as an archive that may list files to read, and tar as an option"}, so Orchid can't tell what ${name} reads or writes. Write ./${hidden.text} instead of ${hidden.text}.`;
  if (hidden && !scope.unseen) return `\`${hidden.text}\` may become an option of ${name} once bash expands it (a file named ${RISKY_LETTER[name] ?? "-t or -u"} there, say), so Orchid can't tell what ${name} does. ${asFileAdvice(hidden.text)}`;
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
  // A hard link to a protected file is the file itself under another name, which no path check sees.
  // What a command hard-links is the table's answer (writes.ts programHardLinks, round 20), find -exec's too.
  const hardLinks = programHardLinks(name, argWords);
  if (typeof hardLinks === "string") return hardLinks;
  // A hard link only a word bash expands may ask for (`cp a.ts "$d/"`, where `$d/` may become -l): the refusal names that word, not a link the line doesn't ask for (#648 review 2).
  const asked = programHardLinks(name, argWords.map((a) => (mayExpand(a.source) ? { text: "x", source: "x" } : a)));
  const maybe = argWords.find((a) => mayExpand(a.source) && mayStartWith(a.source, "-"));
  for (const { source: { text: source }, folder, unplaced } of hardLinks) {
    if (scope.unseen && /[$`]|^<stdin>$/.test(source)) continue;
    if (unplaced && !path.isAbsolute(source)) return `\`${name}\` hard-links ${source} from the folder of each file find finds, which Orchid can't place. Use -exec from a known folder, or absolute paths.`;
    if (underOrchid(source, at.dir, scope.root) || writeProblem(source, at.dir, scope, true) || holdsProtected(source, at.dir, scope)) {
      // rsync's --link-dest hard-links what the folder it names holds into the target.
      if (!folder && typeof asked !== "string" && !asked.some((h) => h.source.text === source) && maybe) {
        const cause = notFollowed(maybe.text, scope.targets);
        return `\`${maybe.text}\` may become an option of ${name} once bash expands it (-l, a hard link), and ${source} is a file Orchid can't place or agents may not write; a hard link would let them. ${cause ? cause.say : `Put -- before the files: \`${name} -- <files>\`.`}`;
      }
      return folder
        ? `\`rsync --link-dest=${source}\` hard-links the files in ${source}, which agents may not write; a hard link would let them. Copy without --link-dest.`
        : `\`${name}\` hard-links ${source}, a file agents may not write; a hard link would let them. Copy its content instead.`;
    }
  }
  // The one table of what a program writes (src/authority/writes.ts), shared with the callback's read-only check.
  const writes = programWrites(name, argWords);
  if (typeof writes === "string") return scope.unseen ? undefined : writes;
  // A word that names another host (`host:file`) is no file here, on any host: the callback refuses it (round 20, remote.ts).
  // A write on another host (`rsync src/ host:x`) is the callback's to refuse; a remote source lands here as its remote path's name (writes.ts).
  const local = localPathWords(words, [words[0] ?? "", ...argWords.map((a) => a.source)]);
  for (const each of writes) {
    if (scope.unseen && each.text === "<stdin>") continue;
    for (const written of each.lands || each.contents ? [each] : readOut(each, at, scope)) {
    if (!local(written.text) || (written.lands && !local(written.lands.target.text))) continue;
    // A move is written whole where what it moves may be a folder (writes.ts treeIf).
    const file = written.treeIf?.some((s) => folderNow(s, at.dir, scope) !== false) ? { ...written, tree: true } : written;
    if (file.unlessFolder && folderNow(file, at.dir, scope) === true) continue;
    if (file.unplaced && !path.isAbsolute(file.text)) return `\`${name}\` writes ${file.text} from the folder of each file find finds, which Orchid can't place. Use -exec from a known folder, or absolute paths.`;
    const problem = file.lands ? landedProblem(file, at.dir, scope) : file.contents ? contentsProblem(file, at.dir, scope) : writtenProblem(file, at.dir, scope, file.tree === true);
    const into = file.lands ? ` (where it lands in ${file.lands.target.text})` : "";
    if (problem) return `\`${name}\` writes ${file.text}${into}: ${problem}`;
    if (file.link?.how === "link" && underOrchid(file.text, at.dir, scope.root)) return `\`ln\` makes a link under .orchid/ (${file.text}); agents make no links in Orchid's state. Write the file itself.`;
    }
  }
  return undefined;
}

const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

/**
 * THE refusal for a line Orchid cannot read (round 13, #317 class 5): the permission callback
 * (src/supervisor/permissions.ts judgeBash) and the hook (shellAuthorityProblem) both give it, since
 * such a line may write anything (`echo x > @(R)OADMAP.md`, `f(){ ...; }; f`).
 */
export const unreadableLine = (detail: string) => `Orchid could not read it (${detail}). Write it as plain commands joined by &&.`;

/** What the walk could not read, for unreadableLine. */
const UNSURE: Record<Unsure, string> = {
  unreadable: "a substitution in it",
  deep: "commands nested too deep",
  unknown: "a script or command whose words are only known when it runs",
  remaps: "a change to what a command name runs: `hash -p`, `alias`, `enable`, BASH_CMDS, BASH_ALIASES, or PS4, which runs before every traced command",
};

/**
 * A refusal that holds only because of the other commands on the line (round 16): said first, plainly,
 * with the fix (split the line), then what Orchid judged. One that holds without them is left as it is.
 */
function becauseOfLine(problem: string, view: DiskView, command: string, alone: string | undefined): string {
  if (alone !== undefined) return problem;
  const others = view.changers.slice(0, 2).map((c) => `\`${c}\``).join(" and ") || "another command";
  return `Another command on this line (${others}) may change the files \`${command.slice(0, 80)}\` uses before it runs, so Orchid judged it without the files there now. Run \`${command.slice(0, 80)}\` on a line of its own, after the other command. Judged that way: ${problem}`;
}

/**
 * Why an agent may not run `command`, or undefined. A line that may run git is first held to the
 * grammar of git-line.ts; shell Orchid cannot read is judged by judgeBash, unless it may run git.
 */
export function shellAuthorityProblem(command: string, scope: ShellScope): string | undefined {
  // One look at the disk for the whole decision (real-path.ts oneLook, #442).
  return everyProblem(shellAuthorityProblems(command, scope));
}

/** Every reason an agent may not run `command` (#598): one refusal names them all. */
export function shellAuthorityProblems(command: string, scope: ShellScope): string[] {
  return oneLook(() => shellDecision(command, scope));
}

/** Several refusals as one, numbered, so the agent fixes them all at once. */
export function everyProblem(problems: readonly string[]): string | undefined {
  const all = [...new Set(problems)];
  return all.length < 2 ? all[0] : `${all.length} things to fix on this line: ${all.map((p, i) => `(${i + 1}) ${p}`).join(" ")}`;
}

/** Whether `command` names a protected file or folder anywhere, quotes aside, or may enter one by a pattern (`cd .g?t`). */
function namesProtected(command: string, scope: ShellScope): boolean {
  const flat = command.replace(/[\\'"]/g, "");
  return /\bcd\s+[^\s;&|]*[*?[{]/.test(flat) || protectedNames(ownerDirection(scope.root)).some((n) => n !== "git" && new RegExp(`(?<![\\w.-])${n.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/\\s]*")}(?![\\w-])`, "i").test(flat));
}

/** Whether a word of `command` is `ln` or rsync (which makes links), or a link on disk. */
function namesLink(command: string, dir: string): boolean {
  return command.split(/[\s;&|()<>'"]+/).some((w) => /^(ln|rsync)$/.test(w) || (dir !== UNKNOWN && w !== "" && lstatSync(path.resolve(dir, w), { throwIfNoEntry: false })?.isSymbolicLink()));
}

function shellDecision(command: string, given: ShellScope): string[] {
  const out: string[] = [];
  const start = given.cwd ?? (given.kind === "worker" ? (given.worktree ?? UNKNOWN) : given.root);
  const unseen = given.sandboxed && given.kind === "worker" && !namesProtected(command, given);
  const scope: ShellScope = { ...given, unseen, linkFree: unseen && !namesLink(command, start), targets: lineTargets(command, start) };
  const parsed = parseShell(command);
  const tmp = given.sandboxed && given.kind === "worker" ? scope.targets : undefined;
  const git = tmp ? sandboxedMayRunGit(command, parsed, start, (w) => inSessionTmp(w, tmp)) : mayRunGit(command, parsed, start);
  if (git) out.push(...gitLineProblems(parsed, git, scope.sandboxed));
  if (!parsed.ok) return out.length ? out : [unreadableLine(parsed.error)];
  // What each command's neighbours on the line may do to the disk before it runs (round 15).
  const line = new LineDisk(command, start).tracker();
  // A sandboxed worker's script in its temp folder runs as `bash ./run.sh` does (#617): the walk can't follow it, and needn't.
  let tmpScript = false;
  const unsure = walkCommands<string | undefined>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      tmpScript = !!tmp && shellOfTmpScript(words, dynamic, (w) => inSessionTmp(w, tmp));
      const view = line.visit(at);
      const problem = commandProblem(words, at, { ...scope, disk: view }, dynamic, sources);
      if (problem) out.push(view !== STEADY ? becauseOfLine(problem, view, words.join(" "), commandProblem(words, at, { ...scope, disk: STEADY }, dynamic, sources)) : problem);
      return undefined;
    },
    // A line Orchid cannot read may write anything: refused here as by the permission callback (round 13).
    (why) => (why === "unknown" && tmpScript ? undefined : git ? UNREADABLE : unreadableLine(UNSURE[why])),
    0,
    (r, at) => {
      const view = line.redirect();
      if (!WRITE_OPS.has(r.op) || /^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) return undefined;
      // bash writes a redirect to the one name its glob matches (`> R*` with only ROADMAP.md there): judged as every name it may be.
      for (const target of readOut({ text: r.target.text, source: r.target.source ?? r.target.text }, at, scope)) {
        const problem = writtenProblem(target, at.dir, { ...scope, disk: view });
        const said = problem ? `\`${r.op} ${r.target.text}\` writes a protected file: ${problem}` : undefined;
        if (said) return void out.push(view !== STEADY ? becauseOfLine(said, view, `${r.op} ${r.target.text}`, writtenProblem(target, at.dir, { ...scope, disk: STEADY })) : said);
      }
      return undefined;
    },
  );
  // The walk stopped there: one reason is enough where the line already has one.
  if (unsure && !out.length) out.push(unsure);
  return out;
}
