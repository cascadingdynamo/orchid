import { lstatSync, readdirSync } from "node:fs";
/**
 * A glob word as bash expands it on disk (#226 round 6). A check that judged `in/*` only by its
 * literal folder (`in/`) missed a match that is a link out of the worktree (`in/netrclink` to
 * ~/.netrc), and `i?/netrclink` had no literal folder past the worktree at all. So a pattern is
 * judged by what it matches: each match a plain path, judged where it really leads.
 *
 * Matching is wider than bash's, never narrower: `*` and `?` also match a leading dot (as with
 * dotglob), and on Windows and macOS letters match in either case. `**` matches as `*` does and,
 * as with globstar, any depth of real folders below (never through a link, as bash 4.3 and later).
 *
 * Besides the matches, the result holds, for each folder the pattern's globs led to, that folder
 * with the rest of the pattern (`in/sshlink/*`): a pattern judged by its literal part, so a folder
 * reached through a link is judged where it leads even when nothing in it matches yet.
 */
/** The most paths one word may expand to before a check counts it as reaching anywhere. */
export const MATCH_CAP = 512;
/** The most folders one word may read. */
export const DIR_CAP = 256;
/** Whether a path component holds a glob character bash expands. */
export const hasGlob = (component) => /[*?[]/.test(component);
/** A component's pattern as a regular expression, as bash matches names (`[!a]` and `[^a]` negate; an unclosed `[` is literal). */
function componentRegex(component) {
    let re = "";
    for (let i = 0; i < component.length; i++) {
        const c = component[i];
        if (c === "\\" && i + 1 < component.length)
            re += escape(component[++i]);
        else if (c === "*")
            re += "[\\s\\S]*";
        else if (c === "?")
            re += "[\\s\\S]";
        else if (c === "[") {
            const close = component.indexOf("]", i + (component[i + 1] === "!" || component[i + 1] === "^" ? 3 : 2));
            if (close < 0) {
                re += "\\[";
                continue;
            }
            let body = component.slice(i + 1, close);
            const negate = body.startsWith("!") || body.startsWith("^");
            if (negate)
                body = body.slice(1);
            re += `[${negate ? "^" : ""}${body.replace(/\\/g, "\\\\").replace(/\]/g, "\\]")}]`;
            i = close;
        }
        else
            re += escape(c);
    }
    return new RegExp(`^${re}$`, process.platform === "win32" || process.platform === "darwin" ? "i" : "");
}
const escape = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** Undefined: past a cap, or a folder that could not be read for a reason other than not being there. */
class Over extends Error {
}
/**
 * Every path `pattern` (absolute, braces and `~` already expanded) may name on disk, and the
 * partial patterns described above; `[pattern]` when it holds no glob. Undefined past MATCH_CAP
 * paths or DIR_CAP folders read, or on an error reading a folder other than its absence: the
 * caller counts the word as reaching anywhere. With `names` (the Glob tool, which lists names and
 * does not follow links), a `**` is not walked: the folders before it are expanded and the rest
 * judged by its literal part.
 */
export function globMatches(pattern, opts = {}) {
    const sep = process.platform === "win32" ? /[\\/]/ : /\//;
    const parts = pattern.split(sep);
    const join = process.platform === "win32" ? "\\" : "/";
    if (!parts.some(hasGlob))
        return [pattern];
    // The root (`/` gives "", `C:\` gives "C:") is the first part; it holds no glob.
    let current = [parts[0]];
    const out = new Set();
    let reads = 0;
    const add = (p) => {
        out.add(p);
        if (out.size > MATCH_CAP)
            throw new Over();
    };
    const list = (dir) => {
        if (++reads > DIR_CAP)
            throw new Over();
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
                const p = d + join + name;
                let real = false;
                try {
                    real = lstatSync(p).isDirectory();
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
            const next = new Set();
            for (const c of current) {
                for (const name of list(c))
                    if (re.test(name))
                        next.add(c + join + name);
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
        for (const c of current) {
            // A full path past a glob exists only if bash would print it: a literal tail may not.
            try {
                lstatSync(c);
                add(c);
            }
            catch {
                // not there: bash leaves no such match
            }
        }
    }
    catch (err) {
        if (err instanceof Over)
            return undefined;
        throw err;
    }
    return [...out];
}
