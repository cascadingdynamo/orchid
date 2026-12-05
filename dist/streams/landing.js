import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
/**
 * Reads a shell command for git calls that would land work on main without a PR: merging,
 * pulling another branch, rebasing, cherry-picking or resetting main onto other work, moving
 * main's ref (`branch -f main`, `update-ref`, `checkout -B`, `fetch x:main`), and pushes that
 * update main. The pre-tool-use hook refuses them where streams land through `orchid stream pr`.
 *
 * It is a guardrail against landing on main by habit or mistake, not a sandbox (owner,
 * 2026-12-05, ADR #72). It reads quotes, `$( )`, `cd`, `git -C`, `--git-dir`, aliases, push config and
 * the usual wrappers, and where it cannot be sure (nesting too deep, a path it can't expand) it
 * refuses rather than lets the command through. Branch protection on the forge is the hard boundary.
 */
/** Nesting (sh -c, eval, aliases) deeper than this is refused, not guessed at. */
const LIMIT = 6;
/** A directory the walker cannot know (`cd $SOMEWHERE`): treated as possibly the main checkout. */
const UNKNOWN = "\0unknown";
function matching(text, open) {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === "(")
            depth++;
        else if (text[i] === ")" && --depth === 0)
            return i;
    }
    return text.length;
}
/**
 * `command` with the bodies of its heredocs (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`) removed,
 * up to and including each closing delimiter line, at the top level and inside `$( )`, also
 * within double quotes. A body is data (a commit message, a file), never commands Orchid checks;
 * a heredoc fed to a shell is out of scope (ADR #72).
 */
export function stripHeredocs(command) {
    let out = "";
    // Contexts: "code" (top level or inside $( ), with its paren depth) and "dq" (double quotes).
    const stack = [{ kind: "code", parens: 0 }];
    const pending = [];
    let i = 0;
    while (i < command.length) {
        const top = stack.at(-1);
        const c = command[i];
        if (c === "\\") {
            out += command.slice(i, i + 2);
            i += 2;
            continue;
        }
        if (top.kind === "dq") {
            if (c === '"')
                stack.pop();
            else if (c === "$" && command[i + 1] === "(") {
                stack.push({ kind: "code", parens: 1 });
                out += "$(";
                i += 2;
                continue;
            }
            out += c;
            i++;
            continue;
        }
        if (c === "'") {
            const end = command.indexOf("'", i + 1);
            const stop = end < 0 ? command.length : end + 1;
            out += command.slice(i, stop);
            i = stop;
            continue;
        }
        if (c === '"')
            stack.push({ kind: "dq", parens: 0 });
        else if (c === "(")
            top.parens++;
        else if (c === ")" && --top.parens === 0 && stack.length > 1)
            stack.pop();
        else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
            let j = i + 2;
            const dash = command[j] === "-";
            if (dash)
                j++;
            while (command[j] === " " || command[j] === "\t")
                j++;
            let delim = "";
            for (; j < command.length && !/[\s;&|()<>]/.test(command[j]); j++)
                if (!/['"\\]/.test(command[j]))
                    delim += command[j];
            if (delim)
                pending.push({ delim, dash });
            out += command.slice(i, j);
            i = j;
            continue;
        }
        else if (c === "\n" && pending.length) {
            out += "\n";
            i++;
            for (const h of pending.splice(0)) {
                while (i < command.length) {
                    const nl = command.indexOf("\n", i);
                    const line = command.slice(i, nl < 0 ? undefined : nl);
                    i = nl < 0 ? command.length : nl + 1;
                    if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim)
                        break;
                }
            }
            continue;
        }
        out += c;
        i++;
    }
    return out;
}
/**
 * The words of each simple command, split at ; && || | & newline ( ) and backticks outside
 * quotes. Commands substituted inside double quotes (`"$(...)"`, "`...`") come out as commands
 * too. Heredoc bodies are skipped.
 */
