import { lstatSync, readdirSync } from "node:fs";
/**
 * A glob word as bash expands it on disk (#226 round 6). A check that judged `in/*` only by its
 * literal folder (`in/`) missed a match that is a link out of the worktree (`in/netrclink` to
 * ~/.netrc), and `i?/netrclink` had no literal folder past the worktree at all. So a pattern is
 * judged by what it matches: each match a plain path, judged where it really leads.
 *
 * Patterns are glob sources (round 7): the text of a word with each character bash takes
 * literally (quoted, escaped, or a known folder such as the cwd it is placed in) marked by LIT
 * before it. Only an unmarked `*`, `?` or `[` is a glob. A path with no unmarked glob is a literal
 * path, judged as written and where it leads, never cut at a glob character it only seems to hold
 * (`e/[n]etrc`, a worktree named `w[1]`).
 *
 * Matching is wider than bash's, never narrower (the design rule: when Orchid cannot be sure what a
 * pattern means, it reaches further): `*` and `?` also match a leading dot (as with dotglob); a
 * component that starts with a `.` also matches `.` and `..` (bash 5.1 and earlier, or
 * globskipdots off); every bracket expression (`[a-z]`, `[[:alpha:]]`, `[[=n=]]`, `[z-a]`, `[]]`)
 * matches any text, from its `[` to the last `]` of the component, so no reading of where a bracket
 * ends is narrower than bash's; and letters match in either case on every platform (nocaseglob). `**` matches
 * as `*` does and, as with globstar, any depth of real folders below (never through a link, as
 * bash 4.3 and later). No pattern can make it throw.
 *
 * Besides the matches, the result holds, for each folder the pattern's globs led to, that folder
 * with the rest of the pattern (`in/sshlink/*`): a pattern judged by its literal part, so a folder
 * reached through a link is judged where it leads even when nothing in it matches yet; and the
 * whole pattern read literally, the word bash leaves as written when nothing matches. A path a glob
 * leads to is a candidate whether it is there or not (one made before the command runs would match).
 */
/** Marks the next character of a glob source as literal. A word holds it only marked itself. */
export const LIT = "\u0001";
/**
 * A word's text read as a glob source where its quoting is lost (a caller holding only the text): its
 * globs and variables live, and a U+0001 in it (the mark itself) kept as a letter (#648 review: `rm -f
 * "n^A.md"` was judged as `n.md`). Every text-to-source fallback goes through this (test/shell/write-target.test.ts guards it).
 */
