---
description: Fixes from the first real-machine test. The first local run (report on PR 1) found the supervised orchestrator blocked on every command, because Claude Code ignores a project's permission...
topic: fixes first real-machine test
status: active
---
# 2026-12-04: Fixes from the first real-machine test

The first local run (report on PR 1) found the supervised orchestrator blocked on every
command, because Claude Code ignores a project's permission rules until the folder has
been trusted interactively, and an SDK session cannot show a prompt.

- **Orchid answers permission requests itself** through the SDK's `canUseTool`
  (`src/supervisor/permissions.ts`). The orchestrator may run Orchid and `git`; workers
  may run the programs in `workerBash` (git, npm, node, pytest and similar); both may
  read and edit (the PreToolUse hook still keeps the orchestrator out of source files);
  only the orchestrator may spawn subagents. A Bash command is allowed only when it is a
  single plain command: pipes, `&&`, `;`, redirects and substitution outside quotes are
  refused, so an allowed program cannot smuggle in another. `orchestratorBash`,
  `workerBash` and `allowedTools` in `orchid.config.json` widen this.
- **Every refusal is logged** (`permission.denied`, `guard.denied` events) and the first
  refusal of each kind per supervisor run is sent to #alerts, so a blocked orchestrator
  is visible instead of silently idle.
- **The configured command is used everywhere.** The prompt, the checkpoint request and
  the hook refusals say `hookCommand`, not a bare `orchid`. Supervised sessions also get
  `.orchid/bin/orchid`, a shim that runs `hookCommand`, at the front of PATH.
- **SessionEnd hook.** An unsupervised session that exits normally is recorded as
  `stop`, and one ended by `/clear` as `clear`, instead of being marked crashed later.
  Under the supervisor the hook does nothing, because the supervisor records its own
  sessions and the two would race.
- **`tokens_at_end` is recorded on stop** as well as on clear.
- **`.npmrc` sets `ignore-scripts=true`.** better-sqlite3 ships prebuilt binaries but npm
  still tried to compile it on a machine without a compiler. No dependency needs an
  install script (esbuild's is optional), and the suite passes with them skipped.
- **The node template creates a `package.json`** with `node --test`, so its worker rule
  "run npm test" works from the start.
- Fixed a race where the supervisor could deliver a message to a session that was stopped
  while it was checking context use.
