import { trackedFiles } from "../git/gate-read.js";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import { branchChanges, CODE_FILE, commentText, TEST_FILE, unreadableFinding } from "./diff.js";
import { importSpecifiers, resolveImport } from "./imports.js";
import { GENERATED_OUTPUT } from "./health-config.js";
import { LINE_BREAK, readText } from "../text/lines.js";
const generated = (file) => ownsPath([...GENERATED_OUTPUT], file);
const normal = (l) => l.trim().replace(/\s+/g, " ");
/** Lines too common to mean anything when repeated. */
const trivial = (l, file) => {
    const t = normal(l);
    return !t || t.length < 4 || /^[{}()[\];,]+$/.test(t) || /^(import|from|export \{|\} from|#include|using|package)\b/.test(t) || commentText(l, file) !== undefined || /^(return;?|break;?|continue;?|else \{?|\} else \{|try \{|\} catch.*\{|\};?)$/.test(t);
};
function meaningful(text, file) {
    return text.map((t, i) => ({ line: i + 1, text: normal(t) })).filter((x, i) => !trivial(text[i], file));
}
/** The code files git tracks, tests and build output aside: the files a copy or an entry point is looked for in. */
const trackedCode = (tracked) => tracked.filter((f) => CODE_FILE.test(f) && !TEST_FILE.test(f) && !generated(f)).slice(0, 5000);
/**
 * Windows of `size` meaningful lines that the branch added and that appear elsewhere. A window
 * the same file already had at the merge base is not new duplication (a re-indented or moved
 * block shows up as added lines), so only copies the branch makes are flagged.
 */
export function duplicates(cwd, changes, size, tracked) {
    const index = new Map();
    for (const file of trackedCode(tracked)) {
        const full = path.join(cwd, file);
        if (!existsSync(full) || statSync(full).size > 400_000)
            continue;
        const m = meaningful(readText(full).split(LINE_BREAK), file);
        for (let i = 0; i + size <= m.length; i++) {
            const key = m.slice(i, i + size).map((x) => x.text).join("\n");
            const list = index.get(key) ?? [];
            list.push({ file, line: m[i].line });
            index.set(key, list);
        }
    }
    const out = [];
    for (const c of changes) {
        if (TEST_FILE.test(c.file) || generated(c.file))
            continue;
        const m = meaningful(c.text, c.file);
        const had = new Set();
        if (c.before) {
            const b = meaningful(c.before, c.file);
            for (let i = 0; i + size <= b.length; i++)
                had.add(b.slice(i, i + size).map((x) => x.text).join("\n"));
        }
        let skipUntil = 0;
        for (let i = 0; i + size <= m.length; i++) {
            const win = m.slice(i, i + size);
            if (win[0].line < skipUntil || !win.every((x) => c.lines.has(x.line)))
                continue;
            const key = win.map((x) => x.text).join("\n");
            if (had.has(key))
                continue;
            const others = (index.get(key) ?? []).filter((o) => !(o.file === c.file && o.line === win[0].line));
            if (!others.length)
                continue;
            skipUntil = win.at(-1).line + 1;
            const where = others.slice(0, 3).map((o) => `${o.file}:${o.line}`).join(", ");
            out.push(others.length >= 2
                ? { kind: "third-copy", file: c.file, line: win[0].line, message: `these ${size}+ lines are the third copy of a pattern (also at ${where}).`, fix: "consider extracting it into one function or module; a reason is enough if the copies may diverge.", spot: key }
                : { kind: "duplicate", file: c.file, line: win[0].line, message: `these ${size}+ lines repeat ${where}.`, fix: "call or extend the existing code instead of copying it.", spot: key });
        }
    }
    return out;
}
const ENTRY = /(^|\/)(index|mod|__init__|main|public|api)\.[a-z]+$/;
/** The area's public entry files, if it has any. */
function entries(tracked, area) {
    return trackedCode(tracked).filter((f) => ownsPath(area.code, f) && ENTRY.test(f));
}
const isFile = (cwd) => (f) => existsSync(path.join(cwd, f)) && statSync(path.join(cwd, f)).isFile();
export function crossAreaImports(cwd, changes, areas, tracked) {
    const out = [];
    const entryCache = new Map();
    for (const c of changes) {
        const mine = areas.find((a) => ownsPath(a.code, c.file));
        for (const l of c.lines) {
            const spec = importSpecifiers(c.text[l - 1] ?? "").find((x) => x.startsWith("."));
            if (!spec)
                continue;
            const target = resolveImport(c.file, spec, isFile(cwd), [".ts", ".tsx", ".js", ".jsx"], [".ts", ".js"]);
            if (!target)
                continue;
            const theirs = areas.find((a) => ownsPath(a.code, target));
            if (!theirs || theirs === mine || theirs.name === mine?.name)
                continue;
            if (!entryCache.has(theirs.name))
                entryCache.set(theirs.name, entries(tracked, theirs));
            const pub = entryCache.get(theirs.name);
            if (!pub.length || pub.includes(target))
                continue;
            out.push({
                kind: "cross-area",
                file: c.file,
                line: l,
                message: `imports ${target}, an internal file of the "${theirs.name}" area${mine ? ` from "${mine.name}"` : ""}.`,
                fix: `import it through ${pub[0]} (export it there if it should be public), so the area can change inside without breaking callers; a reason is enough if this file is the right dependency here.`,
                spot: `${c.file}->${target}`,
            });
        }
    }
    return out;
}
const INTERFACE = /^\s*export\s+(?:interface|abstract\s+class)\s+(\w+)|^\s*class\s+(\w+)\((?:[\w.]*\b(?:Protocol|ABC)\b)/;
const METHOD = /^\s*(?:readonly\s+)?\w+\??\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*[:;]|^\s*(?:abstract\s+)?(?:async\s+)?\w+\s*\(|^\s*def\s+\w+/;
/** New interfaces with methods (extension points) that no decision note names. */
export function undocumentedInterfaces(changes, decided) {
    const out = [];
    for (const c of changes) {
        if (TEST_FILE.test(c.file))
            continue;
        for (const l of [...c.lines].sort((a, b) => a - b)) {
            const m = INTERFACE.exec(c.text[l - 1] ?? "");
            if (!m)
                continue;
            const name = (m[1] ?? m[2]);
            // Data shapes are not extension points: look for a method in the body.
            let hasMethod = false;
            for (let i = l; i < Math.min(c.text.length, l + 60); i++) {
                const t = c.text[i];
                if (/^\s*\}/.test(t) || (/^\S/.test(t) && i > l))
                    break;
                if (METHOD.test(t))
                    hasMethod = true;
            }
            if (!hasMethod || decided(name))
                continue;
            out.push({
                kind: "interface",
                file: c.file,
                line: l,
                message: `the new interface ${name} is an extension point with no decision note.`,
                fix: `record why it exists and how to extend it: orchid adr add "${name}" --decision "..." (a short note in docs/decisions/ that names ${name}).`,
                spot: name,
            });
        }
    }
    return out;
}
/** Every modularity finding on a branch. `decided(name)` says whether a decision names the interface. */
export function modularityFindings(cwd, options) {
    const read = branchChanges(cwd, options.base);
    if (!read)
        return [];
    if (!read.ok)
        return [unreadableFinding("Orchid can't check this branch for duplicates and boundaries", read)];
    const changes = read.out.filter((c) => !generated(c.file));
    if (!changes.length)
        return [];
    // Not "no other copies": without the list of tracked files the check can't look (#322).
    const tracked = trackedFiles(cwd);
    if (!tracked.ok)
        return [unreadableFinding("Orchid can't check this branch for duplicates and boundaries", tracked)];
    return [...duplicates(cwd, changes, options.window, tracked.out), ...crossAreaImports(cwd, changes, options.areas, tracked.out), ...undocumentedInterfaces(changes, options.decided)];
}
