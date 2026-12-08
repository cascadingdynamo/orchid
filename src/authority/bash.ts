import { existsSync } from "node:fs";
import path from "node:path";
import { expandPath, UNKNOWN, walkCommands, type Where } from "../shell/walk.js";
import { AGENT_MARKERS } from "./actor.js";
import { configWrites, upstreamWriteProblem } from "./base-source.js";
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

/**
 * Git option names that hand git a program to run (`--exec`, `--open-files-in-pager`,
 * `--upload-pack`, `--extcmd`, `--tool`, `--template` with its hooks ...). Matched by name, so a
 * new option of the same kind is refused too. `--filter` (partial clone) and `--diff-filter` only
 * select objects.
 */
const EXEC_OPTION = /exec|pager|cmd|command|program|tool|editor|filter|upload-pack|receive-pack|template/;
const execOption = (name: string) => name !== "--no-pager" && name !== "--filter" && name !== "--diff-filter" && EXEC_OPTION.test(name.toLowerCase());
/** Short options that take a program, per subcommand. */
const EXEC_SHORT: Record<string, RegExp> = { rebase: /^-[a-zA-Z]*x/, grep: /^-[a-zA-Z]*O/, clone: /^-u/, fetch: /^-u/, "ls-remote": /^-u/, archive: /^-u/, difftool: /^-[a-zA-Z]*x/ };
/** Subcommands that exist to run programs or serve the repository. */
const EXEC_SUBS = new Set(["filter-branch", "difftool", "mergetool", "daemon", "instaweb", "web--browse", "send-email", "http-backend", "shell", "upload-pack", "receive-pack"]);
const EXEC_SUB_ACTIONS: Record<string, string> = { bisect: "run", submodule: "foreach" };

/**
 * Subcommands that write the working tree (or index). The orchestrator runs none of them in the
 * main checkout: `git checkout evil .claude`, `git reset --hard <rev>`, a merge or a stash pop
 * would rewrite protected files there. Its work lands through PRs.
 */
