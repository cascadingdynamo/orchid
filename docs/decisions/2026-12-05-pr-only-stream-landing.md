---
description: Read before changing how streams reach main through PRs (orchid stream pr, stream merge) or adding a forge adapter for pull requests (PullRequests).
topic: pr-only stream landing pull requests
status: active
---
# 2026-12-05: PR-only stream landing (issue #45)

The decision itself is ADR #54 on GitHub (how `orchid stream pr` and `orchid stream merge`
work), amended by ADR #57 (what counts as landed, and releases) and ADR #72 (the main-landing
hook is a guardrail that fails closed). The user guide is docs/guide/merging.md. This note
records the one extension point the change added.

## PullRequests

`PullRequests` (src/forge/pulls.ts) is the forge's pull or merge requests, reached through
`Forge.pulls()`. It exists so that landing a stream (find or open the PR, update its body,
merge it pinned to a head sha, read the required checks) is written once in
src/streams/merge.ts for every host, and so tests run against `FakePullRequests` with no
network, gh, glab or tea. Agents never call a forge CLI; Orchid does, through this interface.

To add a forge: write a class that implements `PullRequests` next to the host's other
adapters, mapping the host's REST calls through its CLI's `api` passthrough and a `CliRunner`
(as `GhPullRequests`, `GlabPullRequests` and `TeaPullRequests` do). Map the host's states to
`open`/`closed` plus `merged`, and return the head sha so merges can be pinned. `merge` passes
that sha to the host, so the host refuses the merge if the head moved. `requiredChecks` returns `undefined` when the host has no readable
branch protection, so `merge.requiredChecks` stands in. Return it from `pulls()` in
`makeForge`, and test it through a fake `CliRunner` that checks the exact arguments.
