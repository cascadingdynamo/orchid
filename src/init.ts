import { repoRelative } from "./git/worktrees.js";
import type { ReleaseConfig } from "./release/config.js";
import { writeProtected } from "./authority/protected-write.js";
import { PLAN_TEMPLATE } from "./ledger/gates.js";
import { PR_TEMPLATE } from "./github/roadmap.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILE, DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "./config.js";
import { HOOK_EVENTS, type HookName } from "./hooks/handlers.js";
import { TEMPLATES, type Template, type TemplateName } from "./templates.js";
import { ORCHID_PLUGIN } from "./plugin/plugin.js";
import { orchidRoot } from "./update/update.js";
import { setupFromLockfile } from "./setup/lockfile.js";
import { applyClaudeAttribution, type AttributionConfig } from "./attribution/attribution.js";
import { GIT_LINE, rewriteText } from "./text/lines.js";

/**
 * Whether a .gitignore's text ignores Orchid's folder, read the way git reads it: lines split at LF
 * (a CR right before it dropped, a lone CR kept inside the line) and trailing spaces trimmed.
 */
export function ignoresOrchid(gitignore: string): boolean {
  return gitignore.split(GIT_LINE).some((l) => /^\/?\.orchid\/?$/.test(l.replace(/[ \t]+$/, "")));
}

export interface InitOptions {
  root: string;
  /** How hooks call Orchid, for example `orchid` or `node /abs/path/dist/cli/main.js`. */
  command?: string;
  template?: TemplateName;
  /** Rules files to point the orchestrator at, instead of the template's. */
  rules?: string[];
  /** Enable the TypeScript language server plugin (default: yes for JavaScript and TypeScript projects). */
  lsp?: boolean;
  /**
   * Where Orchid's hooks live: "settings" (entries in .claude/settings.json, the default) or
   * "plugin" (only in Orchid's plugin; init removes the settings entries).
   */
  hooks?: "settings" | "plugin";
  /** Enable Orchid's own Claude Code plugin (skills, role subagents). Default true. */
  plugin?: boolean;
  /**
   * Where Claude Code finds Orchid's plugin: "github" (cascadingdynamo/orchid, written to the
   * committed settings.json) or "local" (this Orchid checkout, written to settings.local.json).
   */
  pluginSource?: "github" | "local";
  /** The Orchid checkout, for pluginSource "local". */
  orchidRoot?: string;
  /** The attribution switches for a new config (setup asks); an existing config keeps its own. */
  attribution?: AttributionConfig;
}

export interface InitReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  notes: string[];
}

/** Claude Code's TypeScript language server plugin, from the official marketplace. */
export const LSP_PLUGIN = "typescript-lsp@claude-plugins-official";
export const ORCHID_REPO = "cascadingdynamo/orchid";

const MATCHERS: Partial<Record<HookName, string>> = {
  // Every tool: each call is a stream agent's heartbeat, and Bash needs the `orchid run` rule.
  "pre-tool-use": "*",
  // Read: it is how agents open pictures (look checks save files that agents then Read). The
  // owner's replies ride on pre-tool-use, which already runs for every tool. The edit tools have
  // their own group (MORE_GROUPS).
  "post-tool-use": "Read",
};

/**
 * Further matcher groups, each starting its hook for every call it matches. post-tool-use for the
 * edit tools: the check after an edit of a protected file (src/authority/after-edit.ts). No `if`
 * rule: a path rule matches the name as written, and a link or another spelling of ROADMAP.md
 * would slip past it.
 */
export const MORE_GROUPS: Partial<Record<HookName, string[]>> = {
  "post-tool-use": ["Edit|Write|MultiEdit|NotebookEdit"],
};

/** Picture file endings the post-tool-use hook looks at (src/ledger/agent-images.ts). */
// Lower case only: Claude Code matches `if` rules without regard to case, so PNG matches too, and a second rule would start a second hook.
const PICTURES = ["png", "jpg", "jpeg", "gif", "webp"];

/**
 * Claude Code's `if` rules (permission rule syntax, one rule per handler) that keep a hook's
 * process from starting at all when they do not match: Node would start for every file read
 * otherwise. `//**` anchors at the filesystem root, so worktrees beside the project match too,
 * and Claude Code matches Windows paths in the same POSIX form. Exported for the plugin's copy.
 */
export const HOOK_CONDITIONS: Partial<Record<HookName, string[]>> = {
  "post-tool-use": PICTURES.map((e) => `Read(//**/*.${e})`),
};

