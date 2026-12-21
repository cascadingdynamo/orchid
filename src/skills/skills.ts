import { existsSync, readdirSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import { claudeConfigDir } from "../setup/user-paths.js";
import path from "node:path";
import { LINE_BREAK, readText } from "../text/lines.js";
import { ORCHID_PLUGIN, pluginInstallCommands, visibleText } from "../plugin/plugin.js";
import { samePlace } from "../authority/real-path.js";
import { orchidRoot } from "../update/update.js";

/**
 * Every skill Orchid's agents can use, by where it comes from: Orchid's plugin, the project
 * (.claude/skills), the user (~/.claude/skills) and the plugins enabled in the user's or the
 * project's settings. Claude Code itself is the judge of what a session loads, and its init message
 * says (#266): the list follows the last supervised session's report when there is one, and is read
 * from disk, as a guess, when there is none.
 */

/** `other`: a skill the session loaded from a source Orchid does not read, such as Claude Code's own. */
export type SkillSource = "orchid" | "project" | "user" | "plugin" | "other";

export interface Skill {
  name: string;
  description: string;
  source: SkillSource;
  /** For plugin skills: the plugin, as name@marketplace. */
  plugin?: string;
  path: string;
}

export interface PluginInfo {
  id: string;
  installed: boolean;
  enabled: boolean;
  required: boolean;
  /** Which settings enable it: user, project or local. */
  enabledIn: string[];
  /** Whether the last session loaded it; unset when no session has reported. */
  loaded?: boolean;
}

export interface SkillsReport {
  skills: Skill[];
  plugins: PluginInfo[];
  /** Required plugins that are not installed or not enabled (or, from a session, not loaded). */
  missing: string[];
  /** The session whose own list this is; unset when it is read from disk. */
  from?: { session: string; at: string };
  /** The running Orchid checkout, when settings.local.json makes it the marketplace; unset means the GitHub repo. */
  orchidMarketplace?: string;
}

/**
 * What one session loaded, from its init message (#266): skills by the name the Skill tool uses,
 * plugins with their folders, MCP servers with their status, and plugin load errors.
 */
export interface SessionLoaded {
  session: string;
  at: string;
  skills: string[];
  plugins: { name: string; path: string }[];
  mcpServers: { name: string; status: string }[];
  pluginErrors: { plugin: string; type: string; message: string }[];
}

/** Where the ledger keeps the last supervised session's list. */
export const LOADED_SETTING = "session.loaded";

/** Save a session's list, once per change: the same list from the next session rewrites nothing. */
export function saveLoaded(ledger: { getSetting(k: string): string | undefined; setSetting(k: string, v: string): void }, loaded: SessionLoaded): void {
  const was = readLoaded(ledger);
  const same = was && was.session === loaded.session && JSON.stringify({ ...was, at: "" }) === JSON.stringify({ ...loaded, at: "" });
  if (!same) ledger.setSetting(LOADED_SETTING, JSON.stringify(loaded));
}

export function readLoaded(ledger: { getSetting(k: string): string | undefined }): SessionLoaded | undefined {
  try {
    const raw = ledger.getSetting(LOADED_SETTING);
    return raw ? (JSON.parse(raw) as SessionLoaded) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What in a session's list is a problem, as stable keys: failed MCP servers as `name:status` and
 * plugins that did not load cleanly as `plugin:type`, each sorted. Message text is left out, so a
 * reworded or re-pathed error is not a new problem.
 */
export function loadProblems(loaded: Pick<SessionLoaded, "mcpServers" | "pluginErrors">): { mcp: string[]; plugins: string[] } {
  return {
    mcp: [...new Set(loaded.mcpServers.filter((m) => m.status === "failed").map((m) => `${m.name}:${m.status}`))].sort(),
    plugins: [...new Set(loaded.pluginErrors.map((e) => `${e.plugin}:${e.type}`))].sort(),
  };
}

export interface SkillsOptions {
  root: string;
  /** Orchid's own plugin folder. */
  orchidPlugin?: string;
  /** The user's home (for ~/.claude). */
  home?: string;
  /** Plugins the project requires (config.requiredPlugins). */
  required?: string[];
  /** Only skills whose name contains this. */
  filter?: string;
  /** The last session's own list (readLoaded): the report follows it instead of the disk. */
  loaded?: SessionLoaded;
  /** For CLAUDE_CONFIG_DIR, which moves Claude Code's folder from ~/.claude. */
  env?: NodeJS.ProcessEnv;
}

/** The skill a Skill tool call names (`skill`, or older `name`/`command`), without a leading / or arguments. */
export function skillNameOf(input: Record<string, unknown>): string {
  return String(input.skill ?? input.name ?? input.command ?? "").replace(/^\//, "").split(/\s/)[0] ?? "";
}

/** name and description from a SKILL.md's frontmatter (the folder name when it has none). */
export function readSkill(file: string, fallbackName: string): { name: string; description: string } {
  let text = "";
  try {
    text = readText(file);
  } catch {
    return { name: fallbackName, description: "" };
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (key: string) => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(fm);
    return m ? m[1]!.trim().replace(/^["']|["']$/g, "") : undefined;
  };
  const firstLine = text.replace(/^---[\s\S]*?---/, "").split(LINE_BREAK).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
  return { name: field("name") || fallbackName, description: field("description") || firstLine };
}

function skillsIn(dir: string, source: SkillSource, plugin?: string): Skill[] {
  if (!existsSync(dir)) return [];
  const out: Skill[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const file = path.join(dir, entry, "SKILL.md");
    if (!existsSync(file)) continue;
    out.push({ ...readSkill(file, entry), source, ...(plugin ? { plugin } : {}), path: file });
  }
  return out;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Installed plugins and their folders, from ~/.claude/plugins/installed_plugins.json. The file's
 * shape has changed between Claude Code releases, so both a list and a single entry per plugin
 * are read, and a missing file means none.
 */
export function installedPlugins(home: string | undefined, claudeDir = claudeConfigDir(process.env, home)): Map<string, string> {
  const out = new Map<string, string>();
  const file = path.join(claudeDir, "plugins", "installed_plugins.json");
  const data = readJson(file);
  const plugins = (data?.plugins ?? {}) as Record<string, unknown>;
  for (const [id, value] of Object.entries(plugins)) {
    const entries = (Array.isArray(value) ? value : [value]) as { installPath?: string }[];
    const dir = entries.map((e) => e?.installPath).find((p): p is string => typeof p === "string" && existsSync(p));
    if (dir) out.set(id, dir);
    else out.set(id, "");
  }
  return out;
}

/**
 * Every folder an enabled plugin is installed in (each version and scope installed_plugins.json
 * lists), for the sandbox to show them to commands (#264). A disabled plugin's folders are left out.
 */
export function enabledPluginDirs(root: string, home: string, claudeDir = claudeConfigDir(process.env, home)): string[] {
  const data = readJson(path.join(claudeDir, "plugins", "installed_plugins.json"));
  const plugins = (data?.plugins ?? {}) as Record<string, unknown>;
  const out: string[] = [];
  for (const [id, scopes] of enabledIn(root, claudeDir)) {
    if (!scopes.length) continue;
    const value = plugins[id];
    const entries = (Array.isArray(value) ? value : [value]) as ({ installPath?: unknown } | undefined)[];
    for (const e of entries) if (typeof e?.installPath === "string") out.push(e.installPath);
  }
  return out;
}

function settingsFiles(root: string, claudeDir: string): [string, string][] {
  return [
    ["user", path.join(claudeDir, "settings.json")],
    ["project", path.join(root, ".claude", "settings.json")],
    ["local", path.join(root, ".claude", "settings.local.json")],
  ];
}

/** Skills a settings file turns off (`skillOverrides`), later scopes over earlier ones. */
function skillsOff(root: string, claudeDir: string): Set<string> {
  const off = new Set<string>();
  for (const [, file] of settingsFiles(root, claudeDir)) {
    for (const [name, value] of Object.entries((readJson(file)?.skillOverrides ?? {}) as Record<string, unknown>)) {
      if (value === "off") off.add(name);
      else off.delete(name);
    }
  }
  return off;
}

/**
 * Orchid's own checkout as the marketplace to print, when settings.local.json names this running
 * checkout (what `orchid init --plugin-source local` writes); otherwise unset, meaning the GitHub repo.
 * Project files never choose the printed command (#566): a cloned repo's settings could name a
 * shell-injecting path or another repo, so any other value is ignored and only our own path is printed.
 */
function orchidMarketplace(root: string): string | undefined {
  const source = (readJson(path.join(root, ".claude", "settings.local.json"))?.extraKnownMarketplaces as Record<string, { source?: Record<string, unknown> }> | undefined)?.orchid?.source;
  const own = orchidRoot();
  try {
    return source?.source === "directory" && typeof source.path === "string" && samePlace(source.path, own) ? own : undefined;
  } catch {
    return undefined;
  }
}

function enabledIn(root: string, claudeDir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const sources = settingsFiles(root, claudeDir);
  for (const [scope, file] of sources) {
    const enabled = (readJson(file)?.enabledPlugins ?? {}) as Record<string, boolean>;
    for (const [id, on] of Object.entries(enabled)) {
      // A later scope can turn a plugin off again.
      const list = (out.get(id) ?? []).filter((s) => s !== scope);
      out.set(id, on ? [...list, scope] : []);
    }
  }
  return out;
}

export function listSkills(options: SkillsOptions): SkillsReport {
  const claudeDir = claudeConfigDir(options.env, options.home);
  const installed = installedPlugins(options.home, claudeDir);
  const enabled = enabledIn(options.root, claudeDir);
  const required = options.required ?? [];
  const off = skillsOff(options.root, claudeDir);

  // In Claude Code's order for a bare name: the user's (personal) skills over the project's.
  // Orchid's and plugins' skills go by their namespaced name only, so their place does not matter.
  const skills: Skill[] = [
    ...skillsIn(path.join(claudeDir, "skills"), "user"),
    ...skillsIn(path.join(options.root, ".claude", "skills"), "project"),
    ...(options.orchidPlugin ? skillsIn(path.join(options.orchidPlugin, "skills"), "orchid") : []),
  ];
  const ids = new Set([...installed.keys(), ...enabled.keys(), ...required]);
  const plugins: PluginInfo[] = [...ids].sort().map((id) => {
    const scopes = enabled.get(id) ?? [];
    return { id, installed: Boolean(installed.get(id)), enabled: scopes.length > 0, required: required.includes(id), enabledIn: scopes };
  });
  for (const p of plugins) {
    const dir = installed.get(p.id);
    // Orchid's own plugin is listed once, from the checkout the supervisor loads.
    if (p.enabled && dir && !(options.orchidPlugin && p.id.startsWith("orchid@"))) skills.push(...skillsIn(path.join(dir, "skills"), "plugin", p.id));
  }
  const disk: SkillsReport = {
    // A skill turned off by skillOverrides does not load (plugin skills go by their plugin).
    skills: skills.filter((s) => s.source === "plugin" || !off.has(s.name)),
    plugins,
    missing: plugins.filter((p) => p.required && !(p.installed && p.enabled)).map((p) => p.id),
  };
  const marketplace = orchidMarketplace(options.root);
  const report = { ...(options.loaded ? fromSession(disk, options.loaded, required) : disk), ...(marketplace ? { orchidMarketplace: marketplace } : {}) };
  const filter = options.filter?.toLowerCase();
  return filter ? { ...report, skills: report.skills.filter((s) => s.name.toLowerCase().includes(filter) || (s.plugin ?? "").toLowerCase().includes(filter)) } : report;
}

/** File endings of code a skill may bundle and run. */
const CODE = /\.(py|js|mjs|cjs|ts|sh|bash|rb|pl)$/;

/** Whether a skill's folder bundles code: a scripts/ or bin/ folder, or a script or executable file beside SKILL.md. */
function bundlesCode(dir: string): boolean {
  if (isDir(path.join(dir, "scripts")) || isDir(path.join(dir, "bin"))) return true;
  try {
    return readdirSync(dir).some((f) => {
      if (f === "SKILL.md") return false;
      const st = statSync(path.join(dir, f));
      return st.isFile() && (CODE.test(f) || (st.mode & 0o111) !== 0);
    });
  } catch {
    return false;
  }
}

/**
 * Whether the skill the Skill tool calls `name` bundles code its commands may run (skillBash): its
 * folder found the way Claude Code finds it: a bare name from the user's skills, then the project's;
 * `<plugin>:<skill>` from Orchid's plugin, the enabled plugins and the plugin folders the session
 * reported. Undefined when no folder is found (Claude Code's own skills, or a source Orchid does not
 * read), so the caller can keep its old answer. False, with no folder looked up, for a name the
 * session did not report loading or one whose skill part is not a single folder name (#296): such a
 * call runs nothing of Orchid's choosing, and a name like `p:../../x` must not reach another folder.
 */
export function skillRunsCode(name: string, options: Omit<SkillsOptions, "filter" | "required">): boolean | undefined {
  const part = name.slice(name.indexOf(":") + 1);
  if (!part || part === "." || part === ".." || /[/\\]/.test(part)) return false;
  if (options.loaded && !options.loaded.skills.includes(name)) return false;
  const found = listSkills({ ...options, loaded: undefined }).skills.find((s) => toolName(s).includes(name));
  if (found) return bundlesCode(path.dirname(found.path));
  const at = name.indexOf(":");
  const plugin = at > 0 ? options.loaded?.plugins.find((p) => p.name === name.slice(0, at)) : undefined;
  const dir = plugin ? path.join(plugin.path, "skills", name.slice(at + 1)) : undefined;
  return dir && existsSync(path.join(dir, "SKILL.md")) ? bundlesCode(dir) : undefined;
}

/** The name the Skill tool calls a skill by: plugin skills (Orchid's too) are `<plugin>:<skill>`. */
function toolName(s: Skill): string[] {
  if (s.plugin) return [`${s.plugin.split("@")[0]}:${s.name}`];
  return s.source === "orchid" ? [`orchid:${s.name}`] : [s.name];
}

/**
 * The session's own list, each skill matched to its file on disk for the description and source; a
 * skill Orchid finds no file for keeps the name the session gave it. Plugins the session did not load
 * are kept with their settings' state, marked not loaded.
 */
function fromSession(disk: SkillsReport, loaded: SessionLoaded, required: string[]): SkillsReport {
  const byName = new Map<string, Skill>();
  for (const s of disk.skills) for (const n of toolName(s)) if (!byName.has(n)) byName.set(n, s);
  const skills = [...new Set(loaded.skills)].map((n): Skill => {
    const known = byName.get(n);
    if (known) return known;
    const at = n.indexOf(":");
    return at > 0 ? { name: n.slice(at + 1), description: "", source: "plugin", plugin: n.slice(0, at), path: "" } : { name: n, description: "", source: "other", path: "" };
  });
  const names = new Set(loaded.plugins.map((p) => p.name));
  const nameOf = (id: string) => id.split("@")[0]!;
  const plugins: PluginInfo[] = disk.plugins.map((p) => ({ ...p, loaded: names.has(nameOf(p.id)) }));
  for (const p of loaded.plugins) {
    if (!disk.plugins.some((d) => nameOf(d.id) === p.name)) plugins.push({ id: p.name, installed: true, enabled: true, required: false, enabledIn: [], loaded: true });
  }
  // A plugin skill with a known plugin shows its full id.
  for (const s of skills) {
    if (s.source === "plugin" && s.plugin && !s.plugin.includes("@")) s.plugin = plugins.find((p) => nameOf(p.id) === s.plugin)?.id ?? s.plugin;
  }
  return {
    skills,
    plugins: plugins.sort((a, b) => a.id.localeCompare(b.id)),
    missing: required.filter((id) => !names.has(nameOf(id))),
    from: { session: loaded.session, at: loaded.at },
  };
}

export const SOURCE_LABEL: Record<SkillSource, string> = {
  orchid: "Orchid (bundled)",
  project: "Project (.claude/skills)",
  user: "Your skills",
  plugin: "Skills from plugins",
  other: "Other (Claude Code's own, or a source Orchid does not read)",
};

/** Where the list comes from, for the first line. */
function origin(report: SkillsReport): string {
  return report.from
    ? `As the last session loaded them (${report.from.at.slice(0, 16).replace("T", " ")} UTC).`
    : "Read from disk, a guess: no supervised session has reported its own list yet. A session's Skill tool lists what really loaded.";
}

function oneLine(text: string, max = 110): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Skills grouped by source, for the terminal. */
export function formatSkills(report: SkillsReport): string {
  const lines: string[] = [origin(report), ""];
  for (const source of Object.keys(SOURCE_LABEL) as SkillSource[]) {
    const group = report.skills.filter((s) => s.source === source);
    if (source === "other" && !group.length) continue;
    lines.push(`${SOURCE_LABEL[source]} (${group.length})`);
    if (!group.length) lines.push("  none");
    for (const s of group) lines.push(`  ${s.name}${s.plugin ? ` [${s.plugin}]` : ""}: ${oneLine(s.description) || "(no description)"}`);
    lines.push("");
  }
  lines.push(`Plugins (${report.plugins.length})`);
  if (!report.plugins.length) lines.push("  none");
  for (const p of report.plugins) {
    const state = p.loaded ? "loaded" : p.enabled ? (p.installed ? (p.loaded === false ? "enabled, not loaded" : "enabled") : "enabled, not installed") : p.installed ? "installed, off" : "not installed";
    lines.push(`  ${visibleText(p.id)}: ${state}${p.required ? " (required)" : ""}`);
  }
  if (report.plugins.some((p) => p.id === ORCHID_PLUGIN && p.enabled && !p.installed && !p.loaded) && !report.missing.includes(ORCHID_PLUGIN)) {
    lines.push("", "To install Orchid's plugin for this project, run these in order:", ...pluginInstallCommands([ORCHID_PLUGIN], report.orchidMarketplace).map((c) => `  ${c}`));
  }
  if (report.missing.length) {
    lines.push("", `Missing required plugins: ${report.missing.map(visibleText).join(", ")}. Install them by running these, in order:`, ...pluginInstallCommands(report.missing, report.orchidMarketplace).map((c) => `  ${c}`));
  }
  return lines.join("\n");
}

export interface EmbedPage {
  title: string;
  fields: { name: string; value: string }[];
  footer?: string;
}

/**
 * Compact embeds for Discord, one field per source, paged so that no embed passes ~3,500
 * characters or 20 fields. A source too long for one field (1,024 characters) continues in
 * the next field, marked "(cont.)".
 */
export function skillsEmbeds(report: SkillsReport): EmbedPage[] {
  const fields: { name: string; value: string }[] = [];
  const push = (name: string, lines: string[]) => {
    let chunk: string[] = [];
    let first = true;
    const flush = () => {
      fields.push({ name: first ? name : `${name} (cont.)`, value: chunk.join("\n") || "none" });
      first = false;
      chunk = [];
    };
    for (const l of lines) {
      if ([...chunk, l].join("\n").length > 1000) flush();
      chunk.push(l);
    }
    flush();
  };
  for (const source of Object.keys(SOURCE_LABEL) as SkillSource[]) {
    const group = report.skills.filter((s) => s.source === source);
    if (source === "other" && !group.length) continue;
    push(`${SOURCE_LABEL[source]} · ${group.length}`, group.map((s) => `**${s.name}**${s.plugin ? ` · ${s.plugin.split("@")[0]}` : ""}: ${oneLine(s.description, 80)}`));
  }
  push(
    `Plugins · ${report.plugins.length}`,
    report.plugins.map((p) => `${p.loaded || (p.loaded === undefined && p.enabled && p.installed) ? "✅" : p.required ? "⚠️" : "▫️"} ${p.id}${p.required ? " (required)" : ""}${p.loaded ? "" : p.enabled && !p.installed ? " · not installed" : p.loaded === false && p.enabled ? " · not loaded" : !p.enabled && p.installed ? " · off" : ""}`),
  );
  const pages: EmbedPage[] = [];
  let current: EmbedPage = { title: "Skills", fields: [] };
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
  const footer = `${report.missing.length ? `Missing required plugins: ${report.missing.join(", ")}` : `${report.skills.length} skill(s)`} · ${report.from ? `as the last session loaded them, ${report.from.at.slice(0, 16).replace("T", " ")} UTC` : "read from disk, a guess"}`;
  return pages.map((p, i) => ({ ...p, footer: pages.length > 1 ? `${footer} · page ${i + 1} of ${pages.length}` : footer }));
}

/** Is `dir` a folder? (for callers that pass optional paths) */
export function isDir(dir: string | undefined): dir is string {
  return Boolean(dir && existsSync(dir) && statSync(dir).isDirectory());
}