export const textSource = (text) => text.replaceAll(LIT, LIT + LIT);
/** Characters a glob source marks when literal: the globs, brace syntax, `~`, `$`, a backtick, and LIT itself. */
const SPECIAL = /[\u0001*?[\]{},~$`]/g;
/** `text` as a glob source whose every character is literal: a known path (the cwd, a tool's path). */
export const globEscape = (text) => text.replace(SPECIAL, (c) => LIT + c);
/** A glob source as the text it names when read literally (the word as bash leaves it on no match). */
export const globUnescape = (source) => source.replace(/\u0001([\s\S]?)/g, "$1");
/**
 * A Glob tool pattern as a glob source, read wider than the tool reads it (#226
 * round 7): `\\x` (an escape there) may be any one character, an extglob's `@( ) !( ) +( )` any
 * text, and `$` is text. `[...]`, `*`, `?` and braces are as in bash.
 */
export function toolPattern(pattern) {
    let out = "";
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === "\\" && process.platform !== "win32") {
            out += "?";
            i++;
        }
        else if ("()|!+@".includes(c))
            out += "*";
        else if (c === "$" || c === LIT)
            out += LIT + c;
        else
            out += c;
    }
    return out;
}
/** The index of the first unmarked character of `chars` in a glob source, or -1. */
export function unmarked(source, chars, from = 0) {
    for (let i = from; i < source.length; i++) {
        const c = source[i];
        if (c === LIT)
            i++;
        else if (chars.includes(c))
            return i;
    }
    return -1;
}
/**
 * The characters that, unmarked in a glob source, make bash rewrite the word: a glob (`*`, `?`,
 * `[`), a brace (`{`), a parameter or command substitution or `$'...'` (`$`, a backtick), and `~`.
 */
const EXPANDS = "*?[{$`~";
/**
 * THE ONE CHECK of a word's text for a security decision (#226 round 11, #317 class 1): whether
 * ANY word bash may make of `source` (a glob source; a plain string is read as one whose every
 * character is unmarked) could start with `prefix`. Braces are expanded first (BRACE_CAP; past it,
 * yes), and each alternative read left to right: a marked (quoted) character, or an unmarked one
 * that expands nothing, must equal the prefix's next character; an unmarked glob, `$` or backtick
 * before the prefix is matched may make any text, so the answer is yes. A leading `~` makes a home
 * folder (`~`, `~name`, `~+`, `~-`), which is absolute, or is left as written: it may start with
 * `/`, a drive (`C:`) or `~`, never with `-` or `@`. `*`, `?spec`, `[@]spec`, `{@spec,a.md}`,
 * `$(echo @spec)` and `$'\x40spec'` all may start with `@`; `./*`, `dir/*`, `{a,b}/x` and `~/x`
 * cannot. It only ever says no where bash cannot make the prefix: a check that refuses on yes may
 * only over-refuse. A guard test (test/shell/word-text-guard.test.ts) fails when a check in
 * src/shell or src/supervisor reads a word's text another way without a reason.
 */
export function mayStartWith(source, prefix) {
    const alts = braceWords(source);
    if (alts === undefined)
        return true;
    return alts.some((alt) => {
        let k = 0;
        for (let i = 0; i < alt.length && k < prefix.length; i++) {
            let c = alt[i];
            if (c === LIT) {
                c = alt[++i] ?? "";
                if (c !== prefix[k])
                    return false;
            }
            else if (c === "~" && i === 0)
                return /^[/\\~A-Za-z]/.test(prefix.slice(k));
            // A `{` left after brace expansion is text; a `~` past the start is text; a `[` with no `]` after it is text.
            else if (c !== "~" && c !== "{" && (c !== "[" || alt.includes("]", i + 1)) && EXPANDS.includes(c))
                return true;
            // An extglob (`@(-x|a)`) may make any text.
            else if ("@!+".includes(c) && alt[i + 1] === "(")
                return true;
            else if (c !== prefix[k])
                return false;
            k++;
        }
        return k >= prefix.length;
    });
}
/**
 * Where an extglob starts in a glob source (round 13), or -1: `@(`, `!(`, `+(`, `*(` or `?(` with the
 * first character unmarked. bash reads them as globs once `shopt -s extglob` is on, which a command
 * may turn on, and Claude Code's shell snapshot may already have on: they count as globs in every
 * check, whether or not they are on. `@`, `!`, `+` and `(` are never marked, so a quoted `@(` counts
 * too, which only over-refuses.
 */
export function extglobAt(source, from = 0) {
    for (let i = from; i + 1 < source.length; i++) {
        const c = source[i];
        if (c === LIT)
            i++;
        else if ("@!+*?".includes(c) && source[i + 1] === "(")
            return i;
    }
    return -1;
}
/**
 * Whether bash may rewrite the word `source` into other text: it holds an unmarked glob, brace, `$`,
 * backtick or `~` (EXPANDS). A `[` counts only with a `]` after it, as in bash, so `[` and `[[` as
 * commands are themselves.
 */
export function mayExpand(source) {
    if (extglobAt(source) >= 0)
        return true;
    for (let at = unmarked(source, EXPANDS); at >= 0; at = unmarked(source, EXPANDS, at + 1)) {
        if (source[at] !== "[" || source.includes("]", at + 1))
            return true;
    }
    return false;
}
/**
 * Whether bash may make `source` into anything but one word Orchid can judge as a path (round 12):
 * mayExpand, except for a leading `~`, `~name`, `~+` or `~-` before the first `/`, which is one
 * folder (the home, the current or the previous one), never several words or an option. An option's
 * value such as `--rawfile k ~/x` is then a path like any other, judged where it leads.
 */
export function mayExpandPastTilde(source) {
    const tilde = /^~[A-Za-z0-9._+-]*(?=\/|$)/.exec(source);
    return mayExpand(tilde ? source.slice(tilde[0].length) : source);
}
/** The most words one brace expression may expand to before a check refuses it rather than judge each. */
export const BRACE_CAP = 64;
/**
 * The first brace expression in `w` that bash expands: [start, end, alternatives]. A sequence
 * (`{1..9}`, `{a..z}`) is the glob `*`, since what it makes never holds a separator; a brace with
 * neither is literal text, as in bash. `${` is a variable, not a brace.
 */
function firstBrace(w) {
    for (let i = 0; i < w.length; i++) {
        // A character marked literal (a quoted `{`, src/shell/glob.ts) is no brace.
        if (w[i] === LIT) {
            i++;
            continue;
        }
        if (w[i] !== "{" || (i > 0 && w[i - 1] === "$" && w[i - 2] !== LIT))
            continue;
        let depth = 0;
        const cuts = [];
        for (let j = i; j < w.length; j++) {
            const c = w[j];
            if (c === LIT)
                j++;
            else if (c === "{")
                depth++;
            else if (c === "}" && --depth === 0) {
                const body = w.slice(i + 1, j);
                if (cuts.length) {
                    const edges = [i, ...cuts, j];
                    return [i, j, edges.slice(1).map((e, k) => w.slice(edges[k] + 1, e))];
                }
                if (/^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(\.\.-?\d+)?$/.test(body))
                    return [i, j, ["*"]];
                break;
            }
            else if (c === "," && depth === 1)
                cuts.push(j);
        }
    }
    return undefined;
}
/**
 * Bash's brace expansion of a word (#226): `{,~/.ssh/}id_rsa` is `id_rsa` and `~/.ssh/id_rsa`.
 * Undefined past BRACE_CAP words, for the caller to refuse.
 */
export function braceWords(word, cap = BRACE_CAP) {
    const out = [];
    const todo = [word];
    while (todo.length) {
        const w = todo.pop();
        const b = firstBrace(w);
        if (!b)
            out.push(w);
        else
            for (const alt of b[2])
                todo.push(w.slice(0, b[0]) + alt + w.slice(b[1] + 1));
        if (out.length + todo.length > cap)
            return undefined;
    }
    return out;
}
/** The most paths one word may expand to before a check counts it as reaching anywhere. */
export const MATCH_CAP = 512;
/** The most folders one word may read. */
export const DIR_CAP = 256;
/** Whether a glob source (a path component or a whole path) holds a glob bash expands: an unmarked `*`, `?` or `[`. */
export const hasGlob = (source) => unmarked(source, "*?[") >= 0 || extglobAt(source) >= 0;
/** The last `]` of a component at or after `from` (marked or not), or -1: where a bracket that opens at `from` may end at the latest. */
function lastClose(component, from) {
    for (let j = component.length - 1; j > from; j--)
        if (component[j] === "]")
            return j;
    return -1;
}
/**
 * A component's pattern as a regular expression, wider than bash's: a bracket expression, whatever
 * it holds, matches any text from its `[` to the last `]` of the component (an unclosed `[` is
 * literal). It never builds a bracket class, so no pattern can make RegExp throw.
 */
export function componentRegex(component) {
    let re = "";
    for (let i = 0; i < component.length; i++) {
        const c = component[i];
        if (c === LIT) {
            if (i + 1 < component.length)
                re += escape(component[++i]);
        }
        else if ("@!+*?".includes(c) && component[i + 1] === "(") {
            // An extglob matches any text up to the last `)` of the component, as wide as a bracket.
            const close = component.lastIndexOf(")");
            re += "[\\s\\S]*";
            if (close > i)
                i = close;
            else
                i++;
        }
        else if (c === "*")
            re += "[\\s\\S]*";
        else if (c === "?")
            re += "[\\s\\S]";
        else if (c === "[") {
            const close = lastClose(component, i + 1);
            if (close < 0)
                re += "\\[";
            else {
                re += "[\\s\\S]*";
                i = close;
            }
        }
        else
            re += escape(c);
    }
    try {
        // Letters match in either case on every platform: bash's nocaseglob, which a command may turn on (round 8).
        return new RegExp(`^${re}$`, "i");
    }
    catch {
        // Not expected (every character is escaped); a pattern Orchid cannot read matches everything.
        return /^[\s\S]*$/;
    }
}
const escape = (c) => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
/**
 * Whether a component may match `.` and `..`: it starts with a dot, marked or not. bash matches a
 * leading dot only by a dot written as one, never by a bracket (`[.]*` does not match `..`, with
 * dotglob or globskipdots off too), so a leading bracket is not counted (round 8).
 */
const matchesDots = (component) => component[0] === "." || (component[0] === LIT && component[1] === ".");
/** Undefined: past a cap, or a folder that could not be read for a reason other than not being there. */
class Over extends Error {
}
/**
 * Every path `pattern` (an absolute glob source, braces and `~` already expanded) may name on disk,
 * as glob sources, and the partial patterns and literal reading described above; `[pattern]` when
 * it holds no glob. A match is a literal path (all of it marked). Undefined past MATCH_CAP paths or
 * DIR_CAP folders read, or on an error reading a folder other than its absence: the caller counts
 * the word as reaching too far to judge. With `names` (the Glob tool, which lists names and does
 * not follow links), a `**` is not walked: the folders before it are expanded and the rest judged
 * by its literal part.
 */
export function globMatches(pattern, opts = {}) {
    const sep = process.platform === "win32" ? /[\\/]/ : /\//;
    const parts = pattern.split(sep);
    const join = process.platform === "win32" ? "\\" : "/";
    if (!parts.some(hasGlob))
        return [pattern];
    // The root (`/` gives "", `C:\` gives "C:") is the first part; it holds no glob.
    let current = [parts[0]];
    // The word as written, which bash keeps when nothing matches: a literal path.
    const out = new Set([globEscape(globUnescape(pattern))]);
    let reads = 0;
    const add = (p) => {
        out.add(p);
        if (out.size > MATCH_CAP)
            throw new Over();
    };
    /** The names in a folder given as a glob source (every glob in it already expanded). */
    const list = (source) => {
        if (++reads > DIR_CAP)
            throw new Over();
        const dir = globUnescape(source);
        try {
            // The root, and on Windows a bare drive (`C:` alone is that drive's current folder), read as the folder itself.
            return readdirSync(dir === "" || /^[A-Za-z]:$/.test(dir) ? dir + join : dir);
        }
        catch (err) {
            const code = err.code;
            if (code === "ENOENT" || code === "ENOTDIR")
                return [];
            throw new Over();
        }
    };
    /** The real folders under `dir`, at any depth, links not followed (globstar). */
    const below = (dir) => {
        const found = [];
        const todo = [dir];
        while (todo.length) {
            const d = todo.pop();
            for (const name of list(d)) {
                const p = d + join + globEscape(name);
                let real = false;
                try {
                    real = lstatSync(globUnescape(p)).isDirectory();
                }
                catch {
                    real = false;
                }
                if (real) {
                    found.push(p);
                    todo.push(p);
                    if (found.length > MATCH_CAP)
                        throw new Over();
                }
            }
        }
        return found;
    };
    try {
        for (let k = 1; k < parts.length; k++) {
            const part = parts[k];
            if (!hasGlob(part)) {
                current = current.map((c) => c + join + part);
                continue;
            }
            const rest = parts.slice(k).join(join);
            // Each folder reached so far, with the rest of the pattern: judged by its literal part.
            for (const c of current)
                add(c + join + rest);
            if (part === "**" && opts.names)
                return [...out];
            const re = componentRegex(part);
            const dots = matchesDots(part) ? [".", ".."] : [];
            const next = new Set();
            for (const c of current) {
                for (const name of [...dots, ...list(c)])
                    if (re.test(name))
                        next.add(c + join + globEscape(name));
                if (part === "**") {
                    next.add(c);
                    for (const d of below(c))
                        next.add(d);
                }
                if (next.size > MATCH_CAP)
                    throw new Over();
            }
            current = [...next];
        }
        // Each full path, there or not: bash prints only one that is there, but one made between the
        // check and the run (a literal tail past a glob, `in/[s]shlink/id_rsa`) would be read too.
        for (const c of current)
            add(c);
    }
    catch (err) {
        if (err instanceof Over)
            return undefined;
        throw err;
    }
    return [...out];
}
/** A component's pattern as tokens, as wide as componentRegex: a bracket or an extglob is any text. */
function componentTokens(component) {
    const out = [];
    for (let i = 0; i < component.length; i++) {
        const c = component[i];
        if (c === LIT) {
            if (i + 1 < component.length)
                out.push({ char: component[++i] });
        }
        else if ("@!+*?".includes(c) && component[i + 1] === "(") {
            const close = component.lastIndexOf(")");
            out.push({ star: true });
            i = close > i ? close : i + 1;
        }
        else if (c === "*")
            out.push({ star: true });
        else if (c === "?")
            out.push({ any: true });
        else if (c === "[" && lastClose(component, i + 1) >= 0) {
            out.push({ star: true });
            i = lastClose(component, i + 1);
        }
        else
            out.push({ char: c });
    }
    return out;
}
/**
 * A name both `component` (a glob source's path component) and `pattern` (a name pattern whose `*`
 * is any text, src/authority/paths.ts PROTECTED_NAMES) may match, or undefined when they meet on
 * none (round 13): `settings-*` and `settings*.json` meet on `settings-.json`, `*.ts` and
 * `ROADMAP.md` on none. Letters meet in either case (nocaseglob); the name takes the pattern's case,
 * so the rule it came from matches it. As wide as componentRegex, never narrower.
 */
export function meetName(component, pattern) {
    const a = componentTokens(component);
    const b = [...pattern].map((c) => (c === "*" ? { star: true } : { char: c }));
    const memo = new Map();
    const meet = (i, j) => {
        const key = i * (b.length + 1) + j;
        if (memo.has(key))
            return memo.get(key) ?? undefined;
        let found;
        const x = a[i];
        const y = b[j];
        if (x === undefined && y === undefined)
            found = "";
        else if (x !== undefined && "star" in x) {
            // The star makes nothing, or takes the other side's next character (or star) as well.
            found = meet(i + 1, j);
            if (found === undefined && y !== undefined) {
                const rest = meet(i, j + 1);
                if (rest !== undefined)
                    found = ("star" in y ? "" : "char" in y ? y.char : "x") + rest;
            }
        }
        else if (y !== undefined && "star" in y) {
            found = meet(i, j + 1);
            if (found === undefined && x !== undefined) {
                const rest = meet(i + 1, j);
                if (rest !== undefined)
                    found = ("char" in x ? x.char : "x") + rest;
            }
        }
        else if (x !== undefined && y !== undefined) {
            const c = "char" in y ? ("char" in x ? (x.char.toLowerCase() === y.char.toLowerCase() ? y.char : undefined) : y.char) : "char" in x ? x.char : "x";
            const rest = c === undefined ? undefined : meet(i + 1, j + 1);
            if (rest !== undefined)
                found = c + rest;
        }
        memo.set(key, found ?? null);
        return found;
    };
    return meet(0, 0);
}
/** How to write a word that may become an option. `./` is wrong before a variable, which may hold a full path, and before a name xargs reads. */
export const asFileAdvice = (word) => word === "<stdin>" ? "Name the files on the line instead of piping them in." : /^[$`]/.test(word) ? `Put -- before ${word}.` : `Write ./${word} instead of ${word}, and put file names after --.`;
