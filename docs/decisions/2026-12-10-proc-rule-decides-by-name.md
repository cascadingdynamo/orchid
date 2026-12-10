---
description: The read tools' /proc rule decides from names and the Glob pattern alone, before any glob is expanded or link followed, so a refusal's reason doesn't depend on the host; credentials still speak first, then /proc, then the glob cap (#447).
topic: proc process secret environ glob cap MATCH_CAP readToolProcessProblem processSecretPattern decidePermission reason order host-dependent flaky
status: active
areas: src/authority, src/supervisor
---
# 2026-12-10: The /proc rule decides by name, before the disk

## Why

#447: `Glob /proc/*/environ` was refused with "matches more than 512 entries" on a machine with
more than 512 processes, and with the /proc reason elsewhere. `Read /proc/<pid>/cwd/x` was refused as
"holds the owner's credentials" when the PID was a live process of the same user (real() refuses to
follow its cwd link, and the credential check counts a path it can't resolve as a hit), and with the
/proc reason otherwise. Every answer was a refusal; which rule spoke depended on what ran on the
machine, so a test of the reason failed on some hosts.

The same check missed patterns: `{/proc/self,/x}/environ`, `/pro[c]/self/environ`, `/pro?/1/environ`
and `Glob{path:"/etc", pattern:"../proc/self/environ"}` were allowed, because only the pattern's text
was matched against `/proc` (#353 item 1).

## Decision

- `readToolProcessProblem` (shared by the permission callback and the PreToolUse hook) judges Glob's
  pattern from its `path`, by each brace alternative, with `.` and `..` folded and globs read as wide as
  the expander reads them (`processSecretPattern`). It reads no folder.
- `decidePermission` asks it before anything else reads the disk. The order of reasons is: a credential
  hit, then /proc, then the glob or brace cap. When the /proc rule refuses the call, the credential check
  doesn't count a path it can't resolve as a hit (it is refused anyway).
- A Bash word whose name is a per-process link (`/proc/*/cwd`) is refused for the link before it is
  expanded.

Only reasons move and refusals are added; nothing refused before is allowed now. Guard:
test/authority/proc-identity-order.test.ts runs the checks with 600 extra process folders in /proc and
with this test's own live PID.
