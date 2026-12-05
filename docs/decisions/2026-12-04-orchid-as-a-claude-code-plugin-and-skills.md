---
description: Orchid as a Claude Code plugin, and skills. Checked against the Claude Code plugin docs (plugins reference, marketplaces, settings) on 2026-12-04: .claude-plugin/plugin.json needs only name;...
topic: claude code plugin skills
status: active
---
# 2026-12-04: Orchid as a Claude Code plugin, and skills

Checked against the Claude Code plugin docs (plugins reference, marketplaces, settings) on
2026-12-04: `.claude-plugin/plugin.json` needs only `name`; `hooks/hooks.json`, `skills/<name>/SKILL.md`
and `agents/*.md` sit at the plugin root; `${CLAUDE_PLUGIN_ROOT}` is the plugin's folder; a
marketplace lists plugins with relative sources; a project enables one with
`extraKnownMarketplaces` and `enabledPlugins` ("name@marketplace"), and each person still runs
`claude plugin install` once.

- **The plugin lives in this repository** (`plugin/`), and the repository is its marketplace
  (`.claude-plugin/marketplace.json`). It carries the hooks, five skills (plan, handoff,
  stream notes, bug by class, redo-better candidates) and three role subagents (implementer,
  reviewer with depth by risk, diagnoser).
- **Supervised sessions load it from the Orchid checkout** through the SDK's `plugins` option,
  so they always match the installed Orchid, and a plugin-only update reloads without a
  restart. Plain `claude` sessions get it from the marketplace once installed.
- **Hooks are not run twice.** Each plugin hook passes `--via plugin`, and stands down when the
  project's settings already run the same Orchid hook, or when the supervisor loaded its own
  copy of the plugin and this call comes from another copy. `orchid init` keeps writing hooks
  into settings.json by default, because a hook only in the plugin does nothing until each
  person installs the plugin, and the owner's other project decided to commit its hooks file. `--hooks plugin`
  moves them into the plugin only.
- **Plugin source.** `orchid init` registers the marketplace from GitHub
  (cascadingdynamo/orchid) in the committed settings. `--plugin-source local` registers this
  checkout instead, in settings.local.json, because an absolute path is one machine's.
- **Required plugins** (`requiredPlugins`, as "name@marketplace") are enabled by init, and
  `orchid skills` flags any that are not installed or not enabled. The TypeScript language
  server stays on for JavaScript and TypeScript projects.
- **Permissions for plugins' commands.** The doc suggested init allow the commands of plugins
  named in the config. Instead, `skillBash` covers what skills run, for every skill, because a
  plugin's commands cannot be read from its manifest.
- **`orchid skills` and `/orchid skills`** list every skill by source (Orchid, project, user,
  enabled plugins) with its description, and the plugins with their state. The list is read
  from disk (SKILL.md frontmatter, `~/.claude/plugins/installed_plugins.json`, the three
  settings files), so it is a close view of what a session loads, not Claude Code's own list.
  On Discord it is a compact embed, one field per source, paged when long.
