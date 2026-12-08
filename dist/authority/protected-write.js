import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
export function replaceFile(file, text) {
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
        renameSync(tmp, file);
    }
    catch (err) {
        rmSync(tmp, { force: true });
        throw err;
    }
}
