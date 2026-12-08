import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
/** A path Orchid cannot resolve (a symlink loop, or too many links): every caller refuses it. */
export class UnresolvablePath extends Error {
    file;
    name = "UnresolvablePath";
    constructor(file, why = `goes through more than ${MAX_LINKS} symlinks (a loop?)`) {
        super(`${file} ${why}; Orchid cannot tell where it leads.`);
        this.file = file;
    }
}
const MAX_LINKS = 40;
const SEP = process.platform === "win32" ? /[\\/]/ : /\//;
const parts = (p) => p.split(SEP).filter((s) => s !== "" && s !== ".");
/**
 * The one resolver for "where does this path really lead", as the OS would walk it: component by
 * component from the left, following every symlink (a dangling one too, to where it points) before
 * the components after it are read, so `link/..` is the link target's parent, not the link's
 * folder. Nothing is normalised as text first. Components past the last existing one are kept as
 * written. Throws UnresolvablePath past 40 links, so a loop is refused, never judged as written.
 *
 * Each existing component takes its on-disk letter case (#131): on a case-insensitive file system
 * (macOS, Windows) `.ORCHID/backup.git` is `.orchid/backup.git`, and every protected-path rule
 * compares names exactly, so the case is settled here, once, never per rule. On Windows the result
 * is also the one spelling the OS reports for the folder (see longForm), whatever form it was given.
 */
export function real(p) {
    return longForm(walk(plainForm(p)));
}
/** `\\?\`, `\\.\` (either slash) and `\??\`: Windows' prefixes that pass a path to the OS as it is. */
const DEVICE = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]/;
/** A UNC path's server and share: `\\server\share`. */
const UNC = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/;
/**
 * On Windows, the path in its plain drive or UNC form (#180). The long-path and device prefixes
 * (`\\?\C:\x`, `\\.\C:\x`, `\??\C:\x`, `\\?\UNC\server\share`) name the same file as `C:\x` or
 * `\\server\share`, and this machine's admin share (`\\localhost\C$\x`) is the drive itself; the
 * protected-path rules compare the plain form, so every spelling is brought to it here, once.
 * A device path that names no drive (`\\?\Volume{...}`, `\\.\PhysicalDrive0`, GLOBALROOT) and
 * another share of this machine could be anything, so they are refused as unresolvable, never
 * judged as written. Elsewhere a path is returned as it is.
 */
function plainForm(p, depth = 0) {
    if (process.platform !== "win32")
        return p;
    const device = DEVICE.exec(p);
    if (device) {
        const rest = p.slice(device[0].length);
        if (depth < 4 && /^UNC[\\/]/i.test(rest))
            return plainForm("\\\\" + rest.slice(4), depth + 1);
        if (/^[A-Za-z]:([\\/]|$)/.test(rest))
            return rest.length === 2 ? rest + "\\" : rest;
        throw new UnresolvablePath(p, "is a Windows device path that names no drive");
    }
    const unc = UNC.exec(p);
    if (unc && thisMachine(unc[1])) {
        const drive = /^([A-Za-z])\$$/.exec(unc[2]);
        if (!drive)
            throw new UnresolvablePath(p, "is a share of this machine, which can be any folder");
        return drive[1].toUpperCase() + ":" + (p.slice(unc[0].length) || "\\");
    }
    return p;
}
/** A UNC server name that is this machine. */
function thisMachine(server) {
    const s = server.toLowerCase();
    return s === "localhost" || s === "." || /^127\.\d+\.\d+\.\d+$/.test(s) || s === "0--1.ipv6-literal.net" || s === hostname().toLowerCase();
}
/**
 * The rest of Windows' spellings (#16), past what onDiskCase settles. walk() gives each existing
 * component its on-disk name, which is also the long form of an 8.3 short name (`RUNNER~1` is
 * `runneradmin`), so two things are left here: the drive root, which walk() starts from as given
 * (`c:\` and `C:\`), and a short name onDiskCase could not read (it keeps the name as written
 * when the OS refuses, so a `~` is left): then the existing part is spelled by the OS as a whole.
 * Elsewhere a path has one spelling.
 */
function longForm(p) {
    if (process.platform !== "win32")
        return p;
    const root = path.parse(p).root;
    // A drive letter, and a UNC path's server and share, are case-insensitive: one case for each.
    const q = /^[a-z]:/.test(root) ? root[0].toUpperCase() + p.slice(1) : UNC.test(root) ? root.toLowerCase() + p.slice(root.length) : p;
    if (!q.includes("~"))
        return q;
    let head = q;
    const rest = [];
    for (;;) {
        try {
            head = realpathSync.native(head);
            break;
        }
        catch {
            const up = path.dirname(head);
            if (up === head)
                return q;
            rest.unshift(path.basename(head));
            head = up;
        }
    }
    return rest.length ? path.join(head, ...rest) : head;
}
function walk(p) {
    const abs = path.isAbsolute(p) ? p : process.cwd() + path.sep + p;
    let done = path.parse(abs).root;
    const todo = parts(abs.slice(done.length));
    let links = 0;
    while (todo.length) {
        const part = todo.shift();
        if (part === "..") {
            done = path.dirname(done);
            continue;
        }
        const next = path.join(done, part);
        let target;
        let exists = false;
        try {
            const st = lstatSync(next);
            exists = true;
            if (st.isSymbolicLink())
                target = readlinkSync(next);
        }
        catch {
            target = undefined;
        }
        if (target === undefined) {
            done = exists ? onDiskCase(done, next) : next;
            continue;
        }
        if (++links > MAX_LINKS)
            throw new UnresolvablePath(p);
        // A relative target is read from the link's own folder (`done`); an absolute one from its root.
        if (path.isAbsolute(target)) {
            done = path.parse(target).root;
            todo.unshift(...parts(target.slice(done.length)));
        }
        else {
            todo.unshift(...parts(target));
        }
    }
    return done;
}
/**
 * `next` (an existing entry of the resolved folder `done`, not a link) with its name as the file
 * system stores it. realpathSync.native returns the on-disk case on macOS and Windows (and the
 * long form of a Windows 8.3 name); only its last component is taken, since `done` is settled.
 */
function onDiskCase(done, next) {
    try {
        return path.join(done, path.basename(realpathSync.native(next)));
    }
    catch {
        return next;
    }
}
/** real(), or undefined when the path cannot be resolved; the caller must treat that as a refusal. */
export function tryReal(p) {
    try {
        return real(p);
    }
    catch (e) {
        if (e instanceof UnresolvablePath)
            return undefined;
        throw e;
    }
}
/**
 * Two paths that lead to the same place, links followed and, on Windows, whatever their spelling
 * (short or long names, case, `/` or `\`). One that cannot be resolved matches nothing.
 */
export function samePlace(a, b) {
    const x = tryReal(a);
    return x !== undefined && x === tryReal(b);
}
