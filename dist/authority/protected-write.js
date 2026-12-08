import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
/**
 * The one writer for the files the daemon's watch guards whole or in part: Claude Code's
 * `.claude/settings*.json` and orchid.config.json. Orchid itself writes them (a skill turned off
 * from Discord, a plugin disabled after an approved retire, attribution, init, adopt); the watch
 * must not take those for forged. Each write is noted in this process's memory with the exact text
 * written, and the watch, running in the same process (the daemon), accepts a change whose text
 * it finds noted (and records it in the ledger as `authority.protected_written`). A write from any
 * other process (an agent's) leaves no note and is put back.
 */
/** Per file, the texts this process wrote and the watch has not yet seen. */
const notes = new Map();
const key = (file) => path.resolve(file);
/** Write a guarded file, noting the write for the watch. */
export function writeProtected(file, text) {
    mkdirSync(path.dirname(file), { recursive: true });
    const k = key(file);
    const mine = notes.get(k) ?? new Set();
    mine.add(text);
    notes.set(k, mine);
    writeFileSync(file, text);
}
/** Whether this process wrote `text` to `file`; the file's notes are consumed when it did. */
export function takeProtectedWrite(file, text) {
    const k = key(file);
    if (!notes.get(k)?.has(text))
        return false;
    notes.delete(k);
    return true;
}
/**
 * Put `text` at `file` as a new file: written to a temporary file in the same folder (O_EXCL, never
 * through a link), flushed to disk, then renamed over the name. Nothing is ever written into the
 * file that was there, so a symlink or a hard link put in its place (sharing its inode with a file
 * outside the project) only loses its name; what it pointed at is untouched. The new file keeps the
 * old one's permissions when the old one was a plain file, and is 0644 otherwise.
 */
export function replaceFile(file, text, beforeRename) {
    const dir = path.dirname(file);
    let mode = 0o644;
    try {
        const st = lstatSync(file);
        if (st.isFile())
            mode = st.mode & 0o777;
    }
    catch {
        // No file there yet: a new one.
    }
    const tmp = path.join(dir, `.${path.basename(file)}.orchid-${process.pid}-${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
    try {
        try {
            // The mode given to open is cut by the umask: set it as it was.
            fchmodSync(fd, mode);
            writeFileSync(fd, text);
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        // The last look before the swap, for a caller that must be sure of what it replaces.
        beforeRename?.();
        renameSync(tmp, file);
    }
    catch (err) {
        rmSync(tmp, { force: true });
        throw err;
    }
}
/** What a name is as a link: the text of its link (not resolved), or null when it is not a symlink or is not there. */
export function linkTarget(file) {
    try {
        return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null;
    }
    catch {
        return null;
    }
}
/**
 * Put the kept text back at a protected name. A link is followed only if the OWNER made it: the
 * baseline (taken when the file was last known to be the owner's) recorded the name as a link with
 * the target `ownerLink` (its readlink text), and the name is still a link with that same text. In
 * every other case (a plain file, a hard link, a link the baseline did not have, a link retargeted
 * since, or no baseline given) the name itself is replaced as `replaceFile` does, which removes an
 * agent's link and never writes through it.
 *
 * An owner's link is resolved one level, from the recorded text, not by realpath through a chain.
 * If that target is itself a link, or is not there, or its folder is a link, this throws a message
 * naming the link and its target and changes nothing; the link is never silently replaced. The
 * target is replaced in its own folder, which is opened with O_DIRECTORY|O_NOFOLLOW (where the
 * platform has them) and the link and target are looked at again right before the rename.
 * What remains: Node has no openat, so the folders above the target's are still resolved by the
 * system at rename, and a swap between the last look and the rename is not excluded. The owner's
 * own link is the only way in, and an agent that can rewrite folders above it is outside this check.
 */
export function restoreFile(file, text, ownerLink) {
    const now = linkTarget(file);
    if (now === null)
        return replaceFile(file, text);
    if (typeof ownerLink !== "string" || now !== ownerLink)
        return replaceFile(file, text);
    const target = path.resolve(path.dirname(file), ownerLink);
    const refuse = (why) => {
        throw new Error(`${file} is a link to ${target}, and ${why}; Orchid left the link alone`);
    };
    const check = () => {
        if (linkTarget(file) !== ownerLink)
            refuse("the link changed while Orchid was putting the file back");
        let st;
        try {
            st = lstatSync(target);
        }
        catch (err) {
            return refuse(`its target cannot be found (${err.message})`);
        }
        if (st.isSymbolicLink())
            refuse("its target is itself a link, which Orchid does not follow");
    };
    check();
    try {
        // Fails when the target's own folder is a link.
        closeSync(openSync(path.dirname(target), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)));
    }
    catch (err) {
        if (err.code === "ELOOP" || err.code === "ENOTDIR")
            refuse(`its folder is a link (${err.message})`);
    }
    try {
        replaceFile(target, text, check);
    }
    catch (err) {
        if (err.message.includes("Orchid left the link alone"))
            throw err;
        return refuse(`Orchid could not write the target (${err.message})`);
    }
}