export function lex(command) {
    return lexWords(stripHeredocs(command));
}
function lexWords(command) {
    const segments = [];
    const nested = [];
    let words = [];
    let word = "";
    let inWord = false;
    const endWord = () => {
        if (inWord)
            words.push(word);
        word = "";
        inWord = false;
    };
    const endSegment = () => {
        endWord();
        if (words.length)
            segments.push(words);
        words = [];
    };
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (c === "\\") {
            const next = command[++i];
            if (next === undefined || next === "\n")
                continue;
            word += next;
            inWord = true;
        }
        else if (c === "'") {
            const end = command.indexOf("'", i + 1);
            word += command.slice(i + 1, end < 0 ? undefined : end);
            inWord = true;
            i = end < 0 ? command.length : end;
        }
        else if (c === '"') {
            inWord = true;
            for (i++; i < command.length && command[i] !== '"'; i++) {
                const d = command[i];
                if (d === "\\" && /["\\$`\n]/.test(command[i + 1] ?? "")) {
                    i++;
                    if (command[i] !== "\n")
                        word += command[i];
                }
                else if (d === "$" && command[i + 1] === "(") {
                    const end = matching(command, i + 1);
                    nested.push(...lexWords(command.slice(i + 2, end)));
                    word += command.slice(i, end + 1);
                    i = end;
                }
                else if (d === "`") {
                    const end = command.indexOf("`", i + 1);
                    nested.push(...lexWords(command.slice(i + 1, end < 0 ? undefined : end)));
                    i = end < 0 ? command.length : end;
                }
                else
                    word += d;
            }
        }
        else if (/[;&|\n()`]/.test(c))
            endSegment();
        else if (/\s/.test(c))
            endWord();
        else {
            word += c;
            inWord = true;
        }
    }
    endSegment();
    return [...segments, ...nested];
}
/** `~`, `~/x`, `$HOME` and `${HOME}` expanded; a path with any other variable is UNKNOWN. */
export function expandPath(from, p) {
    const home = homedir();
    const q = p.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);
    if (q.includes("$"))
        return UNKNOWN;
    if (path.isAbsolute(q))
        return path.resolve(q);
    return from === UNKNOWN ? UNKNOWN : path.resolve(from, q);
}
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "time"]);
const WRAPPERS = new Set(["command", "exec", "nohup", "builtin", "noglob", "stdbuf", "ionice", "sudo", "doas", "xargs", "nice", "timeout"]);
/** Orchid itself: `orchid`, its source entry, or its built CLI run with node. */
const ORCHID = /(^|\/)orchid$|main\.[jt]s$|(^|\/)cli\.js$/;
/**
 * Calls `visit` on every view of every simple command in `command`: as written, then with each
 * wrapper peeled off (`env`, `timeout 60`, `orchid run ... --`), and inside `sh -c` and `eval`
 * scripts. A `cd` moves where later commands run. Returns the first answer `visit` gives; where
 * nesting goes past the limit it returns `tooDeep()`, so callers fail closed.
 */
export function walkCommands(command, cwd, visit, tooDeep, depth = 0) {
    if (depth >= LIMIT)
        return tooDeep();
    const at = { dir: cwd, env: {} };
    for (const segment of lex(command)) {
        let w = segment.filter((x, i) => x !== "}" && !(i === 0 && KEYWORDS.has(x)));
        while (w.length && KEYWORDS.has(w[0]))
            w = w.slice(1);
        const local = { dir: at.dir, env: { ...at.env } };
        let guard = 0;
        for (; w.length && guard < 20; guard++) {
            while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) {
                const [k, ...v] = w.shift().split("=");
                local.env[k] = v.join("=");
            }
            if (!w.length)
                break;
            const found = visit(w, local, depth);
            if (found)
                return found;
            const name = path.basename(w[0]);
            if ((name === "cd" || name === "pushd") && w[1]) {
                at.dir = expandPath(at.dir, w[1]);
                break;
            }
            if (name === "env") {
                let i = 1;
                for (; i < w.length; i++) {
                    const a = w[i];
                    if (a === "-S" || a === "--split-string")
                        return walkCommands(w.slice(i + 1).join(" "), local.dir, visit, tooDeep, depth + 1);
                    if (a === "-C" || a === "--chdir")
                        local.dir = expandPath(local.dir, w[++i] ?? "");
                    else if (a === "-u" || a === "--unset")
                        i++;
                    else if (!a.startsWith("-"))
                        break;
                }
                w = w.slice(i);
                continue;
            }
            if (WRAPPERS.has(name)) {
                let i = 1;
                while (i < w.length && w[i].startsWith("-"))
                    i += /^-(n|s|k|u|g|o|e|signal|kill-after)$/.test(w[i]) ? 2 : 1;
                // timeout and nice take a duration or a number before the command.
                if ((name === "timeout" || name === "nice") && /^\d/.test(w[i] ?? ""))
                    i++;
                w = w.slice(i);
                continue;
            }
            if (SHELLS.has(name) || name === "eval") {
                const c = w.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x));
                const after = c > 0 && w[c + 1] === "--" ? c + 2 : c + 1;
                const script = name === "eval" ? w.slice(1).join(" ") : c > 0 ? w[after] : undefined;
                const inner = script === undefined ? undefined : walkCommands(script, local.dir, visit, tooDeep, depth + 1);
                if (inner)
                    return inner;
                break;
            }
            // orchid run <kind> ... -- <command>, also through npm run orchid, npx, tsx or node.
            const dashes = w.lastIndexOf("--");
            if (dashes > 0 && w.slice(0, dashes).some((x) => ORCHID.test(x))) {
                w = w.slice(dashes + 1);
                continue;
            }
            break;
        }
        if (guard >= 20)
            return tooDeep();
    }
    return undefined;
}
function gitOut(g, args) {
    if (g.dir === UNKNOWN || g.unknown)
        return undefined;
    try {
        return execFileSync("git", ["-C", g.dir, ...g.options, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...g.env } }).trim();
    }
    catch {
        return undefined;
    }
}
/** git's own subcommands: never aliases, so no config lookup is needed for them. */
const BUILTIN = new Set("add am apply bisect blame branch bundle checkout cherry-pick clean clone commit config describe diff fetch format-patch grep init log ls-files ls-remote merge merge-base mv notes pull push range-diff rebase reflog remote reset restore revert rev-list rev-parse rm shortlog show show-ref stash status submodule switch symbolic-ref tag update-ref worktree".split(" "));
/** Flags that take the next word as their value, per subcommand, so the value isn't read as a branch. */
const VALUE_FLAGS = {
    merge: ["-m", "-F", "-s", "-X", "--strategy", "--strategy-option", "--file", "--into-name", "--message"],
    rebase: ["--onto", "-X", "-s", "-x", "--exec", "--strategy", "--strategy-option", "--empty"],
    "cherry-pick": ["-m", "-X", "-s", "--mainline", "--strategy", "--strategy-option"],
    pull: ["-s", "-X", "--strategy", "--strategy-option", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--upload-pack", "-j", "--jobs"],
    branch: ["-u", "--set-upstream-to"],
    push: ["--repo", "-o", "--push-option", "--receive-pack", "--exec"],
    fetch: ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--upload-pack", "--refmap"],
    "update-ref": ["-m"],
    checkout: ["-b", "--orphan"],
    switch: ["-c", "--orphan"],
};
/** The positional words: flags dropped, with the values of the flags that take one. */
function positional(sub, args) {
    const takes = new Set(VALUE_FLAGS[sub] ?? []);
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            out.push(...args.slice(i + 1));
            break;
        }
        if (a.startsWith("-")) {
            if (takes.has(a))
                i++;
            continue;
        }
        out.push(a);
    }
    return out;
}
const isBase = (ref, base) => ref === base || ref === `refs/heads/${base}`;
/** A refspec's destination, with HEAD and @ read as the current branch. */
function destination(spec, head) {
    const s = spec.replace(/^\+/, "");
    const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
    return dst === "HEAD" || dst === "@" ? head : dst;
}
/** Ends the answer when the walker gave up, so the hook can say why it refuses. */
export const TOO_DEEP = "(nested too deep for Orchid to check)";
const tooDeep = (command) => `${command.slice(0, 120)} ${TOO_DEEP}`;
/** Ends the answer when the git call runs in a directory the walker could not resolve. */
export const UNRESOLVED = "(in a directory Orchid could not resolve)";
function commonDir(g) {
    const out = gitOut(g, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return out ? path.resolve(out) : undefined;
}
/** FETCH_HEAD holds only main's branch from the remote, so merging it brings main up to date. */
function fetchHeadIsUpstream(g, base, remote) {
    const file = gitOut(g, ["rev-parse", "--git-path", "FETCH_HEAD"]);
    const url = gitOut(g, ["config", "--get", `remote.${remote}.url`]);
    if (!file || !url)
        return false;
    let text;
    try {
        text = readFileSync(path.resolve(g.dir, file), "utf8");
    }
    catch {
        return false;
    }
    // git writes the URL shortened (no trailing / or .git), so compare both that way.
    const norm = (u) => u.replace(/\/+$/, "").replace(/\.git$/, "");
    const forMerge = text.split("\n").filter((l) => l.trim() && !l.includes("\tnot-for-merge\t"));
    return (forMerge.length > 0 &&
        forMerge.every((l) => {
            const m = /\tbranch '(.+)' of (.+)$/.exec(l);
            return !!m && m[1] === base && norm(m[2]) === norm(url);
        }));
}
/** Whether one git call (the words after `git`) would land work on `base`; a string is the reason when it can't tell. */
function gitLanding(words, where, base, remote, depth, walk) {
    if (depth >= LIMIT)
        return tooDeep(`git ${words.join(" ")}`);
    const g = { dir: where.dir, options: [], env: Object.fromEntries(Object.entries(where.env).filter(([k]) => k.startsWith("GIT_"))), unknown: false };
    if (Object.values(g.env).some((v) => expandPath(g.dir, v) === UNKNOWN))
        g.unknown = true;
    const aliases = new Map();
    let i = 0;
    for (; i < words.length && words[i].startsWith("-"); i++) {
        const a = words[i];
        const eq = a.indexOf("=");
        const [flag, inline] = eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
        if (flag === "-C")
            g.dir = expandPath(g.dir, words[++i] ?? "");
        else if (flag === "-c") {
            const kv = words[++i] ?? "";
            const m = /^alias\.([^=]+)=(.*)$/s.exec(kv);
            if (m)
                aliases.set(m[1], m[2]);
            g.options.push("-c", kv);
        }
        else if (flag === "--git-dir" || flag === "--work-tree") {
            const p = expandPath(g.dir, inline ?? words[++i] ?? "");
            if (p === UNKNOWN)
                g.unknown = true;
            else
                g.options.push(`${flag}=${p}`);
        }
        else if (flag === "--namespace")
            i += inline === undefined ? 1 : 0;
        else
            g.options.push(a);
    }
    const sub = words[i];
    if (!sub)
        return false;
    const resolved = g.dir !== UNKNOWN && !g.unknown;
    // Only the project's own repository and its worktrees are checked; a scratch repo is not.
    if (walk.repo && resolved && commonDir(g) !== walk.repo)
        return false;
    const args = words.slice(i + 1);
    const alias = aliases.get(sub) ?? (BUILTIN.has(sub) ? undefined : gitOut(g, ["config", "--get", `alias.${sub}`]));
    if (alias !== undefined) {
        if (alias.startsWith("!"))
            return landing(`${alias.slice(1)} ${args.join(" ")}`, g.dir === UNKNOWN ? where.dir : g.dir, base, remote, depth + 1, walk) ?? false;
        return gitLanding([...g.options, ...(lex(alias)[0] ?? []), ...args], { dir: g.dir, env: where.env }, base, remote, depth + 1, walk);
    }
    const verdict = decide(g, sub, args, base, remote, walk);
    return verdict && !resolved ? `git ${words.join(" ")} ${UNRESOLVED}` : verdict;
}
/** The rules for one git subcommand, once the directory, options and aliases are read. */
function decide(g, sub, args, base, remote, walk) {
    const plain = positional(sub, args);
    const has = (...flags) => args.some((a) => flags.includes(a));
    // Where the walker can't tell, it assumes main is checked out.
    const current = () => (g.dir === UNKNOWN || g.unknown ? base : gitOut(g, ["symbolic-ref", "--short", "-q", "HEAD"]));
    // FETCH_HEAD counts as main's upstream only after a fetch of exactly that branch.
    const fetchHead = () => (walk.fetched ? walk.fetched === "upstream" : fetchHeadIsUpstream(g, base, remote));
    const upstreamish = (a) => a === `${remote}/${base}` || a === `refs/remotes/${remote}/${base}` || a === "@{u}" || a === "@{upstream}" || (a === "FETCH_HEAD" && fetchHead());
    switch (sub) {
        case "merge":
        case "cherry-pick":
        case "rebase":
            if (has("--abort", "--quit"))
                return false;
            if (sub === "rebase" && isBase(plain[1], base))
                return true;
            return plain.length > 0 && !plain.every(upstreamish) && current() === base;
        case "pull": {
            // Pulling main's own upstream only brings main up to date; another source merges work in.
            const own = plain.length === 0 || (plain[0] === remote && (plain.length === 1 || (plain.length === 2 && isBase(plain[1], base))));
            return !own && current() === base;
        }
        case "reset": {
            const target = plain[0];
            if (!has("--hard", "--soft", "--mixed", "--keep", "--merge") || !target || target === "HEAD" || target === "@" || upstreamish(target))
                return false;
            if (current() !== base)
                return false;
            // Moving main back to one of its own commits lands nothing.
            return gitOut(g, ["merge-base", "--is-ancestor", target, "HEAD"]) === undefined;
        }
        case "branch": {
            // `branch -f main origin/main` only syncs main.
            if (has("-f", "--force"))
                return isBase(plain[0], base) && !upstreamish(plain[1]);
            if (has("-M", "-C"))
                return isBase(plain.length >= 2 ? plain[1] : plain[0], base);
            return false;
        }
        case "checkout":
        case "switch": {
            const k = args.findIndex((a) => ["-B", "-C", "--force-create"].includes(a));
            return k >= 0 && isBase(args[k + 1], base) && !upstreamish(args[k + 2]);
        }
        case "update-ref":
            return isBase(plain[0], base);
        case "fetch":
            walk.fetched = plain.length === 2 && plain[0] === remote && isBase(plain[1], base) ? "upstream" : "other";
            return plain.slice(1).some((s) => {
                const spec = s.replace(/^\+/, "");
                const colon = spec.indexOf(":");
                return colon >= 0 && isBase(spec.slice(colon + 1), base) && !isBase(spec.slice(0, colon), base);
            });
        case "push":
            return pushLands(g, plain, has, current, base, remote);
        default:
            return false;
    }
}
/** A push lands on main when a refspec, the remote's push config or push.default sends it there. */
function pushLands(g, plain, has, current, base, remote) {
    if (has("--all", "--mirror"))
        return true;
    const head = current();
    const specs = plain.slice(1);
    if (specs.length)
        return specs.some((s) => isBase(destination(s, head), base));
    if (has("--tags"))
        return false;
    if (head === base)
        return true;
    const to = plain[0] ?? (head ? gitOut(g, ["config", "--get", `branch.${head}.pushRemote`]) || gitOut(g, ["config", "--get", "remote.pushDefault"]) || gitOut(g, ["config", "--get", `branch.${head}.remote`]) : undefined) ?? remote;
    const configured = (gitOut(g, ["config", "--get-all", `remote.${to}.push`]) ?? "").split("\n").filter(Boolean);
    if (configured.length)
        return configured.some((s) => s.replace(/^\+/, "") === ":" || isBase(destination(s, head), base));
    const mode = gitOut(g, ["config", "--get", "push.default"]) || "simple";
    if (mode === "matching")
        return true;
    if ((mode === "upstream" || mode === "tracking") && head)
        return isBase(gitOut(g, ["config", "--get", `branch.${head}.merge`]), base);
    return false;
}
/**
 * The first command in `command` that would land work on `base` without a PR, or undefined.
 * `cwd` is where the command starts. Bringing main up to date from its upstream
 * (`git pull --ff-only`, `git merge --ff-only origin/main`, `git reset --hard origin/main`) is
 * not landing. Nesting too deep to read is refused. With `repo` (the project's main checkout),
 * git calls in other repositories are not checked.
 */
export function landsOnBase(command, cwd, base, remote, opts = {}) {
    const repo = opts.repo ? commonDir({ dir: opts.repo, options: [], env: {}, unknown: false }) : undefined;
    return landing(command, cwd, base, remote, 0, { repo });
}
function landing(command, cwd, base, remote, depth, walk) {
    return walkCommands(command, cwd, (words, at, d) => {
        if (path.basename(words[0]) !== "git")
            return undefined;
        const r = gitLanding(words.slice(1), at, base, remote, d, walk);
        return r === true ? words.join(" ") : r || undefined;
    }, () => tooDeep(command), depth);
}
/** True when `command` runs `orchid stream merge`, directly or through a wrapper; true when too nested to tell. */
export function runsStreamMerge(command, cwd) {
    return !!walkCommands(command, cwd, (words) => {
        const k = words.findIndex((x, i) => x === "stream" && words[i + 1] === "merge");
        return k > 0 && words.slice(0, k).some((x) => ORCHID.test(x)) ? true : undefined;
    }, () => true);
}