interface HookHandler {
  type: string;
  command?: string;
  [key: string]: unknown;
}
interface MatcherGroup {
  matcher?: string;
  hooks: HookHandler[];
}
type HooksConfig = Record<string, MatcherGroup[]>;

function isOrchidHandler(h: HookHandler): boolean {
  return h.type === "command" && typeof h.command === "string" && / hook (session-start|session-end|pre-compact|post-compact|subagent-start|subagent-stop|pre-tool-use|post-tool-use)\b/.test(h.command);
}

/**
 * Merge Orchid's hooks into a Claude Code settings object. Existing non-Orchid
 * hooks are kept; Orchid's own entries are replaced, so running init twice is safe.
 */
export function mergeHooks(settings: Record<string, unknown>, command: string, add = true): Record<string, unknown> {
  const hooks: HooksConfig = { ...((settings.hooks as HooksConfig | undefined) ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    const cleaned = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOrchidHandler(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (cleaned.length) hooks[event] = cleaned;
    else delete hooks[event];
  }
  for (const [name, event] of Object.entries(HOOK_EVENTS) as [HookName, string][]) {
    if (!add) break;
    const handler = { type: "command", command: `${command} hook ${name}` };
    const conditions = HOOK_CONDITIONS[name];
    const group: MatcherGroup = { hooks: conditions ? conditions.map((c) => ({ ...handler, if: c })) : [handler] };
    if (MATCHERS[name]) group.matcher = MATCHERS[name];
    const more = (MORE_GROUPS[name] ?? []).map((matcher) => ({ matcher, hooks: [handler] }));
    hooks[event] = [...(hooks[event] ?? []), group, ...more];
  }
  const out: Record<string, unknown> = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete out.hooks;
  return out;
}

/** Turn plugins on in a settings object, and register Orchid's marketplace when `marketplace` is given. */
export function enablePlugins(settings: Record<string, unknown>, plugins: string[], marketplace?: Record<string, unknown>): { settings: Record<string, unknown>; added: string[] } {
  const enabled = { ...((settings.enabledPlugins as Record<string, boolean> | undefined) ?? {}) };
  const added = plugins.filter((p) => !(p in enabled));
  for (const p of added) enabled[p] = true;
  let out: Record<string, unknown> = added.length ? { ...settings, enabledPlugins: enabled } : settings;
  if (marketplace) {
    const known = { ...((settings.extraKnownMarketplaces as Record<string, unknown> | undefined) ?? {}) };
    if (JSON.stringify(known.orchid) !== JSON.stringify(marketplace)) out = { ...out, extraKnownMarketplaces: { ...known, orchid: marketplace } };
  }
  return { settings: out, added };
}

function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`.claude/${path.basename(file)} is not valid JSON; fix it before running init: ${(err as Error).message}`);
  }
}

function writeSettings(root: string, file: string, before: Record<string, unknown>, after: Record<string, unknown>, report: InitReport): void {
  const rel = repoRelative(root, file);
  if (JSON.stringify(after) === JSON.stringify(before)) {
    report.unchanged.push(rel);
    return;
  }
  writeProtected(file, JSON.stringify(after, null, 2) + "\n");
  (JSON.stringify(before) === "{}" ? report.created : report.updated).push(rel);
}

