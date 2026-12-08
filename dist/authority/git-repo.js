import { lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathKey, tryReal } from "./real-path.js";
/**
 * Which git folder an agent's git would open, by reading the file system as git does (#228, PR #283
 * review), and whether its config could be one an agent wrote.
 *
 * Agents cannot write in a `.git` folder (the protected paths), so config there is the owner's or
 * git's own. But a `.git` that is a file (`gitdir: ../fake`) or a link sends git to any folder, and a
 * program the shell check cannot read (python, node) can write one: `git -C gf push https://x/...`
 * then followed the planted folder's `url.<base>.insteadOf`, and `git status` ran its fsmonitor. So
 * git is allowed to open a git folder only when it is a real `.git` folder or inside one (a
 * submodule's `.git/modules/<name>`), and a linked worktree's `.git/worktrees/<name>` only for the
 * checkout that folder's own `gitdir` record names (the main repository's records, never the
 * worktree's `.git` file alone).
 *
 * File reads only, no git: one walk up from where git starts, as git's discovery walks. Never
 * throws: what cannot be read is refused.
 */
/** Advice when git would open a git folder that is not one. */
export const PLANTED_ADVICE = "Run git in your own checkout (git -C <dir>), or name its .git folder.";
/** The largest `.git` file read; git's own are one short line. */
const MAX_GITFILE = 4096;
/** The folder a `.git` file names, resolved from the file's folder; undefined when it is not one git reads. */
function gitfileTarget(file) {
    const s = statSync(file);
    if (!s.isFile() || s.size > MAX_GITFILE)
        return undefined;
    const m = /^gitdir: ?(.+?)[\r\n\s]*$/s.exec(readFileSync(file, "utf8"));
    if (!m || m[1].includes("\n"))
        return undefined;
    return path.resolve(path.dirname(file), m[1]);
}
/**
 * Why the git folder `target` (as named or as found, before links) may not be opened from the
 * `.git` file or link `via` (undefined when named directly), or undefined.
 */
function gitFolderProblem(target, via, shown) {
    const at = tryReal(target);
    if (at === undefined)
        return `\`${shown}\` leads to ${target}, which Orchid cannot resolve. ${PLANTED_ADVICE}`;
    let s;
    try {
        s = statSync(at);
    }
    catch {
        // Nothing there yet (an earlier command of the line may make it): judged by its name.
        s = undefined;
    }
    // A link to a `.git` file, or `--git-dir` naming one: git reads it as a `.git` file.
    if (s?.isFile()) {
        if (via !== undefined && via !== target)
            return `\`${shown}\` leads to another .git file. ${PLANTED_ADVICE}`;
        const next = gitfileTarget(at);
        if (next === undefined)
            return `\`${shown}\` is a .git file Orchid cannot read. ${PLANTED_ADVICE}`;
        return gitFolderProblem(next, at, shown);
    }
    const parts = at.split(/[\\/]/).map(pathKey);
    const dotgit = parts.lastIndexOf(".git");
    if (dotgit < 0)
        return `\`${shown}\` leads to ${at}, which is not a .git folder, so its config may be one an agent wrote, and git would follow it (a URL rewrite, a program to run). ${PLANTED_ADVICE}`;
    // `<repo>/.git/worktrees/<name>`: only for the checkout its own record names.
    if (parts[dotgit + 1] === "worktrees" && parts.length === dotgit + 3) {
        let recorded;
        try {
            const r = lstatSync(path.join(at, "gitdir"));
            if (r.isFile() && r.size <= MAX_GITFILE)
                recorded = readFileSync(path.join(at, "gitdir"), "utf8").trim();
        }
        catch {
            recorded = undefined;
        }
        const from = via === undefined ? undefined : tryReal(via);
        if (!recorded || from === undefined || tryReal(path.resolve(at, recorded)) !== from)
            return `\`${shown}\` leads to the worktree record ${at}, which records another checkout. ${PLANTED_ADVICE}`;
    }
    return undefined;
}
/**
 * Why git started in `dir` with no git folder named may not run: the first `.git` above it (as
 * git's discovery finds it) is a file or link leading to a git folder an agent could have made.
 */
export function discoveredRepoProblem(dir, shown = dir) {
    try {
        const start = tryReal(dir);
        if (start === undefined)
            return `Orchid cannot resolve ${shown}, so it cannot tell which repository git would open there. ${PLANTED_ADVICE}`;
        for (let d = start;; d = path.dirname(d)) {
            const dot = path.join(d, ".git");
            let s;
            try {
                s = lstatSync(dot);
            }
            catch {
                s = undefined;
            }
            if (s?.isDirectory())
                return undefined;
            if (s)
                return gitFolderProblem(s.isSymbolicLink() ? dot : (gitfileTarget(dot) ?? dot), s.isSymbolicLink() ? undefined : dot, path.relative(start, dot) || ".git");
            if (path.dirname(d) === d)
                return undefined;
        }
    }
    catch (err) {
        return `Orchid cannot tell which repository git would open in ${shown} (${err.message}). ${PLANTED_ADVICE}`;
    }
}
/** Why git may not open the git folder `named` (`--git-dir`), followed as git does; `shown` is the word as written. */
export function namedRepoProblem(named, shown) {
    try {
        return gitFolderProblem(named, undefined, shown);
    }
    catch (err) {
        return `Orchid cannot tell which repository \`${shown}\` is (${err.message}). ${PLANTED_ADVICE}`;
    }
}
