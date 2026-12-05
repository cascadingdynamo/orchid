---
description: A stream's shell commands can run in Docker or on an SSH host; the agent and its edits stay here.
topic: sandboxed streams
status: active
areas: operations
---
# 2026-12-05: Sandboxed streams

From the Hermes Agent comparison (its terminal backends); approved by Marc. Workers are Claude Code subagents of the orchestrator, so the agent cannot move into a container; its commands can. The PreToolUse hook rewrites a sandboxed stream's Bash commands with `updatedInput` (checked 2026-12-05 against code.claude.com/docs/en/hooks: `updatedInput` under `hookSpecificOutput` replaces the tool's input), and `orchid run` wraps its child command, so evidence still lands in the ledger. Docker mounts the worktree and repository at the same paths, so edits made here are what commands see. SSH copies with rsync both ways, never with `--delete` (Orchid deletes nothing), and keeps git local. Off unless the project defines `sandboxes`.