function writeIfMissing(file: string, content: string, report: InitReport, root: string, write: (file: string, text: string) => void = writeFileSync): void {
  const rel = repoRelative(root, file);
  if (existsSync(file)) {
    report.unchanged.push(rel);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  write(file, content);
  report.created.push(rel);
}

/** Set up a repository for Orchid. Overwrites nothing: .gitignore and Claude settings are merged into, an existing config is kept. */
export function initProject(options: InitOptions): InitReport {
  const { root } = options;
  const report: InitReport = { created: [], updated: [], unchanged: [], notes: [] };
  const template: Template | undefined = (TEMPLATES as Record<string, Template>)[options.template ?? "default"];
  if (!template) throw new Error(`Unknown template "${options.template}". Choose one of: ${Object.keys(TEMPLATES).join(", ")}`);
  const command = options.command ?? DEFAULT_CONFIG.hookCommand;

  // The release block is written short (a preset and the template's overrides); the rest comes from the preset.
  const { release: _release, ...defaults } = DEFAULT_CONFIG;
  const config: Omit<OrchidConfig, "release"> & { release: Partial<ReleaseConfig> } = {
    ...defaults,
    ...template.config,
    release: template.config.release ?? { preset: "semver" },
    hookCommand: command,
    rules: options.rules ?? template.config.rules ?? DEFAULT_CONFIG.rules,
    worktreeSetup: template.config.worktreeSetup ?? setupFromLockfile(root),
    attribution: options.attribution ?? defaults.attribution,
  };
  writeIfMissing(path.join(root, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n", report, root, writeProtected);
  writeIfMissing(path.join(root, config.roadmap), template.roadmap, report, root);
  for (const [file, content] of Object.entries(template.files ?? {})) {
    writeIfMissing(path.join(root, file), content, report, root);
  }

  // Plans live next to the ledger, shared by every worktree (see docs/decisions/, "Task gates").
  writeIfMissing(path.join(root, ".orchid", "plans", "TEMPLATE.md"), PLAN_TEMPLATE, report, root);

  // Pull requests link their issue, plan and decision (the pr_links gate checks the Closes line).
  writeIfMissing(path.join(root, ".github", "pull_request_template.md"), PR_TEMPLATE, report, root);

  // .gitignore: the ledger is local state, never committed.
  const gitignore = path.join(root, ".gitignore");
  // Read as git reads it: a lone CR is inside a line, not a break, so a pattern after one is not seen by git either.
  const existing = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  if (!ignoresOrchid(existing)) {
    rewriteText(gitignore, (t) => t + (t && !t.endsWith("\n") ? "\n" : "") + ".orchid/\n", { missing: "" });
    // A file with only lone CRs (an old Mac file) is one line to git: give the pattern a line of its own.
    if (!ignoresOrchid(readFileSync(gitignore, "utf8"))) appendFileSync(gitignore, "\n.orchid/\n");
    (existing ? report.updated : report.created).push(".gitignore");
  } else {
    report.unchanged.push(".gitignore");
  }

  // .claude/settings.json: hooks, Orchid's plugin and the required plugins; everything else is kept.
  const settingsFile = path.join(root, ".claude", "settings.json");
  const settings = readSettings(settingsFile);
  const hooksVia = options.hooks ?? "settings";
  let merged = mergeHooks(settings, command, hooksVia === "settings");
  // TypeScript and JavaScript projects get the TypeScript language server plugin, so agents can
  // look up definitions and references before writing their own version of something.
  const usesTs = options.template === "node" || existsSync(path.join(root, "tsconfig.json")) || existsSync(path.join(root, "package.json"));
  // The project's own config wins once it exists (init never overwrites it).
  const effective = existsSync(path.join(root, CONFIG_FILE)) ? loadConfig(root) : config;
  const required = [...(effective.requiredPlugins ?? [])];
  // Claude Code reads its credit lines from its own `attribution` setting; it follows attribution.claude.
  merged = applyClaudeAttribution(merged, effective.attribution);
  if (usesTs && options.lsp !== false && !required.includes(LSP_PLUGIN)) required.push(LSP_PLUGIN);
  const r = enablePlugins(merged, required);
  merged = r.settings;
  if (r.added.includes(LSP_PLUGIN)) report.notes.push(`Enabled the ${LSP_PLUGIN} plugin. It needs the language server on PATH: npm install -g typescript-language-server typescript`);
  for (const p of r.added.filter((p) => p !== LSP_PLUGIN)) report.notes.push(`Enabled the required plugin ${p}.`);

  // Orchid's own plugin: its skills and role subagents in every session (supervised sessions
  // load it from the Orchid checkout regardless). Its hooks stand down while settings.json has them.
  const localFile = path.join(root, ".claude", "settings.local.json");
  const local = readSettings(localFile);
  let localMerged = local;
  if (options.plugin !== false) {
    if ((options.pluginSource ?? "github") === "github") {
      merged = enablePlugins(merged, [ORCHID_PLUGIN], { source: { source: "github", repo: ORCHID_REPO } }).settings;
    } else {
      const dir = options.orchidRoot ?? orchidRoot();
      localMerged = enablePlugins(local, [ORCHID_PLUGIN], { source: { source: "directory", path: dir } }).settings;
    }
    report.notes.push(
      `Orchid's plugin (skills and role subagents) is enabled as ${ORCHID_PLUGIN}. Each person installs it once in this folder: claude plugin install ${ORCHID_PLUGIN} --scope project` +
        (hooksVia === "plugin" ? ". Orchid's hooks now come only from the plugin, so install it before starting Claude Code here." : "."),
    );
  }
  writeSettings(root, settingsFile, settings, merged, report);
  if (localMerged !== local) writeSettings(root, localFile, local, localMerged, report);
  return report;
}
