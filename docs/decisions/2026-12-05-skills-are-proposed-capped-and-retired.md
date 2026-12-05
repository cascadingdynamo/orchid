---
description: Self-written skills are orchid-<name>, proposed on Discord, capped per project, and retired when unused.
topic: skill management
status: active
areas: operations
---
# 2026-12-05: Skills: proposed, capped, retired

Marc worried about skill creep and values installed skills such as Superpowers. So agents may only add project know-how, named orchid-<name> so it never shadows an installed skill; must extend an existing one unless they say why none fits; and the owner approves each on Discord. A project keeps at most `skills.cap` (10). The hook counts Skill tool calls, so unused skills (30 days) get a retire question; Marc especially wanted retiring.

What Claude Code allows, checked 2026-12-05 (code.claude.com/docs/en/skills, /hooks, the Agent SDK pages): skills are files; the Skill tool fires PreToolUse (a typed `/name` does not, so it is not counted); `skillOverrides` turns one skill off but not plugin skills; `enabledPlugins` turns a plugin off; there is no API to register skills. Retiring archives a project skill and its residue (its usual output folders, files written while it was in use, settings naming it) and turns a plugin off for the project; mentions in docs become a cleanup task. Nothing is deleted.
