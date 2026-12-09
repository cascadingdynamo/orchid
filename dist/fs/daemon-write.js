import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
const defaultRefusal = (folder, found) => (found === "link" ? `${folder} is a link; remove it.` : `${folder} is a file where a folder belongs; remove it.`);
/** For tests only: runs right before the rename, to swap a folder in between (the race above). */
export const raceHook = {};
/** `dir` relative to `root`, or a refusal when it is not inside it. */
function inside(dir, root) {
    const rel = path.relative(path.resolve(root), path.resolve(dir));
    if (rel.startsWith("..") || path.isAbsolute(rel))
        throw new Error(`${dir} is not inside ${root}, so Orchid did not touch it`);
    return rel;
}
/**
 * Make sure every folder from `root` down to `dir` is a real folder, never a link: a missing one
 * is made (one level at a time, never recursively through what is there) unless `make` is false,
 * and a link or a file on the way is refused with `refusal`'s words.
 */
export function safeFolder(dir, root, o = {}) {
    const refusal = o.refusal ?? defaultRefusal;
    let at = path.resolve(root);
    for (const part of inside(dir, root).split(path.sep).filter(Boolean)) {
        at = path.join(at, part);
        const st = lstatSync(at, { throwIfNoEntry: false });
        if (!st) {
            if (o.make === false)
                throw Object.assign(new Error(`${at} is not there`), { code: "ENOENT", path: at });
            // Not recursive: one level, which fails if anything (a link included) appeared there meanwhile.
            mkdirSync(at);
            continue;
        }
        if (st.isSymbolicLink())
            throw new Error(refusal(at, "link"));
        if (!st.isDirectory())
            throw new Error(refusal(at, "file"));
    }
}
/** What `file` is as a link: its text (not resolved), or null when it is not a symlink or not there. */
export function linkAt(file) {
    try {
        return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null;
    }
    catch {
        return null;
    }
}
/** The folders from `root` to `dir` again, right before the rename: no link on the way, and the real path still inside `root`. */
function checkAgain(dir, root, refusal) {
    safeFolder(dir, root, { make: false, refusal });
    const realRoot = realpathSync.native(root);
    const realDir = realpathSync.native(dir);
    const rel = path.relative(realRoot, realDir);
    if (rel.startsWith("..") || path.isAbsolute(rel))
        throw new Error(refusal(dir, "link"));
}
/**
 * Put `content` at `file`, under `root`, as a new file (see above): never written through a link at
 * the name or in a folder on the way. The new file keeps the old one's permissions when the old one
 * was a plain file, else 0644. A folder at the name is refused (a rename cannot replace
 * one). `mode`, when given, is the new file's whatever was there. Returns the link it replaced, when the name was one.
 */
export function replaceFile(file, content, root, o = {}) {
    const refusal = o.refusal ?? defaultRefusal;
    const dir = path.dirname(path.resolve(file));
    safeFolder(dir, root, { refusal });
    const there = lstatSync(file, { throwIfNoEntry: false });
    if (there?.isDirectory())
        throw new Error(`${file} is a folder; remove it.`);
    const mode = o.mode ?? (there?.isFile() ? there.mode & 0o777 : 0o644);
    const link = linkAt(file);
    const tmp = path.join(dir, `.${path.basename(file)}.orchid-${process.pid}-${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
    try {
        try {
            // The mode given to open is cut by the umask: set it as it was.
            fchmodSync(fd, mode);
            const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
            for (let off = 0; off < bytes.length;)
                off += writeSync(fd, bytes, off, bytes.length - off);
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        raceHook.beforeRename?.(file);
        checkAgain(dir, root, refusal);
        renameSync(tmp, file);
    }
    catch (err) {
        rmSync(tmp, { force: true });
        throw err;
    }
    return link === null ? undefined : { link };
}
/** Remove the name `file` under `root` (a link itself, never what it points at), with the same folder check as replaceFile. */
export function removeName(file, root, o = {}) {
    safeFolder(path.dirname(path.resolve(file)), root, { make: false, refusal: o.refusal });
    rmSync(file, { force: true });
}
