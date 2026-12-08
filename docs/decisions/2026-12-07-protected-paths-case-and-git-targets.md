---
description: Protected paths are judged in their on-disk letter case, settled once in the one resolver (real-path.ts); git pointed into a protected place (-C, --git-dir, --work-tree, cd X && git) counts as a write there and is refused before it runs, because native Windows has no OS sandbox until #106 (#131).
topic: protected paths letter case git target directory backup repo
status: active
areas: src/authority
---
# 2026-12-07: Protected paths: letter case, and git aimed into them

The adversarial review of #117 found two holes, both reproduced with `decidePermission` (#131).

## Letter case

`real()` kept the case as typed, and every protected-path rule compares names exactly. On macOS
and Windows `.ORCHID/backup.git/x` is the real backup repo, but it matched no rule; the ledger and
`.git` had the same hole. The resolver now gives each existing component its on-disk name
(`realpathSync.native` of that entry, last component only, as the walk has settled the rest), so
every caller and every rule sees one spelling. No rule compares case-insensitively.

Limit: components that do not exist yet keep the case as written. A protected file that does not
exist yet (the ledger before its first open) is still covered by the rule for its folder.

## Git into a protected place

With the default `orchestratorBash: ["git"]`, `git -C .orchid/backup.git update-ref ...`,
`git --git-dir=.orchid/backup.git ...` and `cd .orchid/backup.git && git ...` passed. Where the
OS sandbox runs it refuses them; native Windows has none until #106, and restricted mode only
asked the owner. Now exactly three targets are judged, each as a file written directly in it,
against the same protected list, with or without the sandbox: the directory git works in (`-C`, or
a `cd` before git), the repository `--git-dir` names, and `--work-tree`. A checkout's own `.git`
named as `--git-dir` is git's default and passes. Other ways git can write into a protected place
(output-path options, local push targets, `core.worktree`, planted repositories, new variant-case
`.git` folders) are not covered here; they are tracked in #164.

Rule 3 of [Mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md) prefers a
boundary to parsing. This adds no parser: the command walker already reads `cd`, and the git check
already reads `-C`, `--git-dir` and `--work-tree` to keep workers in their worktree. The boundary
that would replace it (#106's per-worker sandbox) does not exist on native Windows yet; when it
does, this check is a candidate to retire there. `git clone`/`git init` into a protected folder
are not covered either; the sandbox and restricted mode's asking still apply.
