---
description: Safe live updates. Design doc, "Live updates".
topic: safe live updates
status: active
---
# 2026-12-04: Safe live updates

Design doc, "Live updates". Checked against Agent SDK 0.3.336 (`reloadPlugins` with
`refuseIfBusy` and `holdOnCacheImpact`, `settingSources`, `plugins`, the init message's
`claude_code_version`) and the Claude Code docs on plugins and settings (settings and hooks are
reloaded when their files change; plugin changes need `/reload-plugins` or a new session;
`claude --version` prints "2.1.211 (Claude Code)").

The doc left six questions open. The defaults chosen, each configurable:

- **When to restart: at a task boundary**, meaning no orchestrator turn running and no worker
  queued, running or blocked. Workers are subagents of the orchestrator's session, so a
  restart any sooner kills them mid-task. The daemon checks every 30 seconds and says once in
  #alerts what it is waiting for.
- **How it restarts: a keeper.** `orchid supervise` now runs the daemon as a child process.
  When an update is due, the daemon checkpoints the orchestrator (an automatic checkpoint if
  it does not write one), stops, and exits with code 75. The keeper then fast-forwards the
  checkout, runs `npm install` and `npm run build`, smoke tests `orchid --version`, and starts
  the new version. `--no-keeper` runs the old single-process way.
- **Rollback: automatic.** A failed build or smoke test resets the checkout to the old commit
  (`git reset --keep`) and rebuilds. A new version that exits with an error within 2 minutes
  of starting is rolled back in the same way. Ledgers it migrated meanwhile are restored from
  their backups.
- **Schema changes wait for the owner.** An update that touches `src/ledger/schema.ts` needs
  `orchid update --allow-migration`. Every migration of an existing ledger now backs it up
  first to `.orchid/backups/orchid-v<old>-<time>.db`, because a migration cannot be undone in
  place.
- **How Orchid learns of an update: the owner runs `orchid update`.** It fetches, says what
  would change (`--check`), and then applies the update now, or hands it to the running
  supervisor. Nothing polls git on a timer, because an unattended update is not what this is
  for.
- **Plugin updates reload when idle.** An update that changes only `plugin/` or docs needs
  no build and no restart. Each supervised session loads Orchid's plugin from the checkout,
  and the supervisor reloads it once the session is idle (`refuseIfBusy`). A reload that
  would change the tool list, and so cost the prompt cache, is held until the next clear
  (`updates.pluginReload`: `idle`, `idle-force` or `next-session`).
- **Claude Code CLI updates roll forward.** Each session logs the version it runs on, and
  #alerts says when it changes. New sessions use whatever `claude` is installed, and running
  ones keep theirs. `claudeCode.minVersion` or `claudeCode.pinVersion` stops the supervisor
  before it starts a session on another version.

Supervised sessions now pass `settingSources: ["user", "project", "local"]` explicitly. The SDK
loads all three when the option is omitted today, but saying so keeps the user's and the
project's skills, plugins, MCP servers and CLAUDE.md loading if that default changes. The
permission handler allows the Skill tool (and ToolSearch and MCP resource reads). While a
session is using a skill, `skillBash` adds the programs skills commonly run, and a refusal
inside a skill names the skill in #alerts and the ledger.
