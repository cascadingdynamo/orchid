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
/** Characters a glob source marks when literal: the globs, brace syntax, `~`, `$`, and LIT itself. */
const SPECIAL = /[\u0001*?[\]{},~$]/g;
/** `text` as a glob source whose every character is literal: a known path (the cwd, a tool's path). */
export const globEscape = (text) => text.replace(SPECIAL, (c) => LIT + c);
/** A glob source as the text it names when read literally (the word as bash leaves it on no match). */
export const globUnescape = (source) => source.replace(/\u0001([\s\S]?)/g, "$1");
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
/** The most paths one word may expand to before a check counts it as reaching anywhere. */
export const MATCH_CAP = 512;
/** The most folders one word may read. */
export const DIR_CAP = 256;
/** Whether a glob source (a path component or a whole path) holds a glob bash expands: an unmarked `*`, `?` or `[`. */
export const hasGlob = (source) => unmarked(source, "*?[") >= 0;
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
