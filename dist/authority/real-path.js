import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
/** A path Orchid cannot resolve (a symlink loop, or too many links): every caller refuses it. */
export class UnresolvablePath extends Error {
    file;
    name = "UnresolvablePath";
    constructor(file) {
        super(`${file} goes through more than ${MAX_LINKS} symlinks (a loop?); Orchid cannot tell where it leads.`);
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
 */
export function real(p) {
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
        try {
            if (lstatSync(next).isSymbolicLink())
                target = readlinkSync(next);
        }
        catch {
            target = undefined;
        }
        if (target === undefined) {
            done = next;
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
