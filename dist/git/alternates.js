import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { readRegularFile } from "../fs/regular-file.js";
import { LINE_BREAK } from "../text/lines.js";
/** The files through which git borrows objects from another repository, relative to a git folder. */
export const ALTERNATES_FILES = ["objects/info/alternates", "objects/info/http-alternates"];
/**
 * Files of a git folder that make git read its objects, refs or history from another folder, or
 * through another history (git's get_common_dir_noenv and the graft file): any one of them, of any
 * kind or content, is refused. Nothing Orchid or the sandbox makes in a clone has one.
 */
export const REDIRECT_FILES = ["commondir", "info/grafts"];
/** The folders of a git folder whose entries git opens as objects or refs: only plain files and folders there. */
const STORE_FOLDERS = ["objects", "refs", "reftable"];
/** Files git reads refs from, whose link would point it elsewhere. */
const REF_FILES = ["HEAD", "packed-refs"];
/** The most an alternates file is read: past an empty one, any size is refused anyway. */
const ALTERNATES_MAX = 64 * 1024;
/** How deep a store folder is walked: objects/<xx>/<file> and refs/heads/<a>/<b>/... fit well inside. */
const STORE_DEPTH = 32;
/**
 * Environment variables that make git read objects or refs from another folder than the one it was
 * given (#537 review): none is carried into git Orchid runs on, from or into an agent's repository,
 * and none is inherited from Orchid's own environment by any git it runs (daemon-git.ts baseEnv).
 * A place's pin sets GIT_COMMON_DIR itself, to the main repository, for a linked worktree.
 */
export const REDIRECT_VARS = ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"];
/**
 * Why the alternates file `file` makes the repository borrow objects from elsewhere, or undefined
 * when it borrows nothing (#537). The one judge of an alternates or http-alternates file:
 *
 * - absent: borrows nothing;
 * - a regular file of zero bytes: borrows nothing. Claude Code's sandbox makes exactly that as the
 *   mount point of a path it protects (sandbox-runtime opens it with `wx`, writing nothing), in
 *   every clone a sandboxed process runs in, so its existence alone is no sign of anything;
 * - anything else is refused. One byte is enough: git reads a line of only a space (or a tab, CR,
 *   form feed, BOM, NBSP, U+2028 ...) as the relative folder `objects/<that>`, which a link can
 *   send anywhere (#537 review). So is a link (even to an empty file), a FIFO, a folder, a device,
 *   a file too large or one that can't be read.
 *
 * Read once, through the no-follow, non-blocking regular-file reader: what is judged is what was
 * read, with no gap between a check and the read for a link or FIFO to be swapped in.
 */
export function alternatesProblem(file) {
    let text;
    try {
        text = readRegularFile(file, ALTERNATES_MAX, { noFollow: true });
    }
    catch (err) {
        if (err.code === "ENOENT")
            return undefined;
        return `${file} is not an empty regular file (${err.message.split(LINE_BREAK)[0]}), so git could borrow objects through it`;
    }
    // utf8 of any byte is at least one character: "" is zero bytes, and only that.
    return text === "" ? undefined : `${file} borrows objects from elsewhere`;
}
/** Why the path `p` of a git folder, which must not be a link, is one (or can't be looked at), or undefined. */
function linkProblem(p) {
    try {
        return lstatSync(p).isSymbolicLink() ? `${p} is a link, so git could read it from elsewhere` : undefined;
    }
    catch (err) {
        return err.code === "ENOENT" ? undefined : `${p} can't be looked at (${err.message.split(LINE_BREAK)[0]})`;
    }
}
/** The first entry under the store folder `dir` that is neither a plain file nor a folder (a link, a FIFO, a device), or undefined. */
function storeProblem(dir, depth = 0) {
    // A branch named with more than STORE_DEPTH parts (a/b/c/...) is refused too: Orchid walks no deeper.
    if (depth > STORE_DEPTH)
        return `${dir} is nested more than ${STORE_DEPTH} folders deep (a branch or tag name with more than ${STORE_DEPTH} slash-separated parts), deeper than Orchid checks a git folder, so it reads none of it`;
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch (err) {
        return err.code === "ENOENT" && depth === 0 ? undefined : `${dir} can't be read (${err.message.split(LINE_BREAK)[0]})`;
    }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        // The type is the entry's own (lstat), never what a link points at.
        if (e.isDirectory()) {
            const deeper = storeProblem(p, depth + 1);
            if (deeper)
                return deeper;
        }
        else if (!e.isFile())
            return `${p} is ${e.isSymbolicLink() ? "a link" : "not a plain file"}, so git could read objects or refs from elsewhere`;
    }
    return undefined;
}
/**
 * Why git working in the git folder `gitdir` could read objects, refs or history from somewhere
 * else, or undefined when it reads only what is in it (#537 and its review). The one judge, for
 * every place Orchid reads a repository an agent could have written (cloneProblem, historyCopy):
 *
 * - an alternates or http-alternates file that is not absent or empty (alternatesProblem);
 * - a `commondir` or `info/grafts` of any kind;
 * - `objects` that is not a folder of its own (a link), and any link, FIFO or device anywhere under
 *   `objects`, `refs` or `reftable` (a link `objects/ ` is where a one-space alternates line points);
 * - `HEAD` or `packed-refs` as a link.
 *
 * The folder `gitdir` itself is the caller's to judge (a clone's `.git` must be a folder, not a
 * `gitdir:` file pointing elsewhere).
 */
export function gitFolderProblem(gitdir) {
    for (const f of ALTERNATES_FILES) {
        const problem = alternatesProblem(path.join(gitdir, f));
        if (problem)
            return problem;
    }
    for (const f of REDIRECT_FILES) {
        const p = path.join(gitdir, f);
        try {
            lstatSync(p);
            return `${p} exists, so git could read objects, refs or history from elsewhere`;
        }
        catch (err) {
            if (err.code !== "ENOENT")
                return `${p} can't be looked at (${err.message.split(LINE_BREAK)[0]})`;
        }
    }
    try {
        if (!lstatSync(path.join(gitdir, "objects")).isDirectory())
            return `${path.join(gitdir, "objects")} is not a folder`;
    }
    catch {
        return `${path.join(gitdir, "objects")} is not a folder`;
    }
    for (const f of REF_FILES) {
        const problem = linkProblem(path.join(gitdir, f));
        if (problem)
            return problem;
    }
    for (const d of STORE_FOLDERS) {
        const p = path.join(gitdir, d);
        if (d !== "objects") {
            const link = linkProblem(p);
            if (link)
                return link;
        }
        const problem = storeProblem(p);
        if (problem)
            return problem;
    }
    return undefined;
}
