import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { unmarked } from "../shell/glob.js";
/** A path Orchid cannot resolve (a symlink loop, too many links, or on Windows a UNC path or data stream): every caller refuses it. */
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
 * (macOS, Windows) `.ORCHID/backup.git` is `.orchid/backup.git`. The components not made yet keep
 * the case they were given; pathKey() folds that for every rule, in one place (#180). On Windows
 * a drive root is the folder it maps to (driveRoot), and the result is also the one spelling the
 * OS reports for the folder (see longForm), whatever form it was given.
 */
export function real(p) {
    // The standard streams are the command's own: a write there is no path through the checker's.
    if (STREAMS.test(p))
        return p;
    const out = longForm(walk(plainForm(p)));
    if (process.platform === "win32") {
        // A symlink can lead to a UNC path (or the OS can spell a mapped drive as one): refused as one given.
        if (UNC_START.test(out))
            throw new UnresolvablePath(p, UNC_WHY);
        // Every component that exists now has its stored name; one that ends in a dot or space is a
        // name not made yet. Win32 drops those (`a.json.` writes `a.json`), but Git Bash keeps them
        // under another name and `\\?\` paths keep them as written, so which file it becomes depends
        // on who writes it: refused, rather than judged as one of them (#180).
        if (out.split(/[\\/]/).some((c) => /[. ]$/.test(c)))
            throw new UnresolvablePath(p, TRAILING_WHY);
    }
    return out;
}
const TRAILING_WHY = "has a name ending in a dot or space, which Windows may drop or keep depending on the program writing it";
/**
 * A path as the rules that judge it by name compare it (#180, #164): the protected-path rules
 * (paths.ts foldName), the credential paths, the `.orchid/` check of the shell. On Windows and macOS a file
 * system ignores case, so `.CLAUDE\Settings.json` is `.claude/settings.json`, and on Windows a
 * name's trailing dots and spaces are dropped. real() settles both for the components that exist;
 * this settles them for the rest and for a path judged as written. A rule compares the key of the
 * path with the key of its own names, never the raw text.
 */
export function pathKey(p) {
    if (process.platform === "darwin")
        return p.toLowerCase();
    if (process.platform !== "win32")
        return p;
    // Per component: `.` and `..` and a drive (`C:`) as they are; a stream (`.git::$INDEX_ALLOCATION`)
    // is its file; trailing dots and spaces dropped; case folded.
    return p
        .split(/([\\/])/)
        .map((c) => (c === "." || c === ".." || c === "/" || c === "\\" || /^[A-Za-z]:$/.test(c) ? c : c.replace(/:.*$/, "").replace(/[. ]+$/, "")))
        .join("")
        .toLowerCase();
}
/**
 * On Windows, `p` with a stream suffix dropped from its last part (`id_rsa::$DATA` is id_rsa): the
 * file a stream belongs to, for a check that reads (#180). real() refuses a stream as a write
 * target; a read of one reads its file. A `:` in any other part (past the drive, `\\?\C:` too)
 * names no file, and a stream of `.` or `..` none Orchid reads: `p` is returned as it is, which
 * real() refuses. Elsewhere `p` as it is.
 */
export function streamless(p) {
    if (process.platform !== "win32")
        return p;
    const head = /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)?[A-Za-z]:(?=[\\/]|$)/.exec(p)?.[0] ?? "";
    const parts = p.slice(head.length).split(/([\\/])/);
    const last = parts.length - 1;
    if (parts.some((c, i) => i < last && c.includes(":")))
        return p;
    const file = parts[last].replace(/:.*$/, "");
    if (file === parts[last] || file === "" || file === "." || file === "..")
        return p;
    parts[last] = file;
    return head + parts.join("");
}
/**
 * Where a path stops being literal (#226): the index of its first glob character (`*`, `?`, `[`,
 * `{`) or unexpanded variable (`$`) that is not marked literal (LIT, src/shell/glob.ts), or -1 for a
 * plain path. On Windows the device prefixes
 * (`\\?\`, `\\.\`, `\??\`) are not globs: their `?` is skipped, so `\\?\C:\x` is plain.
 */
export function globStart(p) {
    const skip = process.platform === "win32" ? (DEVICE.exec(p)?.[0].length ?? 0) : 0;
    // A character marked literal in a glob source (src/shell/glob.ts) is no glob.
    return unmarked(p, "*?[{$", skip);
}
/**
 * Whether `inner` is `outer` or under it, both compared by pathKey (on Windows and macOS letter
 * case does not count): the one comparison every protected-path rule makes (#180, #226).
 */
export function within(inner, outer) {
    const a = pathKey(inner);
    const b = pathKey(outer);
    return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
/** `\\?\`, `\\.\` (either slash) and `\??\`: Windows' prefixes that pass a path to the OS as it is. */
const DEVICE = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]/;
/** The start of a UNC path (`\\server\share`), in either slash. */
const UNC_START = /^[\\/]{2}/;
const UNC_WHY = "is a network (UNC) path, which can be this machine under any name, so Orchid cannot tell where it leads";
/**
 * On Windows, the path in its plain drive form (#180). The long-path and device prefixes
 * (`\\?\C:\x`, `\\.\C:\x`, `\??\C:\x`) name the same file as `C:\x`; the protected-path rules
 * compare the plain form, so every spelling is brought to it here, once. A UNC path
 * (`\\server\share`, `\\?\UNC\server\share`) is refused as unresolvable: this machine answers to
 * more names than can be listed (`\\127.1\C$`, `\\0x7f.1\C$`, its FQDN or LAN IP, any share of a
 * project folder), so no UNC path is judged as written. So is a device path that names no drive
 * (`\\?\Volume{...}`, `\\.\PhysicalDrive0`, GLOBALROOT). Elsewhere a path is returned as it is.
 */
