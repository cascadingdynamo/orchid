import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularBytes, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { pathKey, tryReal } from "./real-path.js";
import { adminOf } from "../git/scratch.js";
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
 * A `.git` file or link (one an agent can make, unlike a `.git` folder) may also lead only into the
 * agent's own checkout or its own git folder (`own`, PR #283 round 3): one naming the main
 * repository's `.git`, or another place's, would let `git -C <dir> remote set-url` or `config`
 * write config that is not the agent's.
 *
 * File reads only, no git: one walk up from where git starts, as git's discovery walks. Never
 * throws: what cannot be read is refused.
 *
 * The walk looks only for `.git` at each folder, so it depends on git not taking a folder itself
 * for a bare repository on the way up: agents' git runs with `safe.bareRepository=explicit`
 * (AGENT_GIT_CONFIG in src/git/safe.ts, and agentRepoGit's probes), and git without it would open a
 * planted bare repository (`HEAD`, `objects/`, `refs/`, `config`) the walk never judged.
 */
/** Advice when git would open a git folder that is not one. */
export const PLANTED_ADVICE = "Run git in your own checkout (git -C <dir>), or name its .git folder.";
/** The largest `.git` file read; git's own are one short line. */
const MAX_GITFILE = 4096;
/** `p` from the folder `dir`, joined as git joins it: not normalised, so `link/..` is resolved as the OS walks it (tryReal). */
const from = (dir, p) => (path.isAbsolute(p) ? p : dir + path.sep + p);
const UTF8 = new TextDecoder("utf-8", { fatal: true });
/**
 * The folder a `.git` file names, read exactly as git's read_gitfile_gently reads it (PR #283
 * review): the exact prefix `gitdir: `, only trailing `\n` and `\r` stripped (a trailing space is
 * part of the name: `gitdir: ../.git ` opens `.git `), and the path ends at a NUL as git's C string
 * does. Undefined when git would not read it as one, or the name is not UTF-8.
 */
export function gitfileTarget(file) {
    const s = statSync(file);
    if (!s.isFile() || s.size > MAX_GITFILE)
        return undefined;
    const buf = readRegularBytes(file, PROJECT_FILE_MAX);
    if (buf.length < 9 || buf.subarray(0, 8).toString("latin1") !== "gitdir: ")
        return undefined;
    let len = buf.length;
    while (len > 0 && (buf[len - 1] === 0x0a || buf[len - 1] === 0x0d))
        len--;
    if (len < 9)
        return undefined;
    let name = buf.subarray(8, len);
    const nul = name.indexOf(0);
    if (nul >= 0)
        name = name.subarray(0, nul);
    if (name.length === 0)
        return undefined;
    let text;
    try {
        text = UTF8.decode(name);
    }
    catch {
        return undefined;
    }
    return from(path.dirname(file), text);
}
/** `p` is `top` or inside it (both real paths), compared as the OS compares names. */
function isWithin(p, top) {
    const a = pathKey(p);
    const b = pathKey(top).replace(/[\\/]+$/, "");
    return a === b || a.startsWith(b + "/") || a.startsWith(b + "\\");
}
/**
 * The real folders a `.git` file or link of the agent's may lead into (gitFolderProblem): its own
 * checkout `top` (a repository git made inside it too), `top/.git`, and, for a linked worktree of
 * the main repository at `root`, the admin folder the main repository's own records give `top`
 * (`.git/worktrees/<name>`, whose `gitdir` names `top/.git`). Never the target of `top`'s `.git`
 * file: an agent can rewrite that file to name any git folder (PR #283 round 4).
 */
export function ownGitPlaces(top, root) {
    const out = [tryReal(top), tryReal(path.join(top, ".git"))];
    if (root !== undefined && tryReal(root) !== tryReal(top)) {
        const admin = adminOf(path.join(root, ".git"), top);
        if (admin !== undefined)
            out.push(tryReal(admin));
    }
    return out.filter((p) => p !== undefined);
}
/** Whether git reads `head` as a HEAD (git's validate_headref): a link into refs/, `ref: refs/...`, or an object name. */
function validHead(head) {
    let l;
    try {
        l = lstatSync(head);
    }
    catch {
        return false;
    }
    if (l.isSymbolicLink())
        return readlinkSync(head).startsWith("refs/");
    if (!l.isFile())
        return false;
    const text = readRegularBytes(head, PROJECT_FILE_MAX).subarray(0, 255).toString("latin1");
    if (text.length < 4)
        return false;
    if (text.startsWith("ref:") && /^[ \t\n\r]*refs\//.test(text.slice(4)))
        return true;
    return /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})/.test(text);
}
/** The folder a git folder's `commondir` file names (git's get_common_dir_noenv), or undefined when it has none. */
function commonDirOf(gitdir) {
    const file = path.join(gitdir, "commondir");
    try {
        statSync(file);
    }
    catch {
        return undefined;
    }
    // git reads it whole, strips trailing newlines, and dies if it cannot read it: so does this (refused).
    let len = 0;
    const buf = readRegularBytes(file, PROJECT_FILE_MAX);
    len = buf.length;
    while (len > 0 && (buf[len - 1] === 0x0a || buf[len - 1] === 0x0d))
        len--;
    let name = buf.subarray(0, len);
    const nul = name.indexOf(0);
    if (nul >= 0)
        name = name.subarray(0, nul);
    return from(gitdir, UTF8.decode(name));
}
/** Whether git takes `dir` as a git folder (git's is_git_directory): a valid HEAD, and objects and refs in it or in its commondir. */
function isGitDirectory(dir) {
    if (!validHead(path.join(dir, "HEAD")))
        return false;
    const common = commonDirOf(dir) ?? dir;
    const reachable = (p) => {
        try {
            accessSync(p, constants.X_OK);
            return true;
        }
        catch {
            return false;
        }
    };
    return reachable(path.join(common, "objects")) && reachable(path.join(common, "refs"));
}
/**
 * Why the git folder `target` (as named or as found, before links) may not be opened from the
 * `.git` file or link `via` (undefined when named directly), or undefined.
 */
