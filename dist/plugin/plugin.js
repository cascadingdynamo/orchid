import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
/** Every file under `dir`, relative, sorted. */
function walk(dir, base = dir) {
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const name of readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory())
            out.push(...walk(full, base));
        else
            out.push(path.relative(base, full));
    }
    return out;
}
/** A hash of the plugin folder's files and contents: it changes when the plugin does. */
export function pluginFingerprint(dir) {
    const h = createHash("sha256");
    for (const rel of walk(dir)) {
        h.update(rel + "\0");
        h.update(readFileSync(path.join(dir, rel)));
    }
    return h.digest("hex").slice(0, 16);
}
/** Orchid's plugin as Claude Code installs it: name@marketplace. */
export const ORCHID_PLUGIN = "orchid@orchid";
function same(a, b) {
    try {
        return realpathSync(a) === realpathSync(b);
    }
    catch {
        return path.resolve(a) === path.resolve(b);
    }
}
/** Whether a project's settings files already run Orchid's `hook <name>` (the older, settings-based install). */
export function settingsRunHook(root, name) {
    const pattern = new RegExp(`\\shook ${name}(\\s|$)`);
    for (const file of ["settings.json", "settings.local.json"]) {
        const full = path.join(root, ".claude", file);
        if (!existsSync(full))
            continue;
        try {
            const hooks = JSON.parse(readFileSync(full, "utf8")).hooks ?? {};
            for (const groups of Object.values(hooks)) {
                for (const g of groups ?? [])
                    for (const h of g.hooks ?? [])
                        if (typeof h.command === "string" && pattern.test(h.command) && !h.command.includes("--via plugin"))
                            return true;
            }
        }
        catch {
            // An unreadable settings file runs no hooks either.
        }
    }
    return false;
}
/**
 * A hook from the plugin is a duplicate, and does nothing, when the project's settings already
 * run the same Orchid hook, or when the supervisor loaded its own copy of the plugin
 * (ORCHID_PLUGIN_DIR) and this call comes from another copy (one installed from the marketplace).
 */
export function pluginHookDuplicate(name, root, env, pluginRoot) {
    if (settingsRunHook(root, name))
        return true;
    const own = env.ORCHID_PLUGIN_DIR;
    return Boolean(own && pluginRoot && !same(own, pluginRoot));
}
