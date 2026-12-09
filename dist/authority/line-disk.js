import { lstatSync } from "node:fs";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { braceWords, globUnescape, mayExpand, unmarked } from "../shell/glob.js";
import { mayHave, surelyHas } from "../shell/options.js";
import { expandPath, UNKNOWN, walkCommands } from "../shell/walk.js";
import { readOnlyProblem } from "../supervisor/readonly.js";
import { pathKey, spellings } from "./real-path.js";
import { onlyNoLinkOptions, programWrites, WRITERS } from "./writes.js";
const CALM = { spellings: [], disturbed: false, relinked: false, linked: false, through: [] };
/**
 * What the other commands of the line may do, for judging one command. THE one entry point for every
 * link question about a path (#317 class 1, round 19): `at(path)`. It asks each question of every
 * spelling of the path, as written and after each link on disk, so a link already there that leads
 * to a name the line makes (`rr -> r`, then `ln -s .claude r && cp evil rr/settings.json`) is on the
 * route. The raw per-spelling questions are a private field: no code outside this module can ask one
 * of a path as written alone (test/authority/line-disk-entry.test.ts guards the names too).
 */
export class DiskView {
    #raw;
    /** The other commands of the line that may change the disk, as written, for a refusal to name. */
    changers;
    constructor(raw, changers) {
        this.#raw = raw;
        this.changers = changers;
    }
    /** Every link question for `abs` (an absolute path, `..` kept, or UNKNOWN), on every route to it. `tree`: a folder taken whole. */
    at(abs, tree = false) {
        const raw = this.#raw;
        if (raw === undefined)
            return { ...CALM, spellings: [abs] };
        const all = abs === UNKNOWN ? [abs] : spellings(abs);
        const through = all.flatMap((s) => raw.through(s, tree));
        return {
            spellings: all,
            disturbed: all.some((s) => raw.disturbed(s)),
            relinked: all.some((s) => raw.relinked(s)),
            linked: through.length > 0,
            through,
        };
    }
}
/** Nothing else on the line changes the disk. */
export const STEADY = new DiskView(undefined, []);
const NONE = { anywhere: false, names: [], linksAnywhere: false, links: [] };
const ANYWHERE = { anywhere: true, names: [], linksAnywhere: false, links: [] };
/** Wrappers: the walk visits the command they run on its own; the wrapper itself writes nothing. */
const WRAPPERS = new Set(["env", "xargs", "flock", "watch", "command", "builtin", "exec", "nohup", "noglob", "stdbuf", "ionice", "sudo", "doas", "nice", "timeout", "time", "eval", "orchid"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
/** Builtins and words that write no file. cd is not one: where it leads is read from the disk (the brief of round 15). */
const QUIET = new Set(["test", "[", "[[", ":", "((", "true", "false", "exit", "return", "break", "continue", "shift", "wait", "sleep", "read", "export", "unset", "declare", "typeset", "local", "readonly", "set", "shopt", "let", "printf", "echo", "pwd", "type", "hash", "date", "whoami", "id", "uname"]);
/** Programs whose written names the table gives, but which may extract or make other names too. */
const NAMES_UNKNOWN = new Set(["tar", "gtar", "bsdtar", "patch"]);
const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const DEVICES = /^\/dev\/(null|stdout|stderr)$/;
/** A path's segments, compared as the file system compares names. */
const segs = (p) => p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".").map((s) => pathKey(s));
/**
 * The Names of one absolute path: one per spelling (round 19), as written and after each link on disk,
 * so a write to `rr/x` with `rr -> r` there counts as one to `r/x` for every other command of the line.
 * `spelled` false: as written only (ln's own link, whose spellings lnLinks adds with where each leads).
 */
function namesAt(p, broad, spelled = true) {
    return (spelled ? spellings(p) : [p]).map((s) => ({ raw: segs(s), norm: segs(path.resolve(s)), broad }));
}
/** The Names for a word written from `dir`, or undefined when Orchid can't place it. */
function nameOf(word, dir, spelled = true) {
    if (word.made || dir === UNKNOWN)
        return undefined;
    if (!mayExpand(word.source)) {
        const p = expandPath(dir, word.text);
        return p === UNKNOWN ? undefined : namesAt(p, false, spelled);
    }
    if (unmarked(word.source, "$`") >= 0)
        return undefined;
    const alts = braceWords(word.source);
    if (alts === undefined)
        return undefined;
    const out = [];
    for (const alt of alts) {
        // Cut at the first part bash may rewrite: the name is that folder, and anything under it.
        const parts = alt.split("/");
        const k = parts.findIndex((p) => mayExpand(p));
        if (k === 0 && !alt.startsWith("/")) {
            if (/^~/.test(alt))
                return undefined;
            out.push(...namesAt(dir, true, spelled));
            continue;
        }
        const prefix = globUnescape(parts.slice(0, k < 0 ? parts.length : k).join("/")) || "/";
        const p = expandPath(dir, prefix);
        if (p === UNKNOWN)
            return undefined;
        out.push(...namesAt(p, k >= 0, spelled));
    }
    return out;
}
/** The words of a command as the table reads them: a word Orchid made (xargs' input) may be any name. */
function argsOf(words, dynamic, sources) {
    return words.slice(1).map((text, k) => {
        const source = sources[k + 1] ?? text;
        return dynamic[k + 1] && !mayExpand(source) ? { text, source: "*", made: true } : { text, source };
    });
}
/** Whether a command may change the disk, and where: THE one answer both checkers use. */
export function diskEffect(words, dir, dynamic = [], sources = words) {
    const name = commandName(words[0] ?? "");
    if (name === "" || WRAPPERS.has(name) || QUIET.has(name))
        return NONE;
    // `sh -c '...'`: the walk visits the script's commands. A shell running a file runs what Orchid can't see.
    if (SHELLS.has(name))
        return !sources.slice(1).some((x) => mayExpand(x)) && words.slice(1).some((w) => /^-[a-z]*c[a-z]*$/.test(w)) ? NONE : ANYWHERE;
    if (readOnlyProblem([name, ...words.slice(1)], sources) === undefined)
        return NONE;
    const args = argsOf(words, dynamic, sources);
    let written;
    // Every word that may be a name: one bash may turn into an option counts as a name too.
    const makes = name === "mkdir" || name === "touch";
    if (makes)
        written = args.filter((a) => a.made || mayExpand(a.source) || !a.text.startsWith("-"));
    else if (Object.hasOwn(WRITERS, name) && !NAMES_UNKNOWN.has(name)) {
        const w = programWrites(name, args);
        if (typeof w === "string")
            return ANYWHERE;
        written = w;
    }
    else
        return ANYWHERE;
    const names = [];
    const landed = [];
    for (const a of written) {
        const found = nameOf(a, dir);
        if (found === undefined)
            return ANYWHERE;
        // A folder another's contents land in (`cp -R dist/. out/`) changes under it: anything there, as a glob's names.
        const n = a.contents ? found.map((x) => ({ ...x, broad: true })) : found;
        names.push(...n);
        const target = a.lands === undefined && !a.contents;
        // mv's own sources are removed, not made; a target only folders' contents land in is a folder, no link.
        if (target && name === "mv" && a.unlessFolder === undefined && a.tree === undefined && a.treeIf === undefined)
            continue;
        if (target && !written.some((w) => w.lands))
            continue;
        // A target written with a trailing / is a folder or the command fails: cp, mv and rsync never make
        // a link there (symlink() and rename() refuse the name), only under it, which its landed names hold
        // (round 17: `mkdir -p dist && cp -r src/* dist/` read dist itself as a link the cp may make).
        if (target && /\/$/.test(a.text) && !a.made && !mayExpand(a.source))
            continue;
        landed.push(...n);
    }
    // Round 17: cp, mv and rsync count as making no link only when every option they carry is on the
    // allowlist of options that make none (writes.ts NO_LINK_OPTIONS); any other option, one Orchid can't
    // place included, may make one (`cp -s` links a plain file). With only those, cp follows a source
    // that is a link and rsync skips one, so neither makes a link.
    const copier = name === "cp" || name === "mv" || name === "rsync";
    const noLinkOptions = copier && onlyNoLinkOptions(name, args);
    const linker = name === "ln" || (copier && !(noLinkOptions && name !== "mv"));
    if (!linker)
        return { anywhere: false, names, linksAnywhere: false, links: [], ...(makes ? { makes } : {}) };
    if (name === "ln")
        return { anywhere: false, names, linksAnywhere: false, links: lnLinks(written, args, dir) };
    // mv with only such options makes a link only by moving one (round 16: `mv a.md b.md && cp b.md
    // c.md` reads no link). A source that is a plain file now is no link unless another command of the
    // line may change it, which the line decides (LineDisk). Any other copy counts its landed names as links.
    const moved = noLinkOptions ? [...new Set(written.flatMap((w) => (w.lands ? [w.lands.source] : [])))] : [];
    const plain = moved.length > 0 && moved.every((src) => plainFile(src, dir));
    const sourceNames = plain ? moved.flatMap((src) => nameOf(src, dir) ?? []) : [];
    return { anywhere: false, names, linksAnywhere: false, links: landed.map((name) => ({ name })), ...(plain ? { linksIfChanged: sourceNames } : {}) };
}
/**
 * The links ln makes, each with where it leads when the target is written out (round 16: `ln -s dist d
 * && ls d` reads dist). A symbolic link's target is read from the link's own folder (with -r, from
 * where ln runs); a hard link is the file named. Undefined where Orchid can't tell: a target bash may
 * rewrite, more than one, or options whose reading differs.
 */
function lnLinks(written, args, dir) {
    const symbolic = surelyHas("ln", args, ["-s", "--symbolic"]);
    const hard = !mayHave("ln", args, ["-s", "--symbolic"]);
    const relative = surelyHas("ln", args, ["-r", "--relative"]);
    const known = (symbolic || hard) && (relative || !mayHave("ln", args, ["-r", "--relative"]));
    const sources = [...new Set(written.flatMap((w) => (w.lands ? [w.lands.source] : [])))];
    return written.flatMap((w) => {
        const names = nameOf(w, dir, false) ?? [];
        const source = w.lands?.source ?? (sources.length === 1 ? sources[0] : undefined);
        const at = w.made || mayExpand(w.source) ? UNKNOWN : expandPath(dir, w.text);
        const target = !known || source === undefined || source.made || mayExpand(source.source) || at === UNKNOWN ? UNKNOWN : expandPath(symbolic && !relative ? path.dirname(at) : dir, source.text);
        // Each name under every spelling (round 19); one placed with its target leads there from each.
        if (target === UNKNOWN || names.length !== 1)
            return (nameOf(w, dir) ?? []).map((name) => ({ name }));
        return spellings(at).map((s) => ({ name: namesAt(s, false, false)[0], at: s, to: target }));
    });
}
/** Whether a source word names a plain file now, no link and no folder: one bash leaves as written, placed. */
function plainFile(word, dir) {
    if (word.made || mayExpand(word.source) || dir === UNKNOWN)
        return false;
    const p = expandPath(dir, word.text);
    if (p === UNKNOWN)
        return false;
    try {
        const st = lstatSync(p);
        return st.isFile() && !st.isSymbolicLink();
    }
    catch {
        return false;
    }
}
/** A redirect's effect: the file it writes (never a link: bash writes through one that is there). */
function redirectEffect(op, target, dir) {
    if (!WRITE_OPS.has(op) || DEVICES.test(target.text))
        return NONE;
    const n = nameOf({ text: target.text, source: target.source ?? target.text }, dir);
    return n === undefined ? ANYWHERE : { ...NONE, names: n };
}
/** Whether one name is the other or lies under it (segment by segment); `either`: in both directions. */
function under(inner, outer) {
    return outer.length <= inner.length && outer.every((s, i) => s === inner[i]);
}
function sameName(a, b) {
    const eq = (x, y) => x.length === y.length && x.every((s, i) => s === y[i]);
    return eq(a.raw, b.raw) || eq(a.norm, b.norm);
}
function related(a, b, either) {
    const forms = (n) => [n.raw, n.norm];
    return forms(a).some((x) => forms(b).some((y) => under(x, y) || (either && under(y, x))));
}
/**
 * The line read once for what each command may do to the disk. `view()` gives a tracker: call it
 * for each visit and redirect of a walk of the same line, in order, to get the view for that command.
 */
export class LineDisk {
    /** Per event of the walk (a visit or a redirect): its command's number and effect. */
    events = [];
    constructor(command, cwd, options = {}) {
        let group = -1;
        let last;
        const add = (effect, at, text) => {
            // Every view of one command (`env cp ...` and `cp ...`) shares its Where: one command.
            if (at === undefined || at !== last)
                group++;
            last = at;
            this.events.push({ group, effect, text });
        };
        try {
            walkCommands(command, cwd, (words, at, _depth, dynamic, _patterns, sources) => {
                add(diskEffect(words, at.dir, dynamic, sources), at, words.join(" ").slice(0, 80));
                return undefined;
            }, () => undefined, 0, (r, at) => {
                add(redirectEffect(r.op, { text: r.target.text, source: r.target.source }, at.dir), undefined, `${r.op} ${r.target.text}`);
                return undefined;
            }, undefined, options);
        }
        catch {
            // A line the walk can't read: everything may change (the checkers refuse it anyway).
            this.events.push({ group: -2, effect: { ...ANYWHERE, linksAnywhere: true }, text: "" });
        }
        // A copy of plain files makes links only where another command may change a source first.
        for (const e of this.events) {
            const sources = e.effect.linksIfChanged;
            if (!sources)
                continue;
            const changed = this.events.some((o) => o.group !== e.group && (o.effect.anywhere || o.effect.names.some((m) => sources.some((n) => related(n, m, true)))));
            if (!changed)
                e.effect = { ...e.effect, links: [] };
        }
    }
    /** Whether any command on the line may change the disk. */
    get changes() {
        return this.events.some((e) => e.effect.anywhere || e.effect.names.length > 0);
    }
    /** The view of the line from one command: what the others may do. */
    others(group) {
        const effects = this.events.filter((e) => e.group !== group).map((e) => e.effect);
        if (!effects.some((e) => e.anywhere || e.names.length || e.linksAnywhere))
            return STEADY;
        const name = (abs) => (abs === UNKNOWN ? undefined : { raw: segs(abs), norm: segs(path.resolve(abs)), broad: false });
        const through = (abs, tree) => {
            const n = name(abs);
            const out = [];
            for (const e of effects) {
                if (e.linksAnywhere)
                    out.push(undefined);
                for (const l of e.links) {
                    if (n !== undefined && !related(n, l.name, tree || l.name.broad))
                        continue;
                    // A glob's or a folder's contents are under the folder, never the folder itself: read alone, it is no link.
                    if (n !== undefined && l.name.broad && !tree && sameName(n, l.name))
                        continue;
                    if (n === undefined || l.at === undefined || l.to === undefined) {
                        out.push(undefined);
                        continue;
                    }
                    // Through it (`d/x` with d a link to dist is dist/x), or, for a link under a folder read whole, all of its target.
                    const rel = path.relative(path.resolve(l.at), path.resolve(abs));
                    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)))
                        out.push({ path: path.join(l.to, rel), whole: false });
                    else if (tree || l.name.broad)
                        out.push({ path: l.to, whole: true });
                    else
                        out.push(undefined);
                }
            }
            return out;
        };
        const raw = {
            disturbed: (abs) => {
                const n = name(abs);
                return n === undefined || effects.some((e) => e.anywhere || e.names.some((m) => related(n, m, true)));
            },
            relinked: (abs) => {
                const n = name(abs);
                // mkdir and touch make a folder or an empty file, or leave one there as it is: no link, nothing new under it.
                return n === undefined || effects.some((e) => e.anywhere || (!e.makes && e.names.some((m) => related(n, m, true))));
            },
            through,
        };
        return new DiskView(raw, [...new Set(this.events.filter((e) => e.group !== group && (e.effect.anywhere || e.effect.names.length > 0)).map((e) => e.text).filter((t) => t !== ""))]);
    }
    /** The view from every command at once (a checker that does not walk the line event by event). */
    any() {
        return this.others(Number.NaN);
    }
    /** A tracker for a walk of the same line: `visit(at)` and `redirect()` in walk order. */
    tracker() {
        let k = 0;
        const next = () => {
            const e = this.events[k++];
            // Past the events read (which a walk of the same line never is): the conservative view.
            return e === undefined ? this.any() : this.others(e.group);
        };
        return { visit: () => next(), redirect: () => next() };
    }
}
/** A glob source's folder before its first part bash may rewrite, as plain text (`/r/src/*.ts` is /r/src). */
export function globBase(source) {
    const parts = source.split("/");
    const k = parts.findIndex((p) => mayExpand(p));
    return k < 0 ? globUnescape(source) : globUnescape(parts.slice(0, k).join("/")) || "/";
}
