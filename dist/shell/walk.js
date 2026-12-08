import { homedir } from "node:os";
import path from "node:path";
import { commandName, isOrchid } from "./command-name.js";
import { parseShell } from "./shell.js";
/**
 * Walks every simple command a shell command runs, for guards that look for one kind of command
 * (git calls that land on main, deletes, `orchid stream merge`). It follows where each runs:
 * `cd`, `cd -`, `pushd`/`popd`, `( )` and pipeline parts as subshells whose `cd` stays inside,
 * and looks through the usual wrappers, `sh -c`, `eval` and substitutions. Where it cannot be
 * sure it calls `unsure`, so callers fail closed.
 */
/** A directory the walker cannot know (`cd $SOMEWHERE`): treated as possibly the main checkout. */
export const UNKNOWN = "\0unknown";
/** Nesting (sh -c, eval, aliases) deeper than this is refused, not guessed at. */
export const LIMIT = 6;
/** `~`, `~/x`, `$HOME` and `${HOME}` expanded and made absolute (`..` kept for real()); a path with any other variable, a glob or braces is UNKNOWN. */
export function expandPath(from, p) {
    const home = homedir();
    const q = p.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);
    if (q.includes("$") || /[*?]/.test(q) || /\{[^}]*(,|\.\.)[^}]*\}/.test(q))
        return UNKNOWN;
    if (driveRelative(q))
        return UNKNOWN;
    const w = windowsPath(q);
    // Not normalised: `link/..` is the link target's parent, which only real() can tell.
    if (path.isAbsolute(w))
        return w;
    return from === UNKNOWN ? UNKNOWN : windowsPath(from + path.sep + w);
}
/**
 * On Windows, `C:foo` is relative to drive C's own current folder, which only the process that
 * runs it knows: such a path cannot be judged ahead. Elsewhere `C:foo` is an ordinary name.
 */
export function driveRelative(p) {
    return process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(p);
}
/**
 * On Windows, a path as Git for Windows' bash writes it, in Windows' own form: `/c/Users/x` is
 * `C:\Users\x` there (it is what bash's `pwd` prints), and `/` separates like `\`. Nothing else
 * changes, `..` included. Elsewhere the path is returned as it is.
 */
export function windowsPath(p) {
    if (process.platform !== "win32")
        return p;
    const drive = /^\/([a-zA-Z])(?=[\\/]|$)/.exec(p);
    const q = drive ? `${drive[1].toUpperCase()}:${p.slice(2) || "/"}` : p;
    return q.replace(/\//g, "\\");
}
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "time"]);
const WRAPPERS = new Set(["command", "exec", "nohup", "builtin", "noglob", "stdbuf", "ionice", "sudo", "doas", "nice", "timeout"]);
/** Arguments xargs adds from its input: unknown, so a git call under xargs is judged as one with unknown values. */
const FROM_STDIN = { text: "<stdin>", dynamic: true };
const arg = (w) => ({ text: w.text, dynamic: w.expands || w.braces });
const clone = (at) => ({ dir: at.dir, env: { ...at.env }, prev: at.prev, stack: [...at.stack] });
/**
 * Calls `visit` on every view of every simple command in `command`: as written, then with each
 * wrapper peeled off (`env`, `timeout 60`, `xargs`, `flock`, `orchid run ... --`), and inside
 * `sh -c`, `eval`, `watch` and substitutions. Returns the first answer `visit` gives, or
 * `unsure(why)` where it cannot be sure.
 */
