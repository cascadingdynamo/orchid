import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
/**
 * Read a small file an agent could have written (a place's `.git` file or HEAD) without ever
 * waiting on it (#375): it is opened with O_NONBLOCK, so a named pipe (FIFO) put where git keeps a
 * file opens at once instead of blocking Orchid's process forever, and only a regular file of at
 * most `max` bytes is read (fstat on the descriptor read, so nothing swapped in after a check is
 * trusted). Anything else throws, as a missing file does. `noFollow` also refuses a symbolic link at
 * the name (O_NOFOLLOW, where the OS has it), so nothing is read from where an agent's link points.
 */
export function readRegularFile(file, max = 1 << 20, o = {}) {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (o.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0));
    try {
        const st = fstatSync(fd);
        if (!st.isFile())
            throw new Error(`${file} is not a regular file`);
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
        return buf.subarray(0, got).toString("utf8");
    }
    finally {
        closeSync(fd);
    }
}