function gitFolderProblem(target, via, shown, own, indirect) {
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
        return gitFolderProblem(next, at, shown, own, true);
    }
    const parts = at.split(/[\\/]/).map((p) => pathKey(p));
    const dotgit = parts.lastIndexOf(".git");
    if (dotgit < 0)
        return `\`${shown}\` leads to ${at}, which is not a .git folder, so its config may be one an agent wrote, and git would follow it (a URL rewrite, a program to run). ${PLANTED_ADVICE}`;
    if (indirect && own && !own.some((o) => isWithin(at, o)))
        return `\`${shown}\` leads to the git folder ${at}, which is not your own checkout's: git there would read and write another repository's config. ${PLANTED_ADVICE}`;
    // `<repo>/.git/worktrees/<name>`: only for the checkout its own record names.
    if (parts[dotgit + 1] === "worktrees" && parts.length === dotgit + 3) {
        let recorded;
        try {
            const r = lstatSync(path.join(at, "gitdir"));
            if (r.isFile() && r.size <= MAX_GITFILE)
                recorded = readRegularFile(path.join(at, "gitdir"), PROJECT_FILE_MAX).trim();
        }
        catch {
            recorded = undefined;
        }
        if (!recorded || via === undefined || tryReal(via) === undefined || tryReal(path.resolve(at, recorded)) !== tryReal(via))
            return `\`${shown}\` leads to the worktree record ${at}, which records another checkout. ${PLANTED_ADVICE}`;
    }
    // Git reads config, refs and objects from the folder `commondir` names (a linked worktree's
    // record names its main `.git`): it is judged the same way, as a folder named directly.
    if (s?.isDirectory()) {
        const common = commonDirOf(at);
        if (common !== undefined) {
            const c = tryReal(common);
            if (c === undefined)
                return `\`${shown}\` shares the git folder ${common}, which Orchid cannot resolve. ${PLANTED_ADVICE}`;
            if (!c.split(/[\\/]/).map((p) => pathKey(p)).includes(".git"))
                return `\`${shown}\` shares the git folder ${c} (its commondir), which is not a .git folder, so its config may be one an agent wrote. ${PLANTED_ADVICE}`;
        }
    }
    return undefined;
}
/**
 * Why git started in `dir` with no git folder named may not run: the repository git's discovery
 * finds there is one an agent could have made. The walk is git's (setup_git_directory_gently): at
 * each folder up, a `.git` that is a folder git accepts (isGitDirectory) ends it, and one git does
 * not accept (an empty `mkdir .git`) is passed by, as git passes it (PR #283 review); a `.git` file,
 * or a link, is followed and judged; anything else there is refused.
 */
export function discoveredRepoProblem(dir, shown = dir, own) {
    try {
        const start = tryReal(dir);
        if (start === undefined)
            return `Orchid cannot resolve ${shown}, so it cannot tell which repository git would open there. ${PLANTED_ADVICE}`;
        for (let d = start;; d = path.dirname(d)) {
            const dot = path.join(d, ".git");
            let l;
            try {
                l = lstatSync(dot);
            }
            catch {
                l = undefined;
            }
            if (l) {
                const name = path.relative(start, dot) || ".git";
                let s;
                try {
                    s = statSync(dot);
                }
                catch {
                    s = undefined;
                }
                if (s?.isDirectory()) {
                    if (isGitDirectory(dot))
                        return gitFolderProblem(dot, l.isSymbolicLink() ? undefined : dot, name, own, l.isSymbolicLink());
                }
                else if (s?.isFile() && !l.isSymbolicLink()) {
                    return gitFolderProblem(gitfileTarget(dot) ?? dot, dot, name, own, true);
                }
                else {
                    // A link to a file (read as a .git file), a dangling link, or something else: judged as named.
                    return gitFolderProblem(dot, undefined, name, own, true);
                }
            }
            if (path.dirname(d) === d)
                return undefined;
        }
    }
    catch (err) {
        return `Orchid cannot tell which repository git would open in ${shown} (${err.message}). ${PLANTED_ADVICE}`;
    }
}
/** Why git may not open the git folder `named` (`--git-dir`), followed as git does; `shown` is the word as written. */
export function namedRepoProblem(named, shown, own) {
    try {
        let link = false;
        try {
            link = lstatSync(named).isSymbolicLink();
        }
        catch {
            link = false;
        }
        return gitFolderProblem(named, undefined, shown, own, link);
    }
    catch (err) {
        return `Orchid cannot tell which repository \`${shown}\` is (${err.message}). ${PLANTED_ADVICE}`;
    }
}
