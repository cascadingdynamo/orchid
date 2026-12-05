import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { gateMode } from "../config.js";
import { ownsPath } from "../streams/next.js";
import { buildCatalog, loadCatalog, saveCatalog, similar } from "./catalog.js";
/** The checkout a file belongs to: the folder holding the nearest `.git`. */
export function checkoutRoot(file, fallback) {
    let dir = path.dirname(path.resolve(file));
    for (;;) {
        if (existsSync(path.join(dir, ".git")))
            return dir;
        const up = path.dirname(dir);
        if (up === dir)
            return fallback;
        dir = up;
    }
}
export function relPath(file, root) {
    const abs = path.resolve(root, file);
    return path.relative(checkoutRoot(abs, root), abs).split(path.sep).join("/");
}
export const justifyKey = (rel) => `reuse.justified:${rel}`;
/** The catalog, built on first use and rebuilt when it is more than an hour old. */
export function currentCatalog(root, orchidDir, config, now = Date.now()) {
    const cached = loadCatalog(orchidDir);
    if (cached && now - Date.parse(cached.built_at) < 3_600_000)
        return cached;
    const fresh = buildCatalog(root, config.reuse, new Date(now));
    try {
        saveCatalog(orchidDir, fresh);
    }
    catch {
        // Read-only: use it without saving.
    }
    return fresh;
}
export function searchBeforeCreate(ledger, config, paths, file, agent) {
    const mode = gateMode(config, "reuse");
    if (mode === "off" || !config.reuse.protected.length || !file)
        return {};
    const abs = path.resolve(paths.root, file);
    try {
        if (existsSync(abs) && statSync(abs).isFile())
            return {}; // editing, not creating
    }
    catch {
        return {};
    }
    const rel = relPath(abs, paths.root);
    if (!ownsPath(config.reuse.protected, rel))
        return {};
    if (ledger.getSetting(justifyKey(rel)))
        return {};
    const catalog = currentCatalog(paths.root, paths.dir, config);
    const like = similar(catalog, path.basename(rel), 8);
    const area = config.reuse.protected.find((g) => ownsPath([g], rel));
    const list = like.length ? like.map((e) => `  - ${e.name} (${e.kind}, ${e.file}:${e.line})`).join("\n") : "  (nothing with a similar name; check with orchid catalog --query <words>)";
    const how = `${config.hookCommand} reuse justify ${rel} --checked "<names you looked at>" --reason "<why none of them fits>"`;
    const message = `Orchid: ${rel} would be a new file in a shared area (${area}). Reuse what exists before writing your own. Similar:\n${list}\n` +
        `If none fits, record what you checked, then write the file again: ${how}`;
    const event = { rule: "search_before_create", gate: "reuse", file: rel, agent: agent ?? null, similar: like.map((e) => e.name) };
    if (mode === "block") {
        ledger.logEvent("gate.blocked", event, "hook");
        return { deny: message };
    }
    ledger.logEvent("gate.would_block", event, "hook");
    return { context: message.replace("then write the file again", "for the record (block mode will require it)") };
}
/**
 * Record what was checked before creating `rel`. The checked names must be in the catalog
 * (or be existing files), so the note reflects a real search.
 */
export function justify(ledger, config, paths, file, checked, reason, actor) {
    // "file#--token" records a note for one new design token in that file.
    const hash = file.lastIndexOf("#");
    const token = hash > 0 && file.slice(hash + 1).startsWith("--") ? file.slice(hash + 1) : undefined;
    const rel = relPath(token ? file.slice(0, hash) : file, paths.root) + (token ? `#${token}` : "");
    if (!reason.trim())
        throw new Error("Say why none of the existing pieces fits (--reason).");
    if (!checked.length)
        throw new Error("Name what you checked (--checked), from orchid catalog.");
    const catalog = currentCatalog(paths.root, paths.dir, config);
    const known = new Set(catalog.entries.flatMap((e) => [e.name, e.file]));
    const unknown = checked.filter((c) => !known.has(c) && !existsSync(path.resolve(paths.root, c)));
    if (unknown.length === checked.length) {
        throw new Error(`None of ${checked.join(", ")} is in the catalog or is a file. Look with: ${config.hookCommand} catalog --query <words>`);
    }
    ledger.setSetting(justifyKey(rel), JSON.stringify({ checked, reason, by: actor, at: new Date().toISOString() }));
    ledger.logEvent("reuse.justified", { file: rel, checked, reason }, actor);
    return { rel, unknown };
}
