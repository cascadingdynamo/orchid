import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LINE_BREAK, readText } from "../text/lines.js";
/** name and description from a SKILL.md's frontmatter (the folder name when it has none). */
export function readSkill(file, fallbackName) {
    let text = "";
    try {
        text = readText(file);
    }
    catch {
        return { name: fallbackName, description: "" };
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    const field = (key) => {
        const m = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(fm);
        return m ? m[1].trim().replace(/^["']|["']$/g, "") : undefined;
    };
    const firstLine = text.replace(/^---[\s\S]*?---/, "").split(LINE_BREAK).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
    return { name: field("name") || fallbackName, description: field("description") || firstLine };
}
function skillsIn(dir, source, plugin) {
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const entry of readdirSync(dir).sort()) {
        const file = path.join(dir, entry, "SKILL.md");
        if (!existsSync(file))
            continue;
        out.push({ ...readSkill(file, entry), source, ...(plugin ? { plugin } : {}), path: file });
    }
    return out;
}
function readJson(file) {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    }
    catch {
        return undefined;
    }
}
/**
 * Installed plugins and their folders, from ~/.claude/plugins/installed_plugins.json. The file's
 * shape has changed between Claude Code releases, so both a list and a single entry per plugin
 * are read, and a missing file means none.
 */
export function installedPlugins(home) {
    const out = new Map();
    const file = path.join(home, ".claude", "plugins", "installed_plugins.json");
    const data = readJson(file);
    const plugins = (data?.plugins ?? {});
    for (const [id, value] of Object.entries(plugins)) {
        const entries = (Array.isArray(value) ? value : [value]);
        const dir = entries.map((e) => e?.installPath).find((p) => typeof p === "string" && existsSync(p));
        if (dir)
            out.set(id, dir);
        else
            out.set(id, "");
    }
    return out;
}
function enabledIn(root, home) {
    const out = new Map();
    const sources = [
        ["user", path.join(home, ".claude", "settings.json")],
        ["project", path.join(root, ".claude", "settings.json")],
        ["local", path.join(root, ".claude", "settings.local.json")],
    ];
    for (const [scope, file] of sources) {
        const enabled = (readJson(file)?.enabledPlugins ?? {});
        for (const [id, on] of Object.entries(enabled)) {
            // A later scope can turn a plugin off again.
            const list = (out.get(id) ?? []).filter((s) => s !== scope);
            out.set(id, on ? [...list, scope] : []);
        }
    }
    return out;
}
export function listSkills(options) {
    const home = options.home ?? os.homedir();
    const installed = installedPlugins(home);
    const enabled = enabledIn(options.root, home);
    const required = options.required ?? [];
    const skills = [
        ...(options.orchidPlugin ? skillsIn(path.join(options.orchidPlugin, "skills"), "orchid") : []),
        ...skillsIn(path.join(options.root, ".claude", "skills"), "project"),
        ...skillsIn(path.join(home, ".claude", "skills"), "user"),
    ];
    const ids = new Set([...installed.keys(), ...enabled.keys(), ...required]);
    const plugins = [...ids].sort().map((id) => {
        const scopes = enabled.get(id) ?? [];
        return { id, installed: Boolean(installed.get(id)), enabled: scopes.length > 0, required: required.includes(id), enabledIn: scopes };
    });
    for (const p of plugins) {
        const dir = installed.get(p.id);
        // Orchid's own plugin is listed once, from the checkout the supervisor loads.
        if (p.enabled && dir && !(options.orchidPlugin && p.id.startsWith("orchid@")))
            skills.push(...skillsIn(path.join(dir, "skills"), "plugin", p.id));
    }
    const filter = options.filter?.toLowerCase();
    return {
        skills: filter ? skills.filter((s) => s.name.toLowerCase().includes(filter) || (s.plugin ?? "").toLowerCase().includes(filter)) : skills,
        plugins,
        missing: plugins.filter((p) => p.required && !(p.installed && p.enabled)).map((p) => p.id),
    };
}
export const SOURCE_LABEL = {
    orchid: "Orchid (bundled)",
    project: "Project (.claude/skills)",
    user: "User (~/.claude/skills)",
    plugin: "Plugins",
};
function oneLine(text, max = 110) {
    const t = text.replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
/** Skills grouped by source, for the terminal. */
export function formatSkills(report) {
    const lines = [];
    for (const source of Object.keys(SOURCE_LABEL)) {
        const group = report.skills.filter((s) => s.source === source);
        lines.push(`${SOURCE_LABEL[source]} (${group.length})`);
        if (!group.length)
            lines.push("  none");
        for (const s of group)
            lines.push(`  ${s.name}${s.plugin ? ` [${s.plugin}]` : ""}: ${oneLine(s.description) || "(no description)"}`);
        lines.push("");
    }
    lines.push(`Plugins (${report.plugins.length})`);
    if (!report.plugins.length)
        lines.push("  none");
    for (const p of report.plugins) {
        const state = p.enabled ? (p.installed ? "enabled" : "enabled, not installed") : p.installed ? "installed, off" : "not installed";
        lines.push(`  ${p.id}: ${state}${p.required ? " (required)" : ""}`);
    }
    if (report.missing.length) {
        lines.push("", `Missing required plugins: ${report.missing.join(", ")}. Install with: claude plugin install <name@marketplace> --scope project`);
    }
    return lines.join("\n");
}
/**
 * Compact embeds for Discord, one field per source, paged so that no embed passes ~3,500
 * characters or 20 fields. A source too long for one field (1,024 characters) continues in
 * the next field, marked "(cont.)".
 */
export function skillsEmbeds(report) {
    const fields = [];
    const push = (name, lines) => {
        let chunk = [];
        let first = true;
        const flush = () => {
            fields.push({ name: first ? name : `${name} (cont.)`, value: chunk.join("\n") || "none" });
            first = false;
            chunk = [];
        };
        for (const l of lines) {
            if ([...chunk, l].join("\n").length > 1000)
                flush();
            chunk.push(l);
        }
        flush();
    };
    for (const source of Object.keys(SOURCE_LABEL)) {
        const group = report.skills.filter((s) => s.source === source);
        push(`${SOURCE_LABEL[source]} · ${group.length}`, group.map((s) => `**${s.name}**${s.plugin ? ` · ${s.plugin.split("@")[0]}` : ""}: ${oneLine(s.description, 80)}`));
    }
    push(`Plugins · ${report.plugins.length}`, report.plugins.map((p) => `${p.enabled && p.installed ? "✅" : p.required ? "⚠️" : "▫️"} ${p.id}${p.required ? " (required)" : ""}${p.enabled && !p.installed ? " · not installed" : !p.enabled && p.installed ? " · off" : ""}`));
    const pages = [];
    let current = { title: "Skills", fields: [] };
    let size = 0;
    for (const f of fields) {
        const n = f.name.length + f.value.length;
        if (current.fields.length && (size + n > 3500 || current.fields.length >= 20)) {
            pages.push(current);
            current = { title: "Skills (continued)", fields: [] };
            size = 0;
        }
        current.fields.push(f);
        size += n;
    }
    pages.push(current);
    const footer = report.missing.length ? `Missing required plugins: ${report.missing.join(", ")}` : `${report.skills.length} skill(s)`;
    return pages.map((p, i) => ({ ...p, footer: pages.length > 1 ? `${footer} · page ${i + 1} of ${pages.length}` : footer }));
}
/** Is `dir` a folder? (for callers that pass optional paths) */
export function isDir(dir) {
    return Boolean(dir && existsSync(dir) && statSync(dir).isDirectory());
}