const TREE_WRITERS = new Set(["checkout", "switch", "restore", "reset", "merge", "rebase", "cherry-pick", "revert", "read-tree", "stash", "am", "apply", "pull", "clean", "rm", "mv", "update-index", "checkout-index"]);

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
function readsOnly(sub: string, args: string[]): boolean {
  if (sub === "stash") return ["list", "show"].includes(args[0] ?? "");
  if (sub === "apply") return !args.includes("--apply") && args.some((a) => ["--check", "--stat", "--numstat", "--summary"].includes(a));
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
 * update-ref ...` (#106), so this is decided before git runs; the walker already reads these
 * options, so it adds no parser. A checkout's own `.git` named as `--git-dir` is git's default.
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
 * and a remote's name. Pushing to it, or fetching with it, runs git inside that repository.
 */
function localRepo(word: string, dir: string): string | undefined {
  if (/^file:\/\//i.test(word)) return word.slice("file://".length).replace(/^\/(?=[A-Za-z]:)/, "");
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
 * Options that name a path git writes (#164), by subcommand-independent name: `--output` (the
 * diff family, archive), `--export-marks` (fast-export, fast-import), `--config-file`
 * (maintenance); and folders it writes in: `--output-directory` (format-patch, bugreport,
 * diagnose), `--separate-git-dir` (init, clone), `--object-dir` (commit-graph,
 * multi-pack-index). `--prefix` is a folder only for checkout-index (archive's is a name inside
 * the archive).
 */
const OUTPUT_FILE = new Set(["--output", "--export-marks", "--config-file"]);
const OUTPUT_DIR = new Set(["--output-directory", "--separate-git-dir", "--object-dir"]);
/** Subcommands whose `-o` names an output; elsewhere `-o` is --origin, --push-option, --only. */
const OUTPUT_SHORT: Record<string, "file" | "dir"> = { archive: "file", "index-pack": "file", "format-patch": "dir", bugreport: "dir", diagnose: "dir", mailsplit: "dir" };
/** Options whose value is the next word, so it is not a positional (for the subcommands read below). */
const VALUED = new Set(["-b", "-B", "--branch", "--origin", "--depth", "--deepen", "--reference", "--reference-if-able", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--server-option", "--push-option", "--reason", "-L", "--initial-branch", "--object-format", "--ref-format", "--refmap", "--negotiation-tip", "--recurse-submodules-default", "--bundle-uri", "--revision", "--filter", "--track", "--master", "--type", "--default", "--comment", "--value"]);
const valued = (sub: string, name: string) => VALUED.has(name) || (name === "-o" && ["clone", "push", "fetch", "pull"].includes(sub)) || (sub === "remote" && (name === "-t" || name === "-m"));

/** What a subcommand's positionals name for git to write: files, folders, and local repositories it works in. */
function positionalWrites(sub: string, plain: string[], args: string[]): { files: string[]; dirs: string[]; repos: string[] } {
  const at = (...i: number[]) => i.flatMap((n) => (plain[n] === undefined ? [] : [plain[n]!]));
  const stdout = args.some((a) => a === "-p" || a === "--stdout");
  switch (sub) {
    case "bundle":
      return { files: plain[0] === "create" ? at(1) : [], dirs: [], repos: [] };
    case "init":
      return { files: [], dirs: at(0), repos: [] };
    case "clone":
      return { files: [], dirs: plain.length >= 2 ? at(1) : [], repos: [] };
    case "worktree":
      return { files: [], dirs: plain[0] === "add" ? at(1) : plain[0] === "move" ? at(2) : [], repos: [] };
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
      return { files: [], dirs: [], repos: at(0) };
    case "remote":
      return { files: [], dirs: [], repos: plain[0] === "add" || plain[0] === "set-url" ? at(2) : [] };
    default:
      return { files: [], dirs: [], repos: [] };
  }
}

function gitProblem(words: string[], at: Where, scope: ShellScope): string | undefined {
  let dir = at.dir;
  /** Where git would write the working tree: `-C`, `--work-tree`, or the repository `--git-dir` names. */
  const trees: string[] = [];
  /** The repository and work tree git is pointed at, judged by gitTargetProblem. */
  const targets: { at: string; repository: boolean }[] = [];
  /** Repositories `-c remote.<n>.url=` or `-c url.<base>.insteadOf=` point a remote at. */
  const remotes: string[] = [];
  let i = 1;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const a = words[i]!;
    const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => inline ?? words[++i] ?? "";
    if (flag === "--exec-path" && inline !== undefined) {
      return "`git --exec-path=<dir>` runs git's programs from another place. Run git without it.";
    } else if (flag !== "--exec-path" && flag !== "-c" && flag !== "--config-env" && execOption(flag)) {
      return `\`git ${flag}\` runs a program Orchid never saw. Run git without it.`;
    } else if (flag === "-c" || flag === "--config-env") {
      const v = value();
      const key = v.split("=")[0]!;
      const val = v.slice(key.length + 1);
      if (execKey(key)) return `\`git ${flag} ${key}=...\` makes git run a program Orchid never saw. Run git without it.`;
      if (safeKey(key)) return SAFE_KEY;
      const remote = remoteOfConfig(key, val);
      const worktree = key.toLowerCase() === "core.worktree";
      if (flag === "--config-env" && (worktree || remote !== undefined)) return `\`git --config-env ${key}=...\` takes a place from a variable Orchid cannot read. Name it with -c.`;
      // core.worktree is --work-tree by another name (#164).
      if (worktree) {
        if (!absolute(val)) return RELATIVE_WORKTREE;
        const out = leaves(scope, dir, val);
        if (out) return out;
        const p = expandPath(dir, val);
        trees.push(p);
        targets.push({ at: p, repository: false });
      }
      if (remote !== undefined) remotes.push(remote);
    } else if (flag === "-C") {
      const to = value();
      const out = leaves(scope, dir, to);
      if (out) return out;
      dir = expandPath(dir, to);
    } else if (flag === "--git-dir" || flag === "--work-tree") {
      const to = value();
      const out = leaves(scope, dir, to);
      if (out) return out;
      const p = expandPath(dir, to);
      trees.push(flag === "--git-dir" && p !== UNKNOWN ? path.dirname(p) : p);
      targets.push({ at: p, repository: flag === "--git-dir" });
    } else if (flag === "--namespace" || flag === "--super-prefix" || flag === "--list-cmds") {
      if (inline === undefined) i++;
    }
  }
  for (const t of [{ at: dir, repository: false }, ...targets]) {
    const problem = gitTargetProblem(t.at, scope, t.repository);
    if (problem) return problem;
  }
  const sub = words[i];
  const args = words.slice(i + 1);
  if (sub === undefined) return undefined;
  const runs = `\`git ${sub}\` runs a program Orchid never saw. Run git without it.`;
  if (EXEC_SUBS.has(sub) || (EXEC_SUB_ACTIONS[sub] !== undefined && args.includes(EXEC_SUB_ACTIONS[sub]!))) return runs;
  /** The subcommand's positionals, and the paths its options name for git to write (#164). */
  const plain: string[] = [];
  const outputs: { word: string; folder: boolean }[] = [];
  const repos: string[] = [...remotes];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--") {
      plain.push(...args.slice(k + 1));
      break;
    }
    if (/(^|[^a-z])ext::/i.test(a)) return `\`${a}\`: an ext:: remote runs a program. ${runs}`;
    if (!a.startsWith("-") || a === "-") {
      plain.push(a);
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    const inline = a.startsWith("--") && a.includes("=") ? a.slice(a.indexOf("=") + 1) : undefined;
    if (a.startsWith("--") ? execOption(name) : EXEC_SHORT[sub]?.test(a)) return `\`git ${sub} ${name}\` runs a program Orchid never saw. Run git without it.`;
    if ((sub === "clone" || sub === "submodule") && (name === "-c" || name === "--config")) {
      const v = a.includes("=") && name === "--config" ? a.slice(a.indexOf("=") + 1) : (args[++k] ?? "");
      if (execKey(v.split("=")[0]!)) return `\`git ${sub} ${name} ${v.split("=")[0]}=...\` makes git run a program Orchid never saw. Run git without it.`;
      if (safeKey(v.split("=")[0]!)) return SAFE_KEY;
      continue;
    }
    if (OUTPUT_FILE.has(name) || OUTPUT_DIR.has(name) || (name === "--prefix" && sub === "checkout-index")) {
      outputs.push({ word: inline ?? args[++k] ?? "", folder: !OUTPUT_FILE.has(name) });
    } else if (a.startsWith("-o") && !a.startsWith("--") && OUTPUT_SHORT[sub]) {
      outputs.push({ word: a.length > 2 ? a.slice(2) : (args[++k] ?? ""), folder: OUTPUT_SHORT[sub] === "dir" });
    } else if (name === "--repo" && sub === "push") {
      repos.push(inline ?? args[++k] ?? "");
    } else if (inline === undefined && (a.startsWith("--") || a.length === 2) && valued(sub, name)) {
      k++;
    }
  }
  const named = positionalWrites(sub, plain, args);
  for (const word of named.files) outputs.push({ word, folder: false });
  for (const word of named.dirs) outputs.push({ word, folder: true });
  repos.push(...named.repos);
  if (sub === "config") {
    // `git config core.worktree <dir>`, `remote.<n>.url <path>`, `url.<base>.insteadOf ...`: the same places, kept.
    for (const key of configWrites(args)) {
      const val = plain[plain.indexOf(key) + 1] ?? "";
      if (safeKey(key)) return SAFE_KEY;
      if (key.toLowerCase() === "core.worktree" && val !== "") {
        if (!absolute(val)) return RELATIVE_WORKTREE;
        const problem = gitTargetProblem(expandPath(dir, val), scope, false);
        if (problem) return `\`git config core.worktree\`: ${problem}`;
      }
      const remote = remoteOfConfig(key, val);
      if (remote !== undefined) repos.push(remote);
    }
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
  if (sub === "config") {
    const reads = args.some((a) => CONFIG_READS.has(a));
    // Keys read past the values of flags such as --type (`git config --type bool alias.z ...`).
    const key = configWrites(args).find(execKey);
    if (args.includes("-e") || args.includes("--edit") || args[0] === "edit") return "`git config --edit` opens an editor. Read the config with `git config --get <key>`.";
    if (!reads && key) return `\`git config ${key}\` sets a program git runs. Only the owner changes it.`;
    if (args.some((a) => a.startsWith("--file") || a === "-f" || a.startsWith("--blob")) && !reads) return "`git config --file` writes another config file. Only the owner changes git's config.";
  }
  if (sub === "checkout" || sub === "restore" || sub === "rm" || sub === "mv" || sub === "checkout-index") {
    const dash = args.indexOf("--");
    // Values of options that take one are not paths.
    const opts = new Set(["-s", "--source", "-b", "-B", "--orphan", "--conflict", "--pathspec-from-file", "--prefix"]);
    const plain: string[] = [];
    for (let k = 0; k < (dash < 0 ? args.length : dash); k++) {
      if (opts.has(args[k]!)) k++;
      else if (!args[k]!.startsWith("-")) plain.push(args[k]!);
    }
    if (args.some((a) => a.startsWith("--pathspec-from-file"))) return "`--pathspec-from-file` names paths Orchid cannot read first. Name the paths.";
    const after = dash < 0 ? [] : args.slice(dash + 1);
    // `git checkout <rev> <path>` without `--`: everything after the first word is a path, and the first may be one too.
    const paths = sub === "checkout" && dash < 0 ? plain : [...(sub === "checkout" ? [] : plain), ...after];
    // checkout-index writes `<prefix><path>`: `--prefix=.cla ude/settings.json` is .claude/settings.json (#164).
    const prefixAt = sub === "checkout-index" ? args.findIndex((a) => a === "--prefix" || a.startsWith("--prefix=")) : -1;
    const prefix = prefixAt < 0 ? "" : args[prefixAt]!.includes("=") ? args[prefixAt]!.slice("--prefix=".length) : (args[prefixAt + 1] ?? "");
    for (const p of paths.map((p) => prefix + p)) {
      const problem = writeProblem(p, dir, scope, true);
      if (problem) return `\`git ${sub} ${p}\` rewrites a protected file: ${problem}`;
    }
  }
  if ([dir, ...trees].some((d) => d === UNKNOWN || inMainCheckout(scope.root, d))) {
    const upstream = upstreamWriteProblem(sub, args, scope.base ?? "main");
    if (upstream) return upstream;
  }
  if (scope.kind === "orchestrator" && TREE_WRITERS.has(sub) && !readsOnly(sub, args) && !fastForwardToBase(sub, args, scope) && [dir, ...trees].some((d) => inMainCheckout(scope.root, d))) {
    return `\`git ${sub}\` rewrites files in the main checkout, which is the owner's. Do the work in a stream's worktree; it lands through a PR (orchid stream pr). To bring the checkout up to date: \`git fetch ${scope.remote ?? "origin"} ${scope.base ?? "main"}\` then \`git merge --ff-only ${scope.remote ?? "origin"}/${scope.base ?? "main"}\`.`;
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

function commandProblem(words: string[], at: Where, scope: ShellScope): string | undefined {
  const env = Object.keys(at.env);
  const marker = env.find((k) => (AGENT_MARKERS as readonly string[]).includes(k) || k === "ORCHID_ACTOR");
  if (marker) return `\`${marker}=...\` changes who Orchid thinks is calling. Run the command as it is.`;
  const gitVar = env.find((k) => GIT_ENV.test(k));
  if (gitVar) return `\`${gitVar}=...\` can make git run a program or use another repository. Run git without it.`;
  const name = path.basename(words[0] ?? "");
  const args = words.slice(1);
  if (name === "env" && args.some((a) => /^-[a-zA-Z]*[ui]|^--unset|^--ignore-environment|^-$/.test(a))) {
    return "`env -u` and `env -i` drop the variables that tell Orchid who is calling. Run the command as it is.";
  }
  if (name === "env") {
    const c = args.findIndex((a) => a === "-C" || a.startsWith("--chdir"));
    if (c >= 0) {
      const out = leaves(scope, at.dir, args[c]!.includes("=") ? args[c]!.split("=")[1] : args[c + 1]);
      if (out) return out;
    }
  }
  if ((name === "unset" || name === "export") && args.some((a) => /^ORCHID_|^GIT_/.test(a) || (name === "export" && a === "-n"))) {
    return `\`${name}\` of Orchid's or git's variables changes who Orchid thinks is calling. Leave them as they are.`;
  }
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

const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

/** Why an agent may not run `command`, or undefined. Shell Orchid cannot read is judged by judgeBash. */
export function shellAuthorityProblem(command: string, scope: ShellScope): string | undefined {
  const start = scope.cwd ?? (scope.kind === "worker" ? (scope.worktree ?? UNKNOWN) : scope.root);
  return walkCommands<string | undefined>(
    command,
    start,
    (words, at) => commandProblem(words, at, scope),
    () => undefined,
    0,
    (r, at) => {
      if (!WRITE_OPS.has(r.op) || /^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) return undefined;
      const problem = writeProblem(r.target.text, at.dir, scope);
      return problem ? `\`${r.op} ${r.target.text}\` writes a protected file: ${problem}` : undefined;
    },
  );
}
