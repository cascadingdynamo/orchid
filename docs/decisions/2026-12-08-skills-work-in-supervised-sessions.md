---
description: Skills work in supervised sessions as in a plain claude, with no wider powers. The default program lists name no read-only program (#279), and skillBash follows the Skill tool's PreToolUse hook because Claude Code never sends the Skill tool through canUseTool (#263). The sandbox shows ~/.claude/skills and loaded plugins' code folders read-only, and says when it hid a path (#264). orchid skills shows what the last session really loaded (#266). The daily retire check offers only skills Orchid made with the owner's approval, once each, recommending keep (#269).
topic: skills skillBash workerBash read-only programs sandbox plugins compatibility
status: active
areas: src/config.ts, src/supervisor, src/authority/sandbox.ts, src/skills
---
# 2026-12-08: Skills work in supervised sessions, with no wider powers

The owner made basic compatibility with installed Claude Code skills a v1 requirement. Each fix below
keeps the security boundaries as strict as before.

## Read-only programs stay out of the program lists (#279)

A program in `skillBash`, `workerBash` or `orchestratorBash` runs with any arguments. Listing a
read-only program (`ls`, `cat`, `grep`, `find`, `jq`...) adds nothing, because every agent already
runs those with safe arguments. It only drops the argument check that keeps them read-only, so
`find -exec` and `find -delete` passed while a skill ran. The defaults now name none of them:
`skillBash` is node, npx, python3 and python, and `workerBash` lost `ls` and `cat`. An owner who
adds one to their own config still widens its arguments, as before.

## skillBash follows the Skill tool's PreToolUse hook (#263)

The supervisor learned which skill was running only inside `canUseTool`. Claude Code 2.1.339 allows
the Skill tool itself and never calls `canUseTool` for it, so `skillBash` never applied. Checked
against the SDK 0.3.336 types (`hooks` takes in-process callbacks per `HookEvent`, and
`PreToolUseHookInput` carries `tool_name`, `tool_input` and the subagent's `agent_id`) and a real
probe, where PreToolUse logged the Skill call and `canUseTool` did not. Sessions now get an
in-process PreToolUse hook with the matcher `Skill`. It only records the skill and never decides.
The `canUseTool` path stays as a fallback.

The skill's reach is narrower too. The orchestrator's skill ends with its turn. A worker's skill
keeps the 10-minute window, because a worker can outlive the turn that started it. A refusal while
a skill runs names the skill, both to the agent and in #alerts, and names `skillBash` only when the
skill gets it. Review of #296 narrowed it once more: `skillBash` applies only while a skill that
bundles code runs (a `scripts/` or `bin/` folder, or a script or executable file beside SKILL.md).
A skill of instructions alone keeps the role's list. A skill whose folder Orchid cannot find, such
as Claude Code's own, keeps `skillBash` as before, because refusing it would break a skill Orchid
cannot see. Active skills are forgotten when a new session starts.

## Skill and plugin folders are readable in the sandbox (#264)

The sandbox hid all of `~/.claude`. Claude Code reads SKILL.md outside the sandbox, so a user or
plugin skill loaded, but its bundled script failed with "No such file". The agent then reported the
plugin as not installed. The plan now shows, read-only, `~/.claude/skills` and the folder of each
plugin the session loads. Those come from the enabled plugins in installed_plugins.json, resolved on
each plan, and the plugin paths the session's init message reports.

A plugin folder counts only when it lies strictly inside `plugins/cache`, `plugins/marketplaces` or
`plugins/synced`. It is judged where it really leads, because the sandbox binds a link's target. So
no entry can show `~/.claude/projects`, `.credentials.json`, `~/.claude.json`, `plugins/data` (plugins'
own stored data) or anything outside. A `~/.claude/skills` that is a link elsewhere is not shown.
Nothing new is writable.

When a sandboxed command fails with "No such file" on a path that a denied folder covers and no
allowed read does, an in-process PostToolUse/PostToolUseFailure hook adds a note to the agent's
context. It says the file may exist and the sandbox hid it. The ledger gets `sandbox.hidden_read`.
Review of #296 (owner rule #285: no avoidable alerts) narrowed this. The note goes only to hits in
`~/.claude`, where skills' scripts live. #alerts hears only of a hit in `credentialPaths()`, once
per credential folder, keyed in the ledger (`sandbox.hidden_read.alerted:<folder>`) so a restart
does not post it again. Other hidden paths are only recorded. The path is taken from the failing
error line when it names one, and only otherwise from the command, with redirect targets left
out, so an unrelated failure is not blamed on a hidden path the command wrote to. scripts/skills-real-run.ts checks this for
real (Claude Code 2.1.336): a project, a user and a plugin skill each run their python3 script under
the sandbox through `skillBash`, while `~/.claude/projects` and the plugin list stay hidden.

## The skills list is the session's own (#266)

`orchid skills` read the disk: one level of `~/.claude/skills` and the plugins named in the
settings' `enabledPlugins`. On the owner's machine it found 8 skills, while a session's init message
listed 130 skills and 26 plugins. It also listed a skill that `skillOverrides` turned off, and ignored
`CLAUDE_CONFIG_DIR`. This supersedes the "read from disk" part of the 2026-12-04 plugin decision.

Each session's init message (SDK 0.3.336 `SDKSystemMessage`: `skills`, `plugins` with paths,
`mcp_servers` with status, and `plugin_errors`, which the issue called plugin warnings) is now saved
in the ledger (`session.loaded`). Only names, paths, statuses and cleaned error text are kept, never a
server's config. Claude Code sends init at each turn, so the save happens only on a change.
`orchid skills` and `/orchid skills` show that list, matched to SKILL.md files for descriptions.
Skills Orchid finds no file for, such as Claude Code's own, go under "Other". With no session yet,
the disk read is marked as a guess and leaves out skills that `skillOverrides` turns off.

MCP servers with status `failed` and plugin errors are a lasting condition, so they post nothing
to #alerts (#285, review of #296). `orchid doctor` gives each its own line, and the ledger records
a `session.load_problems` event when the set changes (`session.loaded.told`). The set is keyed on
sorted `name:status` and `plugin:type` only, never on message text, so a reworded error is not a
change. The dashboard has no warnings place for them, so none was added. `needs-auth`
is left out: claude.ai connectors sit in that state routinely. The plugin paths also feed the
sandbox's readable plugin folders (#264). The orchestrator prompt no longer sends agents to
`orchid skills`: their Skill tool already lists exactly what loaded.

## The daily retire check offers only the skills Orchid made (#269)

Approved by the owner on 2026-12-08, with the rule "Orchid manages the skills it creates and
respects the skills it inherits". The daily `skillRetire` check asked to retire any project skill
or enabled plugin with no Skill calls for 30 days. Call counts miss the owner's own `/name` (#11),
treat frequency as usefulness, and put the owner's plugins up for retirement.

- **Only Orchid-managed skills.** A skill counts as Orchid's when the ledger shows it was added by
  `applyProposals` from its own new-skill proposal (status `added`, no `--extends`), and the
  `skill.added` event names that proposal's question. The owner's approval is checked there
  (`consumeAnswer`). The `orchid-` prefix alone proves nothing. Plugins, user skills, hand-written
  project skills and Orchid's bundled skills are never offered. No separate registry was added: the
  proposal records are enough. A skill from before proposals existed has no record, so it is
  treated as the owner's.
- **Evidence, not counts.** The skill is offered only when there is no Skill call, no file written
  under it, and no update within the window. The question gives the skill's purpose, the calls and
  writes Orchid saw, up to three `orchid recall` hits about it, and what Orchid cannot see (a typed
  `/name`, #11). It never calls the skill unused. It recommends keeping it, because inactivity alone
  is no case for archiving. A confirm question needs a recommendation, and approve would claim
  that case.
- **Never a plugin.** Orchid's check asks `requestRetire` for the skill only, so a plugin that
  shares a managed skill's name is never turned off.
- **Never repeated.** Asked once per skill, whatever the answer. A "no" is the recorded decision,
  and time passing is not new evidence. Approval and archiving are unchanged: `requestArchive`
  only gained an optional recommendation.
