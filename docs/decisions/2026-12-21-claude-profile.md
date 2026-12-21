---
description: All readers of the active Claude Code profile share one path, including the sandbox.
topic: Claude Code profile paths plugins and skills
areas: src/setup, src/skills, src/authority/sandbox.ts, src/models/subagent.ts
status: active
---
# 2026-12-21 – Read the same Claude Code profile throughout Orchid

Setup ran Claude Code with the owner's profile, but doctor and the sandbox still looked
under the default home directory (#542). The [Claude Code environment reference](https://code.claude.com/docs/en/env-vars)
confirms that `CLAUDE_CONFIG_DIR` moves plugins, settings and session history together.

Use `claudeConfigDir(env, home)` for that directory. Project settings stay relative to the
checkout. Keep both the default and active profiles hidden from commands, with only the
active profile's shell snapshots, skills and eligible plugin code visible under the existing
rules. The default location can still contain a different account's history.
