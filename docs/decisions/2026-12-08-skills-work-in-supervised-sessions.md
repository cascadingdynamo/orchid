---
description: Skills work in supervised sessions as in a plain claude, with no wider powers. The default program lists name no read-only program (#279).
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
