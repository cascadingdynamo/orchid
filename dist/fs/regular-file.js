import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
/**
 * Read a small file an agent could have written (a place's `.git` file or HEAD) without ever
 * waiting on it (#375): it is opened with O_NONBLOCK, so a named pipe (FIFO) put where git keeps a
 * file opens at once instead of blocking Orchid's process forever, and only a regular file of at
 * most `max` bytes is read (fstat on the descriptor read, so nothing swapped in after a check is
 * trusted). Anything else throws, as a missing file does. `noFollow` also refuses a symbolic link at
 * the name (O_NOFOLLOW, where the OS has it), so nothing is read from where an agent's link points.
 */
export function readRegularFile(file, max = 1 << 20, o = {}) {
    return readRegularBytes(file, max, o).toString("utf8");
}
/**
 * The most a project or owner file may hold for Orchid to read it (#514): far above any roadmap,
 * plan, config or notes file, and a bound on what a file an agent swapped in makes Orchid hold.
 */
export const PROJECT_FILE_MAX = 64 << 20;
/** readRegularFile's bytes, for a file read as it is (a hash, a copy, git's own file formats). */
export function readRegularBytes(file, max = 1 << 20, o = {}) {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (o.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0));
    try {
        const st = fstatSync(fd);
        if (!st.isFile())
            throw new Error(`${file} is not a regular file (it is ${kindOf(st)})`);
        if (st.size > max)
            throw new Error(`${file} is larger than Orchid reads here (${max} bytes)`);
        const buf = Buffer.alloc(st.size);
        let got = 0;
        while (got < buf.length) {
            const n = readSync(fd, buf, got, buf.length - got, got);
            if (n === 0)
                break;
            got += n;
        }
        return buf.subarray(0, got);
    }
    finally {
        closeSync(fd);
    }
}
/** Read the regular file `file` as readRegularBytes does (O_NONBLOCK, O_NOFOLLOW, fstat on the descriptor, at most `max` bytes), in pieces, so a large one is never held whole. Each piece is only good inside `take`. */
export function eachPiece(file, max, take) {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
        const st = fstatSync(fd);
        if (!st.isFile())
            throw new Error(`${file} is not a regular file (it is ${kindOf(st)})`);
        if (st.size > max)
            throw new Error(`${file} is larger than Orchid copies here (${max} bytes)`);
        const buf = Buffer.alloc(1 << 20);
        for (let at = 0;;) {
            const n = readSync(fd, buf, 0, buf.length, at);
            if (n === 0)
                break;
            take(buf.subarray(0, n));
            at += n;
            if (at > max)
                throw new Error(`${file} grew past what Orchid copies here (${max} bytes)`);
        }
    }
    finally {
        closeSync(fd);
    }
}
/** Copy the regular file `file` to `to` as eachPiece reads it. Written beside `to` and renamed over it. Anything but a regular file throws. */
export function copyRegularFile(file, to, max) {
    const part = `${to}.orchid-part`;
    try {
        const out = openSync(part, "w");
        try {
            eachPiece(file, max, (piece) => void writeSync(out, piece));
        }
        finally {
            closeSync(out);
        }
        renameSync(part, to);
    }
    catch (err) {
        rmSync(part, { force: true });
        throw err;
    }
}
/** What a path that is not a regular file is, in words: "a folder", "a named pipe" or "not a regular file". */
function kindOf(st) {
    return st.isDirectory() ? "a folder" : st.isFIFO() ? "a named pipe" : st.isSocket() ? "a socket" : st.isCharacterDevice() || st.isBlockDevice() ? "a device" : "not a regular file";
}
/**
 * Why `file` cannot be read as a project file (#514): "a folder", "a named pipe" and so on, or
 * undefined when it is a regular file or does not exist. stat never opens it, so a FIFO does not
 * block here. For a check at start that gives the owner a clear problem; readRegularFile is still
 * the read, since the path can change after this.
 */
export function notRegularFile(file) {
    let st;
    try {
        st = statSync(file);
    }
    catch {
        return undefined;
    }
    return st.isFile() ? undefined : kindOf(st);
}
