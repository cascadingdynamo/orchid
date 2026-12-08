import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
const SKIP = new Set([".git", "node_modules", ".orchid"]);
const ARCHIVE = ".archive";
const MAX_FILES = 20_000;
const MAX_BYTES = 1_000_000;
const STORED = 50;
/** How many the approval card lists; the rest are counted. */
export const SHOWN = 10;
const DOC = /\.(md|markdown|mdx|html?)$/i;
const CONFIG = /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|properties)$/i;
const isConfig = (rel) => CONFIG.test(rel) || /(^|\/)\.env(\.[^/]*)?$/.test(rel) || /(^|\/)[^/]*\.env$/.test(rel);
/** `[text](target)`, `![alt](target)`, `[ref]: target`, `href="target"`, `src="target"`. */
const LINKS = [/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/g, /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi];
/** A `./` or `../` path in any text. */
const RELATIVE = /(?:^|[\s"'`(=,:[])(\.\.?\/[^\s"'`),;\]]+)/g;
const slash = (p) => p.split(path.sep).join("/");
/** Whether `rel` is one of the archived paths or inside one; that path, or undefined. */
function hit(rel, targets) {
    return targets.find((t) => rel === t || rel.startsWith(`${t}/`));
}
/** A link's target as a project-relative path, or undefined for a URL or an anchor. */
function resolveLink(from, link) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("#") || link.startsWith("//"))
        return undefined;
    let bare = link.replace(/[?#].*$/, "");
    try {
        bare = decodeURIComponent(bare);
    }
    catch {
        // Not percent-encoded as it claims: keep it as written.
    }
    if (!bare)
        return undefined;
    const joined = bare.startsWith("/") ? path.posix.normalize(bare.slice(1)) : path.posix.join(path.posix.dirname(from), bare);
    return joined.startsWith("../") ? undefined : joined.replace(/\/$/, "");
}
/** The name, or the repo-relative path, as a whole word on the line: `setup.md` but not `setups.md`. */
function mentions(line, needle) {
    for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
        const before = line[at - 1];
        const after = line[at + needle.length];
        if ((before === undefined || !/[\w.-]/.test(before)) && (after === undefined || !/[\w-]/.test(after) || (after === "." && !/\w/.test(line[at + needle.length + 1] ?? ""))))
            return true;
    }
    return false;
}
function referrersIn(rel, text, targets) {
    const out = [];
    const doc = DOC.test(rel);
    const config = isConfig(rel);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const at = (kind, target) => out.push({ file: rel, line: i + 1, kind, target });
        let found;
        if (doc) {
            for (const re of LINKS) {
                for (const m of line.matchAll(re)) {
                    const to = resolveLink(rel, m[1]);
                    found = to === undefined ? undefined : hit(to, targets);
                    if (found)
                        break;
                }
                if (found)
                    break;
            }
            if (found) {
                at("link", found);
                continue;
            }
        }
        for (const m of line.matchAll(RELATIVE)) {
            const to = path.posix.join(path.posix.dirname(rel), m[1].replace(/[.:]+$/, "")).replace(/\/$/, "");
            found = to.startsWith("../") ? undefined : hit(to, targets);
            if (found)
                break;
        }
        if (found) {
            at("relative path", found);
            continue;
        }
        if (config) {
            found = targets.find((t) => mentions(line, t) || mentions(line, path.posix.basename(t)));
            if (found)
                at("config", found);
        }
    }
    return out;
}
/**
 * Everything in the project at `root` that points at one of `paths` (project-relative, as
 * checkPaths returns them). Bounded: at most 20,000 files of under 1 MB each are read, and the
 * first 50 referrers are kept with the total count.
 */
export function findReferrers(root, paths) {
    const targets = paths.map((p) => slash(p).replace(/\/$/, ""));
    const list = [];
    let total = 0;
    let files = 0;
    const add = (r) => {
        total++;
        if (list.length < STORED)
            list.push(r);
    };
    const walk = (dir) => {
        let names;
        try {
            names = readdirSync(path.join(root, dir)).sort();
        }
        catch {
            return;
        }
        for (const name of names) {
            if (files >= MAX_FILES)
                return;
            const rel = dir ? `${dir}/${name}` : name;
            if (SKIP.has(name) || rel === ARCHIVE || hit(rel, targets))
                continue;
            const full = path.join(root, rel);
            let st;
            try {
                st = lstatSync(full);
            }
            catch {
                continue;
            }
            if (st.isSymbolicLink()) {
                let link;
                try {
                    link = slash(readlinkSync(full));
                }
                catch {
                    continue;
                }
                const to = path.isAbsolute(link) ? slash(path.relative(root, link)) : path.posix.join(path.posix.dirname(rel), link);
                const found = to.startsWith("../") ? undefined : hit(to.replace(/\/$/, ""), targets);
                if (found)
                    add({ file: rel, kind: "symlink", target: found });
                continue;
            }
            if (st.isDirectory()) {
                walk(rel);
                continue;
            }
            if (!st.isFile() || st.size > MAX_BYTES)
                continue;
            files++;
            let text;
            try {
                text = readFileSync(full, "utf8");
            }
            catch {
                continue;
            }
            if (text.includes("\0"))
                continue; // binary
            for (const r of referrersIn(rel, text, targets))
                add(r);
        }
    };
    walk("");
    return { list, total };
}
/**
 * The approval card's lines: what points at the paths (at most SHOWN, then a count of the rest),
 * or that nothing in the repo does; then, always, the places Orchid cannot look.
 */
export function referrersText(found, several = false) {
    const it = several ? "them" : "it";
    const outside = `Orchid can't see cron jobs, systemd units or other repos; check those for ${it} yourself.`;
    if (!found.total)
        return `No references found in the repo.\n${outside}`;
    const head = found.total === 1 ? `1 place in the repo points at ${it} and breaks when ${it} moves:` : `${found.total} places in the repo point at ${it} and break when ${it} moves:`;
    const rows = found.list.slice(0, SHOWN).map((r) => `- ${r.file}${r.line ? `:${r.line}` : ""} (${r.kind}${several ? ` to ${r.target}` : ""})`);
    const rest = found.total - rows.length;
    return [head, ...rows, ...(rest > 0 ? [`and ${rest} more`] : []), outside].join("\n");
}
