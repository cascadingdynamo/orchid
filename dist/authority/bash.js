import { existsSync } from "node:fs";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { braceWords, extglobAt, globEscape, globUnescape, mayExpand, mayExpandPastTilde, mayStartWith, meetName, unmarked } from "../shell/glob.js";
import { mayHave, readings, surelyHas } from "../shell/options.js";
import { parseShell } from "../shell/shell.js";
import { ANY_VARIABLE, assignedVariables, driveRelativeWord, expandPath, UNKNOWN, walkCommands } from "../shell/walk.js";
import { sedOnlyPrints } from "../supervisor/readonly.js";
import { AGENT_MARKERS } from "./actor.js";
import { configWrites, upstreamWriteProblem } from "./base-source.js";
import { execOption, GIT_COMMANDS, gitSubcommand, lfsKind, parseGitArgs } from "./git-args.js";
import { gitLineProblem, isGit, mayRunGit } from "./git-line.js";
import { PROTECTED_FILES, PROTECTED_NAMES, SETTINGS_NAME, shellWriteProblem } from "./paths.js";
import { pathKey, real, tryReal, UnresolvablePath } from "./real-path.js";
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
const execKey = (key) => EXEC_KEYS.some((re) => re.test(key.toLowerCase()));
/** `safe.*` decides which repositories git trusts; agents' git runs with safe.bareRepository=explicit (src/git/safe.ts, #164). */
const safeKey = (key) => /^safe\./i.test(key);
const SAFE_KEY = "`safe.*` decides which repositories git trusts; Orchid sets it for agents' git. Run git without changing it.";
/** A relative core.worktree is read from the repository git finds, which the check does not look for: it must be absolute. */
const RELATIVE_WORKTREE = "A relative core.worktree is read from the repository's folder, which Orchid does not look up. Give it as an absolute path, or use --work-tree=<dir>.";
const absolute = (p) => path.isAbsolute(p) || /^~/.test(p);
/** Variables that make git run a program, read other config, or work on another repository; Windows reads `git_dir` as GIT_DIR. */
const gitVariable = (name) => /^GIT_/.test(process.platform === "win32" ? name.toUpperCase() : name);
/** `git config` modes that only read. */
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--show-origin", "--show-scope", "--name-only", "get", "list"]);
/** Whether `p` is in `dir`, links followed; a path that cannot be resolved is in nothing. */
function insideDir(dir, p) {
    if (p === UNKNOWN)
        return false;
    const top = tryReal(dir);
    const at = tryReal(p);
    if (top === undefined || at === undefined)
        return false;
    const rel = path.relative(top, at);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
/** The path a word names from `dir`, or the word itself when Orchid cannot tell (judged by name). */
function resolve(dir, word) {
    const p = expandPath(dir, word);
    return p === UNKNOWN ? word : real(p);
}
/** Whether `word` (from `dir`) lands under the main checkout's `.orchid/`; unknown or unresolvable counts when the name says so or it cannot be told. */
function underOrchid(word, dir, root) {
    const p = expandPath(dir, word);
    if (p === UNKNOWN)
        return /(^|\/)\.orchid(\/|$)/.test(word);
    const top = tryReal(root);
    const at = tryReal(p);
    if (top === undefined || at === undefined)
        return true;
    const rel = path.relative(top, at).split(path.sep);
    return pathKey(rel[0] ?? "") === ".orchid";
}
/** What a folder must not hold when it is hard-linked whole: Orchid's state and the owner's files. */
const HELD = [".orchid", ".git", "orchid.config.json", "ROADMAP.md", ".claude/settings.json", ".claude/settings.local.json"];
/** Whether `word` (from `dir`) is a folder holding one of HELD in the main checkout or the worktree (`.`, `.claude`, a parent). */
function holdsProtected(word, dir, scope) {
    const p = expandPath(dir, word);
    if (p === UNKNOWN)
        return true;
    const at = tryReal(p);
    if (at === undefined)
        return true;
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
function unplaceable(word) {
    if (!driveRelativeWord(word))
        return undefined;
    return `\`${word}\` is a drive-relative path, so Orchid cannot tell where it lands. Git Bash reads an unquoted \\ as an escape (C:\\Users becomes C:Users): quote the path or write it with forward slashes.`;
}
/** A settings file's name (`settings.json`), for judging a folder that may be a `.claude`: one would land in it. */
const SETTINGS_FILE = SETTINGS_NAME.replace("*", "");
/**
 * Why writing `word` from `dir` is refused: the file itself, or, `asTree`, a folder written whole (a
 * restore, a recursive copy): a `.claude` folder anywhere, which a settings file would land in, or
 * one that holds a protected file.
 */
function writeProblem(word, dir, scope, asTree = false) {
    const unplaced = unplaceable(word);
    if (unplaced)
        return unplaced;
    let file;
    try {
        file = resolve(dir, word);
    }
    catch (e) {
        if (e instanceof UnresolvablePath)
            return e.message;
        throw e;
    }
    const direct = shellWriteProblem(file, scope);
    if (direct || !asTree)
        return direct;
    const settings = shellWriteProblem(path.join(file, SETTINGS_FILE), scope);
    if (settings || !path.isAbsolute(file) || !existsSync(file))
        return settings;
    // A directory (`git checkout -- .`) restores everything under it, the protected files too.
    for (const name of [...PROTECTED_FILES, "ROADMAP.md"]) {
        const under = path.join(file, name);
        if (existsSync(under)) {
            const p = shellWriteProblem(under, scope);
            if (p)
                return p;
        }
    }
    return undefined;
}
const positional = (args) => args.filter((a) => !a.startsWith("-"));
/** Subcommands that exist to run programs or serve the repository. */
// `git remote-ext <remote> <command>` runs the command (an ext:: remote by another name).
const EXEC_SUBS = new Set(["filter-branch", "difftool", "mergetool", "daemon", "instaweb", "web--browse", "send-email", "http-backend", "shell", "upload-pack", "receive-pack", "remote-ext"]);
const EXEC_SUB_ACTIONS = { bisect: "run", submodule: "foreach" };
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
function fastForwardToBase(sub, args, scope) {
    const remote = scope.remote ?? "origin";
    const base = scope.base ?? "main";
    const opts = args.filter((a) => a.startsWith("-"));
    const rest = args.filter((a) => !a.startsWith("-"));
    if (!opts.includes("--ff-only") || opts.some((o) => !["--ff-only", "-q", "--quiet"].includes(o)))
        return false;
    if (sub === "merge")
        return rest.length === 1 && (rest[0] === `${remote}/${base}` || rest[0] === `refs/remotes/${remote}/${base}`);
    // Named in full: a bare pull follows main's upstream config, which an agent could point elsewhere (#89).
    if (sub === "pull")
        return rest.length === 2 && rest[0] === remote && rest[1] === base;
    return false;
}
/** The read-only forms of those subcommands. */
function readsOnly(sub, args, read) {
    if (sub === "stash")
        return ["list", "show"].includes(args[0] ?? "");
    if (sub === "apply")
        return patchProblem(sub, read) === undefined;
    if (sub === "lfs track")
        return args.length === 0;
    if (sub === "clean")
        return args.some((a) => a === "--dry-run" || /^-[a-zA-Z]*n/.test(a)) && !args.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force");
    return false;
}
/** Whether `dir` is in the main checkout, and not in a worktree nested inside it. Unknown counts as the main checkout. */
function inMainCheckout(root, dir) {
    if (dir === UNKNOWN)
        return true;
    const top = tryReal(root);
    const at = tryReal(dir);
    // A place that cannot be resolved counts as the main checkout, like an unknown one.
    if (top === undefined || at === undefined)
        return true;
    if (!insideDir(root, dir))
        return false;
    for (let d = at; d !== top && d.startsWith(top); d = path.dirname(d)) {
        if (existsSync(path.join(d, ".git")))
            return false;
    }
    return true;
}
/** A worker's directory change that leaves its worktree. */
function leaves(scope, dir, to) {
    if (scope.kind !== "worker" || !scope.worktree || to === undefined)
        return undefined;
    const target = to === "-" ? UNKNOWN : expandPath(dir, to);
    if (insideDir(scope.worktree, target))
        return undefined;
    return `\`${to}\` is outside your worktree (${scope.worktree}). Workers stay in their own worktree: Orchid tells agents apart by it.`;
}
/**
 * Why git working on `target` is refused (#131): its directory (`-C`, `cd X && git`), the
 * repository `--git-dir` names, or `--work-tree`, under a protected path is a write there, as a
 * redirect into it would be. Native Windows has no OS sandbox to refuse `git -C .orchid/backup.git
 * update-ref ...` (#106), so this is decided before git runs, from the options git-args.ts reads.
 * A checkout's own `.git` named as `--git-dir` is git's default.
 */
function gitTargetProblem(target, scope, repository) {
    if (target === UNKNOWN)
        return undefined;
    if (repository) {
        const own = [scope.root, scope.worktree].flatMap((c) => (c ? [tryReal(path.join(c, ".git"))] : []));
        if (own.includes(tryReal(target)) && tryReal(target) !== undefined)
            return undefined;
    }
    // Judged as a file directly in it: `.orchid/plans` is the orchestrator's, `.orchid/backup.git` is not.
    const problem = writeProblem(path.join(target, "_"), path.parse(target).root, scope);
    return problem ? `git would work in ${target} and write there: ${problem.replace("/_ ", " ")}` : undefined;
}
/** gitTargetProblem for a word as written: a place Orchid cannot locate (`cd -` before it) is judged by its name. */
function repoProblem(word, dir, scope, repository) {
    const unplaced = unplaceable(word);
    if (unplaced)
        return unplaced;
    const p = expandPath(dir, word);
    if (p !== UNKNOWN)
        return gitTargetProblem(p, scope, repository);
    const problem = writeProblem(`${word}/_`, dir, scope);
    return problem ? `git would work in ${word} and write there: ${problem}` : undefined;
}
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
function localRepo(word, dir) {
    if (/^file:\/\//i.test(word)) {
        let w;
        try {
            w = decodeURIComponent(word);
        }
        catch {
            return { refused: `\`${word}\` does not percent-decode cleanly, so Orchid cannot tell which repository git would open. Write the path plainly.` };
        }
        const [, host, rest] = /^file:\/\/([^/]*)(.*)$/is.exec(w);
        if (host === "")
            return { paths: [rest.replace(/^\/(?=[A-Za-z]:)/, "") || "/"] };
        if (/^[A-Za-z]:/.test(host))
            return { paths: [host + rest, rest || "/"] };
        return { refused: `\`${word}\` names the host ${host}: Git for Windows opens it as the network path \\\\${host}\\..., which Orchid cannot place. Write the local path with file:/// (three slashes).` };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word))
        return undefined;
    // Git for Windows reads a one-letter host as a drive (`C:x` is a path, not ssh), on any OS here.
    if (!/^[A-Za-z]:/.test(word) && /^[^/\\]*:/.test(word))
        return undefined;
    if (/^[A-Za-z]:(?![\\/])/.test(word))
        return { refused: `\`${word}\`: Git for Windows reads a one-letter host as a drive, so this is the drive-relative path ${word}, not an ssh remote, and Orchid cannot tell where it lands. Use an ssh host of two or more letters, ssh://, or a full path.` };
    if (/[\\/]/.test(word) || /^[A-Za-z]:/.test(word) || word === "." || word === "..")
        return { paths: [word] };
    const p = expandPath(dir, word);
    return p !== UNKNOWN && existsSync(p) ? { paths: [word] } : undefined;
}
/** The repository a config key and value point a remote at: `remote.<n>.url`'s value. */
function remoteOfConfig(key, value) {
    return /^remote\..+\.(url|pushurl)$/i.test(key) ? value : undefined;
}
/**
 * `url.<base>.insteadOf` and `pushInsteadOf` rewrite every URL git opens that starts with another
 * prefix (#183 review): `url./.insteadOf=https://x/` turns `https://x/<path>` into a local path,
 * which the check read as a URL. No agent sets them, for any base, wherever config is set.
 */
const rewriteKey = (key) => /^url\..*\.(insteadof|pushinsteadof)$/i.test(key);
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
function patchProblem(sub, read) {
    if (sub === "am")
        return read.plain.length === 0 && read.options.length > 0 && read.options.every((o) => AM_STEPS.has(o.name)) ? undefined : PATCH_WRITES;
    const reports = new Set();
    for (const o of read.options) {
        if (APPLY_WRITES.has(o.name))
            return PATCH_WRITES;
        if (APPLY_REPORTS.includes(o.name))
            reports.add(o.name);
        // `--no-<x>`, abbreviated as git allows (`--no-n` is --no-numstat), turns a report off.
        else if (o.name.startsWith("--no-"))
            for (const r of APPLY_REPORTS)
                if (r.startsWith(`--${o.name.slice(5)}`))
                    reports.delete(r);
    }
    return reports.size ? undefined : PATCH_WRITES;
}
/** What a subcommand's positionals name for git to write: files, folders, and local repositories it works in. */
function positionalWrites(sub, plain, stdout) {
    const at = (...i) => i.flatMap((n) => (plain[n] === undefined ? [] : [plain[n]]));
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
function gitProblem(words, at, scope) {
    let dir = at.dir;
    /** Where git would write the working tree: `-C`, `--work-tree`, core.worktree, or the repository `--git-dir` names. */
    const trees = [];
    /** The repository and work tree git is pointed at, judged by gitTargetProblem. */
    const targets = [];
    /** Local repositories git works in: remotes named by word, `--repo`, or config. */
    const repos = [];
    /** Paths git writes, named by options or positionals. */
    const outputs = [];
    /** A config setting: `how` is the option that sets it for this run, or "config" for `git config`, which keeps it. */
    const setting = (how, key, val, reads = false) => {
        if (execKey(key) && !reads)
            return how === "config" ? `\`git config ${key}\` sets a program git runs. Only the owner changes it.` : `\`git ${how} ${key}=...\` makes git run a program Orchid never saw. Run git without it.`;
        if (safeKey(key))
            return SAFE_KEY;
        if (rewriteKey(key) && !reads)
            return REWRITE_KEY;
        const remote = remoteOfConfig(key, val);
        const worktree = key.toLowerCase() === "core.worktree";
        if (how === "--config-env" && (worktree || remote !== undefined))
            return `\`git --config-env ${key}=...\` takes a place from a variable Orchid cannot read. Name it with -c.`;
        // core.worktree is --work-tree by another name (#164); `git config --unset` names no place.
        if (worktree && !(how === "config" && val === "")) {
            if (!absolute(val))
                return RELATIVE_WORKTREE;
            if (how === "config") {
                const problem = gitTargetProblem(expandPath(dir, val), scope, false);
                if (problem)
                    return `\`git config core.worktree\`: ${problem}`;
            }
            else {
                const out = leaves(scope, dir, val);
                if (out)
                    return out;
                const p = expandPath(dir, val);
                trees.push(p);
                targets.push({ at: p, repository: false });
            }
        }
        if (remote !== undefined)
            repos.push(remote);
        return undefined;
    };
    const pair = (kv) => [kv.split("=")[0], kv.slice(kv.split("=")[0].length + 1)];
    const head = parseGitArgs(words.slice(1));
    // Git refuses an option it does not know; the check cannot tell where the subcommand starts after one.
    if (head.unknown.length)
        return `\`git ${head.unknown[0]}\` is not one of git's own options, so Orchid cannot tell what git would run after it. Run git without it.`;
    // Git changes directory at each -C as it reads it, so `--bare` takes the directory of that moment; a
    // relative --git-dir or --work-tree is read later, from the last -C (#164 review).
    for (const o of head.options) {
        const unplaced = ["-C", "--git-dir", "--work-tree", "--shallow-file"].includes(o.name) ? unplaceable(o.value ?? "") : undefined;
        if (unplaced)
            return `\`git ${o.name}\`: ${unplaced}`;
    }
    for (const o of head.options) {
        if (o.name === "-C") {
            const out = leaves(scope, dir, o.value ?? "");
            if (out)
                return out;
            dir = expandPath(dir, o.value ?? "");
        }
        else if (o.name === "--bare") {
            targets.push({ at: dir, repository: true });
        }
    }
    for (const o of head.options) {
        const v = o.value ?? "";
        if (o.name === "--exec-path") {
            if (o.value !== undefined)
                return "`git --exec-path=<dir>` runs git's programs from another place. Run git without it.";
        }
        else if (o.name === "-c" || o.name === "--config-env") {
            const problem = setting(o.name, ...pair(v));
            if (problem)
                return problem;
        }
        else if (o.name === "--git-dir" || o.name === "--work-tree") {
            const out = leaves(scope, dir, v);
            if (out)
                return out;
            const p = expandPath(dir, v);
            trees.push(o.name === "--git-dir" && p !== UNKNOWN ? path.dirname(p) : p);
            targets.push({ at: p, repository: o.name === "--git-dir" });
        }
        else if (o.name === "--shallow-file") {
            outputs.push({ word: v, folder: false });
        }
        else if (o.name !== "--list-cmds" && execOption(o.name)) {
            return `\`git ${o.name}\` runs a program Orchid never saw. Run git without it.`;
        }
    }
    for (const t of [{ at: dir, repository: false }, ...targets]) {
        const problem = gitTargetProblem(t.at, scope, t.repository);
        if (problem)
            return problem;
    }
    let sub = gitSubcommand(words[1 + head.end]);
    if (sub === undefined)
        return undefined;
    let words2 = words.slice(2 + head.end);
    if (sub === "lfs") {
        // git-lfs's own subcommands, judged as `lfs <name>` (git-args.ts).
        if (lfsKind(words2) === undefined)
            return `\`git lfs${words2[0] === undefined ? "" : ` ${words2[0]}`}\` installs hooks, rewrites config or history, or is not one Orchid knows. Agents run git lfs's reads and pull, fetch, checkout, track and untrack; ask the owner for the rest.`;
        sub = `lfs ${words2[0]}`;
        words2 = words2.slice(1);
    }
    else if (!GIT_COMMANDS.has(sub)) {
        // An alias, or a git-<name> program on PATH, runs what Orchid cannot read.
        return `\`git ${sub}\` is not a git command Orchid knows: an alias or a program named git-${sub} would run what Orchid cannot see. Run the git command it stands for.`;
    }
    const runs = `\`git ${sub}\` runs a program Orchid never saw. Run git without it.`;
    // ext:: runs a program; fd:: talks over a file descriptor Orchid cannot see. In any word, `-c` values too.
    const ext = words.slice(1).find((a) => /(^|[^a-z])(ext|fd)::/i.test(a));
    if (ext)
        return `\`${ext}\`: an ext:: or fd:: remote runs a program or talks to one Orchid never saw. ${runs}`;
    const read = parseGitArgs(words2, sub);
    const { plain } = read;
    /** The arguments with options under their full names, for the checks that match them by name. */
    const args = read.argv;
    if (EXEC_SUBS.has(sub) || (EXEC_SUB_ACTIONS[sub] !== undefined && plain.includes(EXEC_SUB_ACTIONS[sub])))
        return runs;
    const has = (...names) => read.options.some((o) => names.includes(o.name));
    let prefix = "";
    for (const o of read.options) {
        const v = o.value ?? "";
        if (execOption(o.name))
            return `\`git ${sub} ${o.name}\` runs a program Orchid never saw. Run git without it.`;
        if (o.name === "--config" && sub === "clone") {
            const problem = setting(`${sub} ${o.name}`, ...pair(v));
            if (problem)
                return problem;
        }
        else if (OUTPUT_FILE.has(o.name) || OUTPUT_DIR.has(o.name)) {
            outputs.push({ word: v, folder: OUTPUT_DIR.has(o.name) });
        }
        else if (o.name === "--prefix" && sub === "checkout-index") {
            // checkout-index writes `<prefix><path>`: `--prefix=.cla ude/settings.json` is .claude/settings.json (#164).
            outputs.push({ word: v, folder: true });
            prefix = v;
        }
        else if ((o.name === "--to" && sub === "lfs checkout") || (o.name === "--file" && sub === "credential-store")) {
            outputs.push({ word: v, folder: false });
        }
        else if (o.name === "--repo" && sub === "push") {
            repos.push(v);
        }
    }
    const named = positionalWrites(sub, plain, has("--stdout"));
    for (const word of named.files)
        outputs.push({ word, folder: false });
    for (const word of named.dirs)
        outputs.push({ word, folder: true });
    repos.push(...named.repos);
    if (sub === "config") {
        if (has("--edit") || plain[0] === "edit")
            return "`git config --edit` opens an editor. Read the config with `git config --get <key>`.";
        const reads = args.some((a) => CONFIG_READS.has(a));
        // `git config core.worktree <dir>`, `remote.<n>.url <path>`, `url.<base>.insteadOf ...`: the same places, kept.
        for (const key of configWrites(args)) {
            const problem = setting("config", key, plain[plain.indexOf(key) + 1] ?? "", reads);
            if (problem)
                return problem;
        }
        // `--rename-section foo url./` moves keys into a url section: an insteadOf by another road.
        if ((has("--rename-section", "--copy-section") || ["rename-section", "copy-section"].includes(plain[0] ?? "")) && plain.some((a) => /^url\./i.test(a)))
            return REWRITE_KEY;
        if (has("--file", "--blob") && !reads)
            return "`git config --file` writes another config file. Only the owner changes git's config.";
    }
    for (const o of outputs) {
        const problem = o.folder ? repoProblem(o.word, dir, scope, false) : writeProblem(o.word, dir, scope);
        if (problem)
            return `\`git ${sub}\` writes ${o.word}: ${problem}`;
    }
    for (const word of repos) {
        const local = localRepo(word, dir);
        if (local && "refused" in local)
            return `\`git ${sub}\`: ${local.refused}`;
        for (const p of local?.paths ?? []) {
            const problem = repoProblem(p, dir, scope, true);
            if (problem)
                return `\`git ${sub}\` with the local repository ${word}: ${problem}`;
        }
    }
    if (CHECKOUT_FAMILY.has(sub)) {
        if (has("--pathspec-from-file"))
            return "`--pathspec-from-file` names paths Orchid cannot read first. Name the paths.";
        const before = read.dashdash < 0 ? plain : plain.slice(0, read.dashdash);
        const after = read.dashdash < 0 ? [] : plain.slice(read.dashdash);
        // `git checkout <rev> <path>` without `--`: everything after the first word is a path, and the first may be one too.
        const paths = sub === "checkout" && read.dashdash < 0 ? before : [...(sub === "checkout" ? [] : before), ...after];
        for (const p of paths.map((p) => prefix + p)) {
            const problem = writeProblem(p, dir, scope, true);
            if (problem)
                return `\`git ${sub} ${p}\` rewrites a protected file: ${problem}`;
        }
    }
    if ([dir, ...trees].some((d) => d === UNKNOWN || inMainCheckout(scope.root, d))) {
        const upstream = upstreamWriteProblem(sub, args, scope.base ?? "main");
        if (upstream)
            return upstream;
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
        if (problem)
            return problem;
    }
    // checkout-index --all and --stdin write every tracked file (or the ones stdin names), as `git restore .` does.
    if (sub === "checkout-index" && has("--all", "--stdin")) {
        const problem = writeProblem(`${prefix}.`, dir, scope, true);
        if (problem)
            return `\`git checkout-index ${has("--all") ? "--all" : "--stdin"}\` rewrites every tracked file, the protected ones too: ${problem}`;
    }
    return undefined;
}
/** The words that are no option: an option word bash may rewrite was refused before (optionMayHide). */
const operands = (args) => args.filter((a) => !a.text.startsWith("-"));
/**
 * Programs that write the files named in their arguments, and which arguments those are, each with
 * its glob source, judged by writtenProblem (round 12); or why Orchid can't tell what they write
 * (round 13). The option words they read are as written: commandProblem refuses first a word bash
 * may turn into one of their options (optionMayHide).
 */
const WRITERS = {
    tee: (a) => operands(a),
    cp: (a) => copyWrites("cp", a),
    install: (a) => copyWrites("install", a),
    rsync: (a) => copyWrites("rsync", a),
    ln: (a) => copyWrites("ln", a),
    mv: (a) => copyWrites("mv", a),
    rm: (a) => operands(a),
    unlink: (a) => operands(a),
    shred: (a) => operands(a),
    truncate: (a) => operands(a),
    touch: () => [],
    dd: (a) => ddWrites(a),
    sed: (a) => sedWrites(a),
    perl: (a) => (a.some((x) => /^-[a-zA-Z]*i/.test(x.text)) ? operands(a) : []),
};
/** An option's value as a word: its text and its glob source (src/shell/options.ts). */
const valueArg = (o) => ({ text: o.value ?? "", source: o.valueSource ?? o.value ?? "" });
/** The options of one reading that may be any of `names`. */
const given = (options, names) => options.filter((o) => o.could.some((c) => names.includes(c)));
/**
 * THE ONE READING of what cp, mv, ln, install and rsync write (round 13), by the shared option reader
 * (src/shell/options.ts readings: every way the program may read its options, `-t.claude`,
 * `-at.claude`, `--target=` and `--target-dir=` as getopt reads them; rsync's `-t` is --times and its
 * last operand the target). A write into a folder is a write under it: each source lands in the target
 * as `<target>/<its name>`, and that path is judged, so `cp settings.json .claude/` is judged as
 * `.claude/settings.json`. The target itself is judged too, since it may not be a folder (`cp a b`).
 * A source whose name a glob makes lands as that glob in the target (`cp ./R* docs/` may write
 * docs/ROADMAP.md); one whose contents land (`src/.`, rsync's `src/`) makes the target a folder
 * written whole, refused when it is or holds a protected place (contentsProblem). Also: mv's sources (it removes them), backups named with
 * -S/--suffix, cp --parents' whole path, ln's one operand (a link in `.`), install -d's folders, and
 * rsync's folders and files beside the target (-T, --backup-dir, --partial-dir, --log-file, batches).
 */
function copyWrites(name, args) {
    const out = [];
    const rsync = name === "rsync";
    for (const read of readings(name, args)) {
        const writes = [];
        const ops = read.operandWords;
        const recursive = name === "mv" || given(read.options, ["-r", "-R", "-a", "--recursive", "--archive"]).length > 0;
        const named = rsync ? [] : given(read.options, ["-t", "--target-directory"]).map(valueArg);
        let targets = named;
        let sources = ops;
        if (!named.length) {
            if (ops.length >= 2) {
                targets = [ops.at(-1)];
                sources = ops.slice(0, -1);
            }
            else if (name === "ln" && ops.length === 1)
                targets = [{ text: ".", source: "." }];
            else {
                // One operand and no target: cp and mv fail, install -d makes it. Judged as written either way.
                writes.push(...ops);
                sources = [];
            }
        }
        if (name === "install" && given(read.options, ["-d", "--directory"]).length) {
            out.push(...ops);
            continue;
        }
        if (rsync) {
            targets = [...targets, ...given(read.options, ["-T", "--temp-dir", "--backup-dir", "--partial-dir"]).map(valueArg)];
            writes.push(...given(read.options, ["--log-file", "--write-batch", "--only-write-batch"]).map(valueArg));
        }
        // mv removes what it moves.
        if (name === "mv")
            writes.push(...sources);
        const noTarget = !rsync && given(read.options, ["-T", "--no-target-directory"]).length > 0;
        const parents = name === "cp" && given(read.options, ["--parents"]).length > 0;
        for (const t of targets) {
            // The target itself: written whole with -T, or by a recursive copy when it is not there yet.
            writes.push({ ...t, tree: recursive || noTarget });
            if (noTarget)
                continue;
            for (const s of sources) {
                const landed = landing(t, s, parents, rsync);
                if (typeof landed === "string")
                    return landed;
                writes.push(...landed.map((l) => (l === "contents" ? { ...t, contents: true } : { ...l, tree: recursive, into: t.text })));
            }
        }
        // A backup is the written name with the suffix after it (`cp -b -S .md a.ts ROADMAP`).
        for (const suffix of given(read.options, ["-S", "--suffix"]).map(valueArg)) {
            for (const w of [...writes])
                writes.push({ text: w.text + suffix.text, source: w.source + suffix.source, ...(w.into ? { into: w.into } : {}) });
        }
        out.push(...writes);
    }
    return out;
}
/**
 * Where source `s` lands in target `t`: `<t>/<its last name>`, for each word bash makes of its braces;
 * "contents" when its contents land there (`.`, `..`, `/`, or rsync's trailing `/`); `<t>/<s>` with
 * cp --parents. A glob in the name stays a glob, judged as every protected name it may be.
 */
function landing(t, s, parents, rsync) {
    const alts = braceWords(s.source);
    if (alts === undefined)
        return `\`${s.text}\` makes too many names once bash expands its braces, so Orchid can't tell what lands in ${t.text}. Name the files one by one.`;
    const folder = t.source.replace(/\/+$/, "");
    return alts.map((alt) => {
        const names = alt.split("/").filter((p) => p !== "");
        const last = names.at(-1) ?? "";
        if (!parents && (last === "" || last === "." || last === ".." || (rsync && alt.endsWith("/"))))
            return "contents";
        const source = `${folder}/${parents ? names.join("/") : last}`;
        return { text: globUnescape(source), source };
    });
}
/**
 * dd's writes (round 13): its `of=` operand. dd reads its operands as text (`of=x`), so a word bash
 * may rewrite (`o{f,f}=x`, `{of=x,if=y}`, `of?x`) may become any operand: refused whole.
 */
function ddWrites(args) {
    const expands = args.find((a) => mayExpand(a.source));
    if (expands)
        return `\`${expands.text}\` may become another dd operand once bash expands it (\`o{f,f}=x\` is of=x), so Orchid can't tell what dd writes. Write dd's operands out, quoted.`;
    return args.filter((x) => x.text.startsWith("of=")).map((x) => ({ text: x.text.slice(3), source: x.source.slice(x.source.indexOf("=") + 1) }));
}
/**
 * sed's writes (round 13), read both as GNU sed and as BSD sed (src/shell/options.ts): with -i, the
 * files it edits and their backups (`-i.bak`, `-i'bak/*'`); and the files its script writes with
 * `w`, `W` or the s///w flag (sedScriptWrites). A script Orchid can't read (-f, a word bash may
 * rewrite) or can't read reliably, holding w, W or e, is refused, unless the script only prints
 * (sedOnlyPrints) or --sandbox (GNU), which refuses w, r and e, is given.
 */
function sedWrites(args) {
    const out = [];
    for (const read of readings("sed", args)) {
        const scripts = given(read.options, ["-e", "--expression"]).map(valueArg);
        const files = given(read.options, ["-f", "--file"]);
        let operands = read.operandWords;
        if (!scripts.length && !files.length && operands.length) {
            scripts.push(operands[0]);
            operands = operands.slice(1);
        }
        const sandbox = given(read.options, ["--sandbox"]).length > 0;
        if (!sandbox) {
            if (files.length)
                return `\`sed ${files[0].could[0]}\` reads its script from a file Orchid can't see, and a script may write files (w). Write the script out with -e.`;
            const unseen = scripts.find((x) => mayExpand(x.source) && !sedRefusesStart(x.source));
            if (unseen)
                return `\`${unseen.text}\` is where sed reads its script, and bash may rewrite it, so Orchid can't tell whether it writes files (w). Write the script out in quotes.`;
            const script = scripts.map((x) => x.text).join("\n");
            if (!sedOnlyPrints(script)) {
                const named = sedScriptWrites(script);
                if (named === undefined && /[wWe]/.test(script))
                    return "Orchid can't read this sed script reliably, and it may write a file (w, W, s///w) or run a command (e). Write the script plainly, or give the file to write after w on its own line.";
                for (const file of named ?? [])
                    out.push({ text: file, source: globEscape(file) });
            }
        }
        const inPlace = given(read.options, ["-i", "-I", "--in-place"]);
        if (!inPlace.length)
            continue;
        for (const file of operands) {
            out.push(file);
            for (const o of inPlace) {
                const suffix = valueArg(o);
                if (mayExpand(suffix.source))
                    return `\`${suffix.text}\` is sed's backup suffix, and bash may rewrite it, so Orchid can't tell where sed writes the backup. Write the suffix out in quotes.`;
                if (suffix.text === "")
                    continue;
                if (!suffix.text.includes("*")) {
                    out.push({ text: file.text + suffix.text, source: file.source + suffix.source });
                    continue;
                }
                // GNU sed puts the file's name for each `*`; with a `/` the backup goes to that folder, read from here and from the file's.
                const base = path.posix.basename(file.text);
                const named = suffix.text.split("*").join(base);
                const dir = path.posix.dirname(file.text);
                for (const text of [named, path.posix.join(dir, named)])
                    out.push({ text, source: mayExpand(file.source) ? `${globEscape(path.posix.dirname(text))}/*` : globEscape(text) });
            }
        }
    }
    return out;
}
/**
 * Whether sed refuses every script that starts as `source` does, before bash's first expansion in it
 * (`./*.ts`, which BSD sed reads as the script after `-i s/a/b/`): its first command starts with a
 * character no sed command or address starts with. sed reads the whole script before it runs any of
 * it, so such a script writes nothing.
 */
function sedRefusesStart(source) {
    const at = [unmarked(source, "*?[{$`~"), extglobAt(source)].filter((i) => i >= 0);
    const before = globUnescape(source.slice(0, at.length ? Math.min(...at) : source.length));
    return /^[\s;]*[^\s;0-9$/\\{}!#a-zA-Z=:]/.test(before);
}
/**
 * The files a sed script writes with `w`, `W` and the s///w flag, read command by command as GNU sed
 * reads it (round 13); undefined when Orchid can't be sure of the reading (an unusual delimiter, a
 * bracket holding one, the e command or flag, a command it does not know). A file name runs to the end
 * of its line, `;` included, as in sed.
 */
export function sedScriptWrites(script) {
    const files = [];
    let i = 0;
    const s = script;
    const spaces = () => {
        while (i < s.length && " \t".includes(s[i]))
            i++;
    };
    const toLineEnd = () => {
        const end = s.indexOf("\n", i);
        const text = s.slice(i, end < 0 ? s.length : end);
        i = end < 0 ? s.length : end;
        return text;
    };
    /** The end of a regex or replacement delimited by `d`, from `i`; -1 when unsure. */
    const part = (d, regex) => {
        for (let j = i; j < s.length; j++) {
            const c = s[j];
            if (c === "\n" && !regex)
                return -1;
            if (c === d)
                return j;
            if (c === "\\") {
                j++;
                continue;
            }
            if (c === "[" && regex) {
                let k = j + 1;
                if (s[k] === "^")
                    k++;
                if (s[k] === "]")
                    k++;
                while (k < s.length && s[k] !== "]") {
                    if (s[k] === d || s[k] === "\n" || s[k] === "\\")
                        return -1;
                    k++;
                }
                if (k >= s.length)
                    return -1;
                j = k;
            }
        }
        return -1;
    };
    const address = () => {
        const n = /^(\d+(~\d+)?|\$)/.exec(s.slice(i));
        if (n) {
            i += n[0].length;
            return true;
        }
        if (s[i] === "/" || s[i] === "\\") {
            const d = s[i] === "\\" ? s[i + 1] : "/";
            if (d === undefined || d === "\n" || d === "\\")
                return undefined;
            i += s[i] === "\\" ? 2 : 1;
            const end = part(d, true);
            if (end < 0)
                return undefined;
            i = end + 1;
            while ("IM".includes(s[i] ?? "-"))
                i++;
            return true;
        }
        return false;
    };
    for (;;) {
        while (i < s.length && " \t\n;".includes(s[i]))
            i++;
        if (i >= s.length)
            return files;
        if (s[i] === "#") {
            toLineEnd();
            continue;
        }
        const first = address();
        if (first === undefined)
            return undefined;
        spaces();
        if (first && s[i] === ",") {
            i++;
            spaces();
            const step = /^[+~]\d+/.exec(s.slice(i));
            if (step)
                i += step[0].length;
            else if (address() !== true)
                return undefined;
        }
        spaces();
        while (s[i] === "!") {
            i++;
            spaces();
        }
        const c = s[i++];
        if (c === undefined)
            return undefined;
        if (c === "{" || c === "}")
            continue;
        if ("=dDgGhHnNpPxzF".includes(c)) {
            // No argument.
        }
        else if ("lqQL".includes(c)) {
            spaces();
            while (/\d/.test(s[i] ?? ""))
                i++;
        }
        else if (":btT".includes(c)) {
            while (i < s.length && !"\n;".includes(s[i]))
                i++;
        }
        else if ("aic".includes(c)) {
            // Text to the end of the line, and on while a line ends with a backslash.
            for (;;) {
                const line = toLineEnd();
                if (!/(^|[^\\])(\\\\)*\\$/.test(line) || i >= s.length)
                    break;
                i++;
            }
        }
        else if ("rR".includes(c)) {
            toLineEnd();
        }
        else if ("wW".includes(c)) {
            spaces();
            files.push(toLineEnd());
        }
        else if (c === "s" || c === "y") {
            const d = s[i];
            if (d === undefined || d === "\n" || d === "\\")
                return undefined;
            i++;
            const pattern = part(d, c === "s");
            if (pattern < 0)
                return undefined;
            i = pattern + 1;
            const replacement = part(d, false);
            if (replacement < 0)
                return undefined;
            i = replacement + 1;
            while (c === "s" && i < s.length && /[gpiImM0-9we]/.test(s[i])) {
                if (s[i] === "e")
                    return undefined;
                if (s[i] === "w") {
                    i++;
                    spaces();
                    files.push(toLineEnd());
                    break;
                }
                i++;
            }
        }
        else
            return undefined;
        spaces();
        if (i < s.length && !"\n;}#".includes(s[i]))
            return undefined;
    }
}
/**
 * The names a glob in a written word is judged as (round 12): each name a protected path is made of
 * (src/authority/paths.ts PROTECTED_NAMES, the patterns the rules are made from, round 13) that the
 * component's pattern may meet (meetName: `settings-*` meets `settings*.json` on settings-.json),
 * and `x` for any other. A component bash may rewrite is matched by its pattern alone, never against
 * the folder on disk, which may change between the check and the run. So `R*` may be ROADMAP.md,
 * `*.ts` may not, and `*` may be any of them.
 */
const globNames = (part) => [...PROTECTED_NAMES.flatMap((n) => meetName(part, n) ?? []), "x", ...(mayStartWith(part, ".") ? [".", ".."] : [])];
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
function writtenProblem(word, dir, scope, asTree = false) {
    const refuse = (why) => `\`${word.text}\` ${why}, so Orchid can't tell whether it names a protected file. Write the file's name out.`;
    const plain = (text) => {
        const unplaced = unplaceable(text);
        if (unplaced)
            return unplaced;
        if (expandPath(dir, text) === UNKNOWN)
            return refuse("is written from a folder Orchid can't place (a cd to a glob, a variable or braces before it)");
        return writeProblem(text, dir, scope, asTree);
    };
    if (!mayExpand(word.source))
        return plain(word.text);
    const alts = braceWords(word.source);
    if (alts === undefined)
        return refuse("makes too many names once bash expands its braces");
    for (const alt of alts) {
        if (unmarked(alt, "$`") >= 0)
            return refuse("holds a variable or command whose value Orchid can't see");
        const parts = alt.split("/");
        const k = parts.findIndex((p, i) => (i === 0 ? mayExpandPastTilde(p) : mayExpand(p)));
        if (k < 0) {
            const problem = plain(globUnescape(alt));
            if (problem)
                return problem;
            continue;
        }
        const prefix = globUnescape(parts.slice(0, k).join("/"));
        const base = k === 0 ? dir : prefix === "" ? "/" : expandPath(dir, prefix);
        if (base === UNKNOWN)
            return refuse("is in a folder Orchid can't place before it runs");
        let candidates = [""];
        for (const part of parts.slice(k)) {
            const names = mayExpand(part) ? globNames(part) : [globUnescape(part)];
            // `**` (globstar) may also be no folder at all.
            if (part === "**")
                names.push("");
            candidates = candidates.flatMap((c) => names.map((n) => (n === "" ? c : c === "" ? n : `${c}/${n}`)));
            if (candidates.length > CANDIDATE_CAP)
                return refuse("may name too many paths to check");
        }
        for (const c of candidates) {
            const problem = writeProblem(c === "" ? "." : c, base, scope, asTree);
            if (problem)
                return `\`${word.text}\` may be ${c} once bash expands it. ${problem}`;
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
function contentsProblem(t, dir, scope) {
    const problem = writtenProblem(t, dir, scope, true);
    if (problem)
        return problem;
    if (mayExpand(t.source) || holdsProtected(t.text, dir, scope))
        return `${t.text} holds protected files (the owner's settings and config, ROADMAP.md, .git, .orchid), and a folder's contents copied into it may replace them. Copy into a folder of its own.`;
    return undefined;
}
/**
 * Programs whose option words commandProblem reads as text (round 12): env, the builtins that set or
 * export variables, and the writers. A word bash may turn into one of their options (`?u` with a file
 * named -u there, `*` with one named -t) is refused first, so the text checks below read words bash
 * leaves as written.
 */
const OPTION_TEXT_READERS = new Set(["env", "export", "unset", "declare", "typeset", "local", "set", "ln", "cp", ...Object.keys(WRITERS)]);
/** The option letter that would change what each program does, for the refusal (round 13): a file named that, there, becomes it. */
const RISKY_LETTER = {
    sed: "-i", tee: "-a", rm: "-r or -f", cp: "-t or -u", mv: "-t or -u", ln: "-t or -s", install: "-t or -m", rsync: "-e or --delete", unlink: "--help",
    shred: "-u", truncate: "-s", touch: "-r", perl: "-i or -e", env: "-u", export: "-n", unset: "-f", declare: "-x", typeset: "-x", local: "-x", set: "-a", dd: "--help",
};
/**
 * The first argument of such a program that bash may turn into an option, or undefined. Up to a
 * literal `--` (round 13): every one of these programs reads the words after it as operands, as sed,
 * cp and grep's checks agree (src/supervisor/readonly.ts expandingOptionWord, src/shell/options.ts).
 */
function optionMayHide(name, args) {
    if (!OPTION_TEXT_READERS.has(name))
        return undefined;
    for (const a of args) {
        if (a.text === "--" && !mayExpand(a.source))
            return undefined;
        if (mayExpand(a.source) && mayStartWith(a.source, "-"))
            return a;
    }
    return undefined;
}
/** Shell builtins that export a variable with `-x` (and un-export it with `+x`). */
const DECLARES = new Set(["declare", "typeset", "local"]);
/** One command as the walk sees it; `dynamic` marks the words that hold an expansion, `sources` are their glob sources. */
function commandProblem(words, at, scope, dynamic, sources) {
    const env = Object.keys(at.env);
    const marker = env.find((k) => AGENT_MARKERS.includes(k) || k === "ORCHID_ACTOR");
    if (marker)
        return `\`${marker}=...\` changes who Orchid thinks is calling. Run the command as it is.`;
    const name = commandName(words[0] ?? "");
    const args = words.slice(1);
    const argWords = args.map((text, k) => ({ text, source: sources?.[k + 1] ?? text }));
    const hidden = optionMayHide(name, argWords);
    if (hidden)
        return `\`${hidden.text}\` may become an option of ${name} once bash expands it (a file named ${RISKY_LETTER[name] ?? "-t or -u"} there, say), so Orchid can't tell what ${name} does. Write ./${hidden.text} instead of ${hidden.text}, and put file names after --.`;
    if (name === "env" && args.some((a) => /^-[a-zA-Z]*[ui]|^--unset|^--ignore-environment|^-$/.test(a.replace(/^(-[a-zA-Z0-9]*?[SC])[\s\S]*$/, "$1")))) {
        return "`env -u` and `env -i` drop the variables that tell Orchid who is calling. Run the command as it is.";
    }
    // env's own options and variables, up to its command: `-C dir`, `-Cdir`, `--chdir[=]dir`.
    for (let i = 0; name === "env" && i < args.length && /^-|^\w+=/.test(args[i]); i++) {
        const a = args[i];
        const to = a === "-C" || a === "--chdir" ? args[++i] : /^(?:-C|--chdir=)(.+)$/s.exec(a)?.[1];
        const out = to === undefined ? undefined : leaves(scope, at.dir, to);
        if (out)
            return out;
        if (/^-[uS]$|^--(unset|split-string)$/.test(a))
            i++;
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
        if (out)
            return out;
    }
    if (isGit(words[0] ?? ""))
        return gitProblem(words, at, scope);
    // A hard link to a protected file is the file itself under another name, which no path check sees.
    // Read by the shared option reader, as copyWrites reads them: a link is symbolic only when every reading says so.
    const hardLinks = (name === "ln" && !surelyHas("ln", argWords, ["-s", "--symbolic"])) || (name === "cp" && mayHave("cp", argWords, ["-l", "--link"]));
    for (const read of hardLinks ? readings(name, argWords) : []) {
        const ops = read.operandWords.map((w) => w.text);
        const toDir = given(read.options, ["-t", "--target-directory"]).length > 0;
        for (const source of toDir || ops.length === 1 ? ops : ops.slice(0, -1)) {
            if (underOrchid(source, at.dir, scope.root) || writeProblem(source, at.dir, scope, true) || holdsProtected(source, at.dir, scope))
                return `\`${name}\` hard-links ${source}, a file agents may not write; a hard link would let them. Copy its content instead.`;
        }
    }
    const writes = Object.hasOwn(WRITERS, name) ? WRITERS[name](argWords) : [];
    if (typeof writes === "string")
        return writes;
    for (const file of writes) {
        const problem = file.contents ? contentsProblem(file, at.dir, scope) : writtenProblem(file, at.dir, scope, file.tree === true);
        // A file judged as landing in a folder: the target may be a file instead, which -T says.
        const into = file.into === undefined ? "" : ` (where it lands if ${file.into} is a folder${name === "rsync" ? "" : `; \`${name} -T\` writes ${file.into} itself`})`;
        if (problem)
            return `\`${name}\` writes ${file.text}${into}: ${problem}`;
        if (name === "ln" && underOrchid(file.text, at.dir, scope.root))
            return `\`ln\` makes a link under .orchid/ (${file.text}); agents make no links in Orchid's state. Write the file itself.`;
    }
    return undefined;
}
const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);
/**
 * THE refusal for a line Orchid cannot read (round 13, #317 class 5): the permission callback
 * (src/supervisor/permissions.ts judgeBash) and the hook (shellAuthorityProblem) both give it, since
 * such a line may write anything (`echo x > @(R)OADMAP.md`, `f(){ ...; }; f`).
 */
export const unreadableLine = (detail) => `Orchid could not read it (${detail}). Write it as plain commands joined by &&.`;
/** What the walk could not read, for unreadableLine. */
const UNSURE = {
    unreadable: "a substitution in it",
    deep: "commands nested too deep",
    unknown: "a script or command whose words are only known when it runs",
};
/**
 * Why an agent may not run `command`, or undefined. A line that may run git is first held to the
 * grammar of git-line.ts; shell Orchid cannot read is judged by judgeBash, unless it may run git.
 */
export function shellAuthorityProblem(command, scope) {
    const start = scope.cwd ?? (scope.kind === "worker" ? (scope.worktree ?? UNKNOWN) : scope.root);
    const parsed = parseShell(command);
    const git = mayRunGit(command, parsed, start);
    const grammar = git ? gitLineProblem(parsed, git) : undefined;
    if (grammar)
        return grammar;
    if (!parsed.ok)
        return unreadableLine(parsed.error);
    return walkCommands(command, start, (words, at, _depth, dynamic, _patterns, sources) => commandProblem(words, at, scope, dynamic, sources), 
    // A line Orchid cannot read may write anything: refused here as by the permission callback (round 13).
    (why) => (git ? "Orchid cannot read all of this line, and it may run git. Run git on a line of its own, with plain words beside it." : unreadableLine(UNSURE[why])), 0, (r, at) => {
        if (!WRITE_OPS.has(r.op) || /^\/dev\/(null|stdout|stderr)$/.test(r.target.text))
            return undefined;
        // bash writes a redirect to the one name its glob matches (`> R*` with only ROADMAP.md there): judged as every name it may be.
        const problem = writtenProblem({ text: r.target.text, source: r.target.source ?? r.target.text }, at.dir, scope);
        return problem ? `\`${r.op} ${r.target.text}\` writes a protected file: ${problem}` : undefined;
    });
}
