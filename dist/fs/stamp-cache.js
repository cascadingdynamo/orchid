import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { inodeText } from "./identity.js";
/** How recent a stamp's newest time may be and still be trusted: the coarsest common tick. */
export const COARSE_MTIME_MS = 2000;
const caches = new Set();
/** Answers kept against a stamp of the inputs they were computed from (see the module comment). */
export class StampCache {
    name;
    entries = new Map();
    constructor(name) {
        this.name = name;
        caches.add(this);
    }
    /**
     * `compute()`, or its last answer for `key` while `stampOf()` is unchanged. `stampOf` returns
     * undefined when there is nothing to trust (the answer is then computed and not kept). An answer
     * `compute` throws is never kept.
     */
    get(key, stampOf, compute) {
        const before = stampOf();
        const hit = this.entries.get(key);
        if (before && hit && hit.stamp === before.text)
            return hit.value;
        this.entries.delete(key);
        const value = compute();
        const after = stampOf();
        if (before && after && after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS)
            this.entries.set(key, { stamp: before.text, value });
        return value;
    }
    /**
     * As `get`, for an answer whose inputs are found as it is made (a config file and the files it
     * includes): `find()` names the input files (undefined: they cannot be told, nothing is kept),
     * and the answer is kept against a stamp of those files (stampEntries) before and after
     * `compute()`. Kept answers are checked against the files found when they were made: while those
     * are unchanged, what `find()` would name is too, since it reads only them.
     */
    getFound(key, find, compute) {
        const hit = this.entries.get(key);
        if (hit?.inputs && stampEntries(hit.inputs).text === hit.stamp)
            return hit.value;
        this.entries.delete(key);
        const inputs = find();
        const before = inputs && stampEntries(inputs);
        const value = compute();
        const after = inputs && stampEntries(inputs);
        if (inputs && before && after && after.text === before.text && Date.now() - before.newest >= COARSE_MTIME_MS)
            this.entries.set(key, { stamp: before.text, value, inputs: [...inputs] });
        return value;
    }
    /** Drop the answers whose key `match` names (what an operation removed), or all of them. */
    forget(match = () => true) {
        for (const key of [...this.entries.keys()])
            if (match(key))
                this.entries.delete(key);
    }
    /** How many answers are kept (tests). */
    get size() {
        return this.entries.size;
    }
}
/** Forget every cached answer of every cache. */
export function forgetStampCaches() {
    for (const c of caches)
        c.forget();
}
/** One file's identity: times in nanoseconds, size and exact inode. */
function statText(p, s) {
    return `${p}:${s.mtimeNs}:${s.ctimeNs}:${s.size}:${inodeText(s)}`;
}
const newestOf = (s) => Math.max(Number(s.mtimeMs), Number(s.ctimeMs));
/**
 * One stamp of several, or undefined when any of them is (one input that cannot be stamped means
 * no caching). For an answer that depends on more than one kind of input: config files and refs.
 */
export function joinStamps(...stamps) {
    if (stamps.some((s) => !s))
        return undefined;
    const all = stamps;
    return { text: all.map((s) => s.text).join("\n"), newest: Math.max(-Infinity, ...all.map((s) => s.newest)) };
}
/**
 * A stamp of each of `paths` itself, links followed, folders not walked: a folder's stamp changes
 * when an entry is added, removed or renamed in it, not when a file in it is written. A missing
 * path stamps as missing, so one that appears later changes the stamp. For answers that depend on
 * which names exist (programs on PATH, the places in a folder) or on a few named files (config).
 */
export function stampEntries(paths) {
    const parts = [];
    let newest = -Infinity;
    for (const p of paths) {
        try {
            const s = statSync(p, { bigint: true });
            parts.push(statText(p, s));
            newest = Math.max(newest, newestOf(s));
        }
        catch {
            parts.push(`${p}:-`);
        }
    }
    return { text: parts.join("|"), newest };
}
/** A stamp of `paths`: size, mtime, ctime and inode of each, folders walked, links not followed; a missing path stamps as missing. */
export function stampPaths(paths) {
    const parts = [];
    let newest = -Infinity;
    const walk = (p) => {
        try {
            const s = lstatSync(p, { bigint: true });
            parts.push(statText(p, s));
            newest = Math.max(newest, newestOf(s));
            if (s.isDirectory())
                for (const n of readdirSync(p).sort())
                    walk(path.join(p, n));
        }
        catch {
            parts.push(`${p}:-`);
        }
    };
    for (const p of paths)
        walk(p);
    return { text: parts.join("|"), newest };
}
/**
 * A stamp of a git index file: its size, mtime, ctime, inode and the checksum git writes at its end.
 * Undefined when there is none to trust (missing, or written with index.skipHash, so no checksum).
 */
export function stampIndexFile(file) {
    let fd;
    try {
        fd = openSync(file, "r");
        const s = fstatSync(fd, { bigint: true });
        if (s.size < 64n)
            return undefined;
        const tail = Buffer.alloc(32);
        readSync(fd, tail, 0, 32, Number(s.size) - 32);
        if (tail.subarray(12).every((b) => b === 0))
            return undefined;
        return { text: `${statText(file, s)}:${tail.toString("hex")}`, newest: newestOf(s) };
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/**
 * The real git folders of a repository given its worktree root (a `.git` folder, or a `.git`
 * file naming one) or, with `bare`, its git folder itself. Read from files, never by running git.
 * Undefined when they cannot be told.
 */
export function resolveGitDirs(dir, bare = false) {
    try {
        let gitdir;
        if (bare)
            gitdir = dir;
        else {
            const dot = path.join(dir, ".git");
            if (lstatSync(dot).isDirectory())
                gitdir = dot;
            else {
                const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
                if (!m)
                    return undefined;
                gitdir = path.resolve(dir, m[1]);
            }
        }
        gitdir = realpathSync(gitdir);
        if (!statSync(path.join(gitdir, "HEAD")).isFile())
            return undefined;
        let common = gitdir;
        let named;
        try {
            named = readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
        }
        catch (err) {
            if (err.code !== "ENOENT")
                return undefined;
        }
        if (named !== undefined) {
            if (!named)
                return undefined;
            common = realpathSync(path.resolve(gitdir, named));
        }
        return { gitdir, common };
    }
    catch {
        return undefined;
    }
}
/** A stamp of the ref files a `for-each-ref` of `prefixes` (refs/heads, refs/tags) reads, or undefined when the folders cannot be told. */
export function stampRefs(dirs, prefixes) {
    if (!dirs)
        return undefined;
    return stampPaths([path.join(dirs.gitdir, "HEAD"), ...["packed-refs", "reftable", ...prefixes].map((f) => path.join(dirs.common, f))]);
}
