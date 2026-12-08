---
description: Skills work in supervised sessions as in a plain claude, with no wider powers. The default program lists name no read-only program (#279), and skillBash follows the Skill tool's PreToolUse hook because Claude Code never sends the Skill tool through canUseTool (#263).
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
a skill runs names the skill and `skillBash`, both to the agent and in #alerts.
