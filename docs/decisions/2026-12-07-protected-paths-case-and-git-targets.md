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

Update (#164): a `.git` folder that does not exist yet, or was created as `.GIT`, kept its typed
case, and git on macOS and Windows treats it as `.git`. The protected list now compares names as
the file system does, in one place (`foldName` in paths.ts): case-folded on macOS and Windows, and
on Windows with trailing dots and spaces and an NTFS stream suffix (`::$INDEX_ALLOCATION`)
dropped. Linux compares exactly, as git does there.

## Git into a protected place

With the default `orchestratorBash: ["git"]`, `git -C .orchid/backup.git update-ref ...`,
`git --git-dir=.orchid/backup.git ...` and `cd .orchid/backup.git && git ...` passed. Where the
OS sandbox runs it refuses them; native Windows has none until #106, and restricted mode only
asked the owner. Now exactly three targets are judged, each as a file written directly in it,
against the same protected list, with or without the sandbox: the directory git works in (`-C`, or
a `cd` before git), the repository `--git-dir` names, and `--work-tree`. A checkout's own `.git`
named as `--git-dir` is git's default and passes.

Rule 3 of [Mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md) prefers a
boundary to parsing. This adds no parser: the command walker already reads `cd`, and the git check
already reads `-C`, `--git-dir` and `--work-tree` to keep workers in their worktree. The boundary
that would replace it (#106's per-worker sandbox) does not exist on native Windows yet; when it
does, this check is a candidate to retire there. #164's additions are read in the same loop over
git's options and words (no second reader).

## What the git check covers (#164)

All in the one git check (`gitProblem` in src/authority/bash.ts), with the option reader it
already had; each is judged against the same protected list, refused in every mode:

- Where git works: `-C`, a `cd` before git, `--git-dir`, `--work-tree`, and `core.worktree`
  through `-c` or `git config` (absolute only: a relative one is read from a repository folder the
  check does not look up, so it is refused). `GIT_*` variables were already refused.
- Paths git writes because the command names them: `--output`, `--output-directory`,
  `--export-marks`, `--separate-git-dir`, `--object-dir`, `--config-file`, `checkout-index
  --prefix` (joined with each path), `-o` on archive, index-pack, format-patch, bugreport,
  diagnose and mailsplit (elsewhere `-o` means --origin, --push-option or --only), `bundle create
  <file>`, `merge-file <current>` and `pack-objects <base>` (not with `--stdout`/`-p`), `index-pack
  <pack>`, `mailinfo <msg> <patch>`, and the folder of `init`, `clone <src> <dir>` and `worktree
  add|move`. Taken from git's documentation of 2.55.
- A local repository as a remote: the repository word of push, fetch and pull, `push --repo`,
  `remote add|set-url`, and `remote.<n>.url` / `url.<base>.insteadOf` set through `-c` or `git
  config`. A local one is a `file://` URL, a path, or a word naming an existing folder; it is
  judged as git working in it, like `-C`. Remote names, `host:path` and other URLs pass.
- `safe.*` through `-c`, `git config` or `clone -c`: refused, since it would undo the planted
  repository guard ([Planted repositories](2026-12-07-planted-repositories.md)).

Still not covered: `submodule add <repo> <path>`, the paths inside a patch (`git apply`/`am` in a
worktree), and programs a worker may run. The sandbox and restricted mode's asking still apply.