export function walkCommands(command, cwd, visit, unsure, depth = 0, redirect, assign) {
    return walkScript(command, { dir: cwd, env: {}, stack: [] }, { visit, unsure, redirect, assign }, depth);
}
function walkScript(command, at, w, depth) {
    if (depth >= LIMIT)
        return w.unsure("deep");
    const parsed = parseShell(command);
    if (!parsed.ok)
        return w.unsure("unreadable");
    return walkList(parsed.script.list, at, w, depth);
}
function walkList(list, at, w, depth) {
    for (const pl of list.pipelines) {
        // Each part of a pipeline, and a background job, runs in a subshell: a cd there moves nothing after it.
        const own = pl.items.length > 1 || pl.background;
        for (const item of pl.items) {
            const here = own ? clone(at) : at;
            for (const r of item.redirects) {
                const found = walkSubstitutions(r.target, here, w, depth) ?? w.redirect?.({ op: r.op, target: arg(r.target), fd: r.fd }, here);
                if (found)
                    return found;
            }
            const found = item.kind === "command" ? walkCommand(item, here, w, depth) : walkList(item.body, item.kind === "subshell" ? clone(here) : here, w, depth);
            if (found)
                return found;
        }
    }
    return undefined;
}
function walkSubstitutions(word, at, w, depth) {
    if (word.opaque)
        return w.unsure("unreadable");
    for (const sub of word.substitutions) {
        const found = walkList(sub, clone(at), w, depth);
        if (found)
            return found;
    }
    return undefined;
}
/** A `cd`, `pushd` or `popd`: moves `at`; true when it was one. */
function moveDir(name, args, at) {
    const target = (a) => (a === undefined ? homedir() : a.dynamic && !/^(~|\$HOME|\$\{HOME\})/.test(a.text) ? UNKNOWN : expandPath(at.dir, a.text));
    const rest = args.filter((a) => !/^-[LPe@]+$/.test(a.text));
    if (name === "cd") {
        const to = rest[0]?.text === "-" ? (at.prev ?? UNKNOWN) : target(rest[0]);
        at.prev = at.dir;
        at.dir = to;
        return true;
    }
    if (name === "pushd") {
        const plain = rest.filter((a) => !a.text.startsWith("-") && !a.text.startsWith("+"));
        if (rest.length !== plain.length) {
            // Rotations and -n: Orchid does not model them.
            at.dir = UNKNOWN;
            return true;
        }
        if (!plain.length) {
            const top = at.stack.pop();
            at.stack.push(at.dir);
            at.dir = top ?? UNKNOWN;
        }
        else {
            at.stack.push(at.dir);
            at.dir = target(plain[0]);
        }
        return true;
    }
    if (name === "popd") {
        at.dir = rest.length ? UNKNOWN : (at.stack.pop() ?? UNKNOWN);
        return true;
    }
    return false;
}
function walkCommand(cmd, at, w, depth) {
    for (const word of cmd.words) {
        const found = walkSubstitutions(word, at, w, depth);
        if (found)
            return found;
    }
    let words = cmd.words.map(arg).filter((x, i) => x.text !== "}" && !(i === 0 && KEYWORDS.has(x.text)));
    while (words.length && KEYWORDS.has(words[0].text))
        words = words.slice(1);
    const local = { ...clone(at) };
    // Whether the first word may still be a shell builtin: only as written first, or after
    // `command`/`builtin`. After any other wrapper (`env cd`, `sudo cd`) it is a program.
    let builtin = true;
    for (let guard = 0; words.length; guard++) {
        if (guard >= 20)
            return w.unsure("deep");
        const names = [];
        while (words.length && /^[A-Za-z_]\w*=/.test(words[0].text)) {
            const [k, ...v] = words.shift().text.split("=");
            local.env[k] = v.join("=");
            names.push(k);
        }
        if (!words.length) {
            const found = names.length ? w.assign?.(names, local) : undefined;
            if (found)
                return found;
            break;
        }
        const found = w.visit(words.map((x) => x.text), local, depth, words.map((x) => x.dynamic));
        if (found)
            return found;
        const name = commandName(words[0].text);
        // A builtin is its exact word: `/usr/bin/cd` and `CD` are programs that move nothing.
        if (builtin && moveDir(words[0].text, words.slice(1), at))
            break;
        builtin &&= words[0].text === "command" || words[0].text === "builtin";
        if (name === "env") {
            let i = 1;
            for (; i < words.length; i++) {
                const a = words[i].text;
                if (a === "-S" || a === "--split-string")
                    return script(words.slice(i + 1), local, w, depth);
                if (a === "-C" || a === "--chdir")
                    local.dir = expandPath(local.dir, words[++i]?.text ?? "");
                else if (a === "-u" || a === "--unset")
                    i++;
                else if (!a.startsWith("-"))
                    break;
            }
            words = words.slice(i);
            continue;
        }
        if (name === "xargs") {
            let i = 1;
            while (i < words.length && words[i].text.startsWith("-"))
                i += /^-[aEdIiLlnPs]$|^--(arg-file|delimiter|max-args|max-procs|max-lines|replace)$/.test(words[i].text) ? 2 : 1;
            words = [...words.slice(i), FROM_STDIN];
            continue;
        }
        if (name === "flock") {
            let i = 1;
            while (i < words.length && words[i].text.startsWith("-") && words[i].text !== "-c")
                i += /^-[wE]$|^--(timeout|conflict-exit-code)$/.test(words[i].text) ? 2 : 1;
            i++; // the lock file or descriptor
            if (words[i]?.text === "-c" || words[i]?.text === "--command")
                return script(words.slice(i + 1, i + 2), local, w, depth);
            words = words.slice(i);
            continue;
        }
        if (name === "watch") {
            let i = 1;
            while (i < words.length && words[i].text.startsWith("-"))
                i += /^-[nq]$|^--(interval|equexit)$/.test(words[i].text) ? 2 : 1;
            return script(words.slice(i), local, w, depth);
        }
        if (WRAPPERS.has(name)) {
            let i = 1;
            while (i < words.length && words[i].text.startsWith("-"))
                i += /^-(n|s|k|u|g|o|e|signal|kill-after)$/.test(words[i].text) ? 2 : 1;
            // timeout and nice take a duration or a number before the command.
            if ((name === "timeout" || name === "nice") && /^\d/.test(words[i]?.text ?? ""))
                i++;
            words = words.slice(i);
            continue;
        }
        if (SHELLS.has(name) || name === "eval") {
            const c = words.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x.text));
            const after = c > 0 && words[c + 1]?.text === "--" ? c + 2 : c + 1;
            const body = name === "eval" ? words.slice(1) : c > 0 && words[after] ? [words[after]] : undefined;
            if (body) {
                const inner = script(body, local, w, depth);
                if (inner)
                    return inner;
            }
            break;
        }
        // orchid run <kind> ... -- <command>, also through npm run orchid, npx, tsx or node.
        const dashes = words.map((x) => x.text).lastIndexOf("--");
        if (dashes > 0 && words.slice(0, dashes).some((x) => isOrchid(x.text))) {
            words = words.slice(dashes + 1);
            continue;
        }
        break;
    }
    return undefined;
}
/** Words that a shell will run as a script (`sh -c`, `eval`, `watch`): a script with an expansion in it is unknown. */
function script(body, at, w, depth) {
    if (!body.length)
        return undefined;
    if (body.some((a) => a.dynamic))
        return w.unsure("unknown");
    return walkScript(body.map((a) => a.text).join(" "), { ...clone(at) }, w, depth + 1);
}
