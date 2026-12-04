import { PLAN_TEMPLATE } from "./ledger/gates.js";
import { PR_TEMPLATE } from "./github/roadmap.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILE, DEFAULT_CONFIG, type OrchidConfig } from "./config.js";
import { HOOK_EVENTS, type HookName } from "./hooks/handlers.js";
import { TEMPLATES, type Template, type TemplateName } from "./templates.js";

export interface InitOptions {
  root: string;
  /** How hooks call Orchid, for example `orchid` or `node /abs/path/dist/cli/main.js`. */
  command?: string;
  template?: TemplateName;
  /** Rules files to point the orchestrator at, instead of the template's. */
  rules?: string[];
  /** Enable the TypeScript language server plugin (default: yes for JavaScript and TypeScript projects). */
  lsp?: boolean;
}

export interface InitReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  notes: string[];
}

/** Claude Code's TypeScript language server plugin, from the official marketplace. */
export const LSP_PLUGIN = "typescript-lsp@claude-plugins-official";

const MATCHERS: Partial<Record<HookName, string>> = {
  // Every tool: each call is a stream agent's heartbeat, and Bash needs the `orchid run` rule.
  "pre-tool-use": "*",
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
  return h.type === "command" && typeof h.command === "string" && / hook (session-start|session-end|pre-compact|post-compact|subagent-start|subagent-stop|pre-tool-use)\b/.test(h.command);
}

/**
 * Merge Orchid's hooks into a Claude Code settings object. Existing non-Orchid
 * hooks are kept; Orchid's own entries are replaced, so running init twice is safe.
 */
export function mergeHooks(settings: Record<string, unknown>, command: string): Record<string, unknown> {
  const hooks: HooksConfig = { ...((settings.hooks as HooksConfig | undefined) ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    const cleaned = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOrchidHandler(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (cleaned.length) hooks[event] = cleaned;
    else delete hooks[event];
  }
  for (const [name, event] of Object.entries(HOOK_EVENTS) as [HookName, string][]) {
    const group: MatcherGroup = { hooks: [{ type: "command", command: `${command} hook ${name}` }] };
    if (MATCHERS[name]) group.matcher = MATCHERS[name];
    hooks[event] = [...(hooks[event] ?? []), group];
  }
  return { ...settings, hooks };
}

function writeIfMissing(file: string, content: string, report: InitReport, root: string): void {
  const rel = path.relative(root, file);
  if (existsSync(file)) {
    report.unchanged.push(rel);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  report.created.push(rel);
}

/** Set up a repository for Orchid. Never overwrites a file the user already has, except to merge hooks. */
export function initProject(options: InitOptions): InitReport {
  const { root } = options;
  const report: InitReport = { created: [], updated: [], unchanged: [], notes: [] };
  const template: Template | undefined = (TEMPLATES as Record<string, Template>)[options.template ?? "default"];
  if (!template) throw new Error(`Unknown template "${options.template}". Choose one of: ${Object.keys(TEMPLATES).join(", ")}`);
  const command = options.command ?? DEFAULT_CONFIG.hookCommand;

  const config: OrchidConfig = {
    ...DEFAULT_CONFIG,
    ...template.config,
    hookCommand: command,
    rules: options.rules ?? template.config.rules ?? DEFAULT_CONFIG.rules,
  };
  writeIfMissing(path.join(root, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n", report, root);
  writeIfMissing(path.join(root, config.roadmap), template.roadmap, report, root);
  for (const [file, content] of Object.entries(template.files ?? {})) {
    writeIfMissing(path.join(root, file), content, report, root);
  }

  // Plans live next to the ledger, shared by every worktree (see docs/decisions.md, "Task gates").
  writeIfMissing(path.join(root, ".orchid", "plans", "TEMPLATE.md"), PLAN_TEMPLATE, report, root);

  // Pull requests link their issue, plan and decision (the pr_links gate checks the Closes line).
  writeIfMissing(path.join(root, ".github", "pull_request_template.md"), PR_TEMPLATE, report, root);

  // .gitignore: the ledger is local state, never committed.
  const gitignore = path.join(root, ".gitignore");
  const existing = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  if (!existing.split("\n").some((l) => l.trim() === ".orchid/" || l.trim() === ".orchid")) {
    writeFileSync(gitignore, existing + (existing && !existing.endsWith("\n") ? "\n" : "") + ".orchid/\n");
    (existing ? report.updated : report.created).push(".gitignore");
  } else {
    report.unchanged.push(".gitignore");
  }

  // .claude/settings.json: merge hooks, keep everything else.
  const settingsFile = path.join(root, ".claude", "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsFile)) {
    try {
      settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    } catch (err) {
      throw new Error(`.claude/settings.json is not valid JSON; fix it before running init: ${(err as Error).message}`);
    }
  }
  let merged = mergeHooks(settings, command);
  // TypeScript and JavaScript projects get the TypeScript language server plugin, so agents can
  // look up definitions and references before writing their own version of something.
  const usesTs = options.template === "node" || existsSync(path.join(root, "tsconfig.json")) || existsSync(path.join(root, "package.json"));
  if (usesTs && options.lsp !== false) {
    const plugins = { ...((merged.enabledPlugins as Record<string, boolean> | undefined) ?? {}) };
    if (!(LSP_PLUGIN in plugins)) {
      plugins[LSP_PLUGIN] = true;
      merged = { ...merged, enabledPlugins: plugins };
      report.notes.push(`Enabled the ${LSP_PLUGIN} plugin. It needs the language server on PATH: npm install -g typescript-language-server typescript`);
    }
  }
  const before = JSON.stringify(settings);
  if (JSON.stringify(merged) !== before) {
    mkdirSync(path.dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify(merged, null, 2) + "\n");
    (before === "{}" ? report.created : report.updated).push(".claude/settings.json");
  } else {
    report.unchanged.push(".claude/settings.json");
  }
  return report;
}
