import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { windowsProgram } from "../shell/system-program.js";
function runFile(cmd, args) {
    try {
        const stdout = execFileSync(cmd, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        return { status: 0, stdout, stderr: "" };
    }
    catch (e) {
        const err = e;
        return { status: err.status ?? null, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? err.message ?? "") };
    }
}
/**
 * Who you are to Windows' ACLs: your SID from `whoami /user`. Never %USERNAME%: a bare name without
 * its domain can name another account, so without the SID the write fails (#188).
 */
function windowsUser(o) {
    const r = (o.run ?? runFile)(windowsProgram("System32\\whoami.exe", "win32"), ["/user", "/fo", "csv", "/nh"]);
    const sid = r.status === 0 ? /S-1-[0-9-]+/.exec(r.stdout)?.[0] : undefined;
    if (sid)
        return `*${sid}`;
    throw new Error(`Orchid could not tell who you are to make a file private (whoami /user: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}).`);
}
/**
 * Windows: make a file, or a folder and what it will hold, readable only by you. icacls grants you
 * alone full control first, then removes the inherited entries: done the other way, a failed grant
 * would leave a folder no one can open (#188). It stops other accounts, not programs running as
 * you, agents included (docs/guide/authority.md#on-native-windows).
 */
function restrictToYou(target, folder, user, o) {
    for (const args of [["/grant:r", `${user}:${folder ? "(OI)(CI)F" : "F"}`], ["/inheritance:r"]]) {
        const r = (o.run ?? runFile)(windowsProgram("System32\\icacls.exe", "win32"), [target, ...args]);
        if (r.status !== 0)
            throw new Error(`icacls could not make ${target} private to you (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
    }
}
/** The folder must be a real folder, not a link to somewhere else. */
function checkRealFolder(dir) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink())
        throw new Error(`${dir} is a symlink; Orchid writes private files only into a real folder. Replace it with a folder.`);
    if (!st.isDirectory())
        throw new Error(`${dir} is not a folder.`);
}
/** The folder must be a real folder of yours, not a link to somewhere else; on Linux and macOS it is made 0700. */
function checkPrivateFolder(dir, platform) {
    checkRealFolder(dir);
    if (platform === "win32")
        return;
    if (process.getuid && lstatSync(dir).uid !== process.getuid())
        throw new Error(`${dir} belongs to another user; Orchid writes private files only into a folder of yours.`);
    chmodSync(dir, 0o700);
}
/**
 * Make `dir` (and the folders above it it needs) a real folder of yours that only you open: 0700 on
 * Linux and macOS, even a folder that was there; on Windows the folders this makes are restricted
 * to you, and removed again on any failure so the next call restricts them afresh (#188).
 */
export function makePrivateFolder(dir, platform = process.platform, o = {}, user = platform === "win32" ? windowsUser(o) : "") {
    // The first folder made, when this made any: everything under it is this call's.
    const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        checkPrivateFolder(dir, platform);
        if (made !== undefined && platform === "win32")
            restrictToYou(dir, true, user, o);
    }
    catch (e) {
        if (made !== undefined)
            rmSync(made, { recursive: true, force: true });
        throw e;
    }
}
/** O_NOFOLLOW where the OS has it (not Windows, where the file is checked with lstat first). */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/**
 * Open `file` to rewrite it: the file that is there, never through a link, else a new one made
 * exclusively (so nothing planted meanwhile is written through). `made` says which.
 */
function openForRewrite(file, platform) {
    if (platform === "win32" || !NOFOLLOW) {
        // No O_NOFOLLOW here: a link at the file is refused by name first.
        try {
            if (lstatSync(file).isSymbolicLink())
                throw new Error(`${file} is a symlink; Orchid writes its private files only as real files. Delete the link and save again.`);
        }
        catch (e) {
            if (e.code !== "ENOENT")
                throw e;
        }
    }
    try {
        return { fd: openSync(file, constants.O_WRONLY | NOFOLLOW), made: false };
    }
    catch (e) {
        const code = e.code;
        if (code === "ELOOP" || code === "EMLINK")
            throw new Error(`${file} is a symlink; Orchid writes its private files only as real files. Delete the link and save again.`);
        if (code !== "ENOENT")
            throw e;
    }
    return { fd: openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600), made: true };
}
/**
 * Why the open file is not one Orchid may rewrite, or undefined: a regular file, with one name
 * (a hard link would carry the secret to another name), and on Linux and macOS owned by you.
 */
function notRewritable(file, fd, platform) {
    const st = fstatSync(fd);
    if (!st.isFile())
        return `${file} is not a regular file`;
    if (st.nlink !== 1)
        return `${file} has ${st.nlink} names (hard links); Orchid writes its private files only to a file with one name`;
    if (platform !== "win32" && process.getuid && st.uid !== process.getuid())
        return `${file} belongs to another user`;
    return undefined;
}
/**
 * Write a file only you can read, in place. The folder must be a real folder; it is made yours
 * alone ("private", the default: 0700 on Linux and macOS, even a folder that was there; on Windows
 * the folders this makes are restricted to you and removed again on any failure) or left as it is
 * ("as-is", for a folder the secrets file shares with the owner's own files, #303).
 *
 * The file that is there is opened without following a link (O_NOFOLLOW) and must be a regular
 * file of yours with one name; one that is not there is made exclusively. It is made private
 * (0600, or icacls on Windows) before anything is written, so the body is never readable by others.
 *
 * Crash safety: the new body is written over the old one, padded with newlines to the old length,
 * and only then cut to its own length. A reader, or a crash, between the two sees the new body and
 * blank lines, which every reader of these files ignores (env lines, JSON, a trimmed link). A crash
 * inside the one write can leave part of the new body over the old: the price of not renaming, which
 * would unhide the file from running sandboxes (docs/decisions/2026-12-08-private-files-one-folder-for-both-sides.md).
 */
export function writePrivateFile(file, body, o = {}) {
    const platform = o.platform ?? process.platform;
    const dir = path.dirname(file);
    const user = platform === "win32" ? windowsUser(o) : "";
    if (o.folder === "as-is")
        checkRealFolder(dir);
    else
        makePrivateFolder(dir, platform, o, user);
    const { fd, made } = openForRewrite(file, platform);
    let closed = false;
    try {
        const bad = notRewritable(file, fd, platform);
        if (bad)
            throw new Error(`${bad}. Orchid did not write it.`);
        if (platform === "win32")
            restrictToYou(file, false, user, o);
        else
            fchmodSync(fd, 0o600);
        const bytes = Buffer.from(body, "utf8");
        const old = fstatSync(fd).size;
        const padded = old > bytes.length ? Buffer.concat([bytes, Buffer.alloc(old - bytes.length, "\n")]) : bytes;
        let at = 0;
        while (at < padded.length)
            at += writeSync(fd, padded, at, padded.length - at, at);
        fsyncSync(fd);
        if (padded.length !== bytes.length) {
            ftruncateSync(fd, bytes.length);
            fsyncSync(fd);
        }
        closeSync(fd);
        closed = true;
    }
    catch (e) {
        if (!closed)
            closeSync(fd);
        // A file this call made and could not finish is removed; one that was there is left as it was.
        if (made)
            rmSync(file, { force: true });
        throw e;
    }
}
