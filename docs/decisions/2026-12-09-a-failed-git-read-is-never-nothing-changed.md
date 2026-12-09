---
description: Gates, holds and checks read git only through src/git/gate-read.ts, whose answer is ok with what git said or not ok with why, how it failed and what to do; a failed read (a bad ref, a damaged object, git missing, a timeout, a signal, a lock) makes the gate say it can't tell, never "no changes", "no base" or "no commits" (#322, #307; related to #317 class 1).
topic: git failure gate read gate-read GateRead Checked mergeBase changes changedFiles commits trackedFiles blobAt isAncestor commitAt timeout index.lock merge-base 128 empty fail open fail closed attribution standards modularity comments ratchet acceptance identity docs regression self-check pre-merge landed real-base
status: active
areas: src/git, src/streams, src/ledger, src/docs, src/bugs, src/identity, src/attribution, src/maintenance, src/checks, src/authority, src/release
---
# 2026-12-09: A failed git read is a failure, never "nothing changed"

## The class

A git command that fails (a bad revision, a lock another git holds, a damaged object, a timeout,
a signal, the wrong folder, git missing) prints nothing or part of its output. Gate code read that
as an answer. `catch { return "" }` and `?? ""` made a failed `git log` "no commits", a failed
`ls-files` "no files", and a failed diff "no changes". `merge-base` exiting 128 (an error) was taken
for exit 1 (no common ancestor), so the check was skipped as "no base". A check then passed because
it couldn't run. In a linked worktree an agent shares refs and objects with the main checkout, so it
can cause these failures itself.

#293 and #308 fixed the merge holds one reader at a time. #307 and #322 listed the readers still
left: attribution, the commit standard, the modularity and comment checks, the acceptance and
ratchet gates, `orchid check`, docs, identity, the regression and self-check gates, and the base
checks.

## Decided

1. **One reader.** src/git/gate-read.ts answers every git question a gate, hold or check asks:
   `mergeBase`, `changes`/`changedFiles`, `addedLines`, `commits`, `trackedFiles`, `blobAt`,
   `commitAt`, `isAncestor`, `sameTree`, `treeDiff`, `firstParentOnly`, `topLevel`, `currentBranch`,
   `symbolicTarget`, `trackedClean`, `remoteUrl`, `treeFiles` and `remoteBranchesWith`. Each returns a
   branded `GateRead<T>`: `{ ok: true, out }`, or `{ ok: false, why, fix, kind }`. A failed answer has
   no `out`, so a caller can't reach a value without checking `ok`. Code that works an answer out
   from reads returns the same shape, unbranded (`Checked<T>`).
2. **Exit codes that are answers are named.** Only `merge-base` 1 (no common ancestor),
   `rev-parse --verify --quiet` 1 with no output (no such ref), `symbolic-ref` 1 (not symbolic) and
   `remote get-url` 2 (no such remote) are answers. Every other non-zero exit, any signal, a timeout
   (5 minutes, `setGateReadTimeout` for tests) and output over 64 MB are failures.
3. **Each cause has its own advice.** `kind` is one of: `missing`, `timeout`, `signal`,
   `too-big`, `refused`, `no-repo`, `lock` or `error`. `fix` says what to do about that cause.
4. **Every gate fails closed on it, in its own mode:**
   - The done gates (regression test, self-check, identity, acceptance, docs) refuse or warn with
     the reason.
   - The review checks (modularity, comments, attribution) raise an `unreadable` finding that goes
     through the gate's mode like any other.
   - The ratchet's health check stops with one line (`HealthReadError`) instead of git's raw
     "Command failed", and a file list it can't read stops the measure.
   - `orchid check` fails its run.
   - The commit standard and contract kits report a finding.
   - The docs check stops in a checkout whose files git can't list.
   - Release tags and the release log throw.
   - The pre-merge hold, landed and branch-on-base checks, the PR's branch check, syncing the base
     and real-base's ref checks hold with the reason.
   - `prRequired` requires a PR when it can't read the remote.
   - The landing guard counts a HEAD it can't read as main.
   - The destructive-command check counts a path as tracked, a range as holding commits and a
     stash as there when git can't say.
5. **Names come back raw** (`-z`, `core.quotePath=false`, literal pathspecs). The changes in a
   working tree are read with `diff-index --numstat`, which compares the text: a file whose stat
   alone changed is not listed. Commits are split on a random marker, so a message or a file name
   can't forge a record boundary.
6. **Guard:** test/git/git-failure-guard.test.ts. Gate code is every src file in a before-merge
   area, every user of a gate primitive, and the gate readers #322 names. Gate code may not wrap a
   git call in a `try` whose `catch` is empty or returns an empty value, and may not default git's
   output with `?? ""` or `|| []`. The gate readers also may not run a git read of their own. Each
   allowed exception is listed by file with why it decides nothing or fails closed, and an entry
   that no longer applies fails the test. test/git/gate-failures.test.ts makes each failure (a bad
   base ref, a damaged commit, a damaged tree, git missing, a timeout, a log that alone fails) reach
   each gate. It also shows that a held index.lock stops no read: the gates still see the real
   changes.

## Why not

- **Keep `undefined` for "failed".** It was the #308 fix, and it worked where a caller checked it.
  The next caller wrote `?? ""`, so the failure became empty again. A branded result has no value
  to default.
- **Refuse in warn mode too.** A failed read raises the same warning a finding would. It doesn't
  block harder than a real finding in that mode, and it doesn't vanish either.
- **Make every quality gate a gate primitive.** `blobAt`, `mergeBase`, `changes` and `commits` stay
  out of GATE_PRIMITIVES (src/docs/review-coverage.ts). If they were in, every done-gate file would
  be held for a blind review before merge. The new guard covers them instead. The hold-side reads
  (`changedFiles`, `sameTree`, `treeDiff`, `isAncestor`) stay primitives.
