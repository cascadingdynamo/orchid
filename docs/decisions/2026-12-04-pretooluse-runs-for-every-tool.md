---
description: PreToolUse runs for every tool. orchid init registered PreToolUse only for edit and spawn tools, so in a real session the hook never saw Bash (the orchid run rule for unwrapped...
topic: pretooluse runs every tool
status: active
---
# 2026-12-04: PreToolUse runs for every tool

- `orchid init` registered PreToolUse only for edit and spawn tools, so in a real session
  the hook never saw Bash (the `orchid run` rule for unwrapped tests) or Read and Grep (the
  stall heartbeat, which a reading or test-running agent needs most). The matcher is now
  `*`. Each tool call starts one short `orchid hook` process. Run `orchid init` again in an
  existing project to update its settings; Orchid's own hook entries are replaced.