function plainForm(p) {
    if (process.platform !== "win32")
        return p;
    const device = DEVICE.exec(p);
    if (device) {
        const rest = p.slice(device[0].length);
        if (/^UNC[\\/]/i.test(rest))
            throw new UnresolvablePath(p, UNC_WHY);
        if (/^[A-Za-z]:([\\/]|$)/.test(rest))
            return rest.length === 2 ? rest + "\\" : rest;
        throw new UnresolvablePath(p, "is a Windows device path that names no drive");
    }
    if (UNC_START.test(p))
        throw new UnresolvablePath(p, UNC_WHY);
    return p;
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
    // A drive letter is case-insensitive: one case for it.
    const q = /^[a-z]:/.test(root) ? root[0].toUpperCase() + p.slice(1) : p;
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
/**
 * On Windows, the folder a drive root really is (#180): `subst S: C:\proj` makes `S:\x` the file
 * `C:\proj\x`, and realpathSync.native (GetFinalPathNameByHandle) says so, as it spells a mapped
 * network drive as its UNC path (refused in real()). A drive that leads nowhere is refused: a
 * command can map it (`subst Q: C:\proj && echo > Q:\.orchid\orchid.db`) before it writes.
 */
function driveRoot(root, p) {
    if (process.platform !== "win32")
        return root;
    try {
        return realpathSync.native(root);
    }
    catch {
        throw new UnresolvablePath(p, "is on a drive that does not exist, which a command could map (subst) to any folder");
    }
}
/**
 * Linux's per-process links (#226 round 15): /proc/<pid>/cwd, root, exe, fd/<n> and map_files/<x>,
 * under /proc/self, /proc/thread-self (through /dev/fd too) and a task. Each leads where the process
 * READING it is: followed here, /proc/self/cwd is the checker's folder, not the command's. So no
 * path through one is resolved: real() refuses it, and bash.ts judges a path that names one by its
 * name, as if it were inside the checkout (magicRest).
 */
const MAGIC_LINK = /^\/proc\/[^/]+(\/task\/[^/]+)?\/(cwd|root|exe|fd\/[^/]+|map_files\/[^/]+)$/;
const MAGIC_WHY = "goes through /proc/<pid>/cwd, root or fd, which lead where the process reading them is (Orchid's own check, not the command), so Orchid cannot tell where it lands";
/** The standard streams by their names, which real() returns as they are. */
const STREAMS = /^\/dev\/(stdin|stdout|stderr|fd\/[012])$/;
/**
 * The part of a path after a per-process link it names as written (`/proc/self/cwd/../ROADMAP.md`
 * is `ROADMAP.md`, `..` and `.` dropped, since where the link leads is unknown), or undefined for a
 * path that names none. An absolute path from /proc/<pid> or /dev/fd: `/dev/fd/../../proc/self/cwd/x`
 * is one, its rest every name after /dev/fd.
 */
export function magicRest(p) {
    if (!/^[\\/]/.test(p))
        return undefined;
    const s = p.split(/[\\/]+/).filter((x) => x !== "" && x !== ".");
    let rest;
    if (s[0] === "dev" && s[1] === "fd")
        rest = 2;
    else if (s[0] === "proc" && s[1] !== undefined) {
        const j = s[2] === "task" ? 4 : 2;
        if (s[j] === "cwd" || s[j] === "root" || s[j] === "exe")
            rest = j + 1;
        else if (s[j] === "fd" || s[j] === "map_files")
            rest = j + 2;
    }
    return rest === undefined ? undefined : s.slice(rest).filter((x) => x !== "..");
}
function walk(p) {
    const abs = path.isAbsolute(p) ? p : process.cwd() + path.sep + p;
    const root = path.parse(abs).root;
    let done = driveRoot(root, p);
    // `..` never climbs above a root: on a subst drive `S:\..` is still `S:\`, not the parent of the folder S: maps to.
    let floor = done;
    const todo = parts(abs.slice(root.length));
    let links = 0;
    while (todo.length) {
        const part = todo.shift();
        if (part === "..") {
            if (done !== floor)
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
            // A `:` in a Windows file name names an alternate data stream (`.orchid::$INDEX_ALLOCATION`
            // is the folder, `orchid.db:x` a stream of the file): one the OS did not resolve to its file is refused.
            if (process.platform === "win32" && path.basename(done).includes(":"))
                throw new UnresolvablePath(p, "names an alternate data stream (a `:` in a file name)");
            continue;
        }
        if (++links > MAX_LINKS)
            throw new UnresolvablePath(p);
        if (MAGIC_LINK.test(next.split(path.sep).join("/")))
            throw new UnresolvablePath(p, MAGIC_WHY);
        // A relative target is read from the link's own folder (`done`); an absolute one from its root.
        if (path.isAbsolute(target)) {
            const top = path.parse(target).root;
            done = floor = driveRoot(top, p);
            todo.unshift(...parts(target.slice(top.length)));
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
