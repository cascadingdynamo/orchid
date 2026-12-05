---
description: Read before changing how orchid release lands its version commit where main is protected (release/<tag> PRs, the pending release in the ledger, tagging after the merge).
topic: release pr protected main pending release tag after merge
status: active
---
# 2026-12-05: Releases land through a PR when main is protected (issue #55)

ADR #47 says nothing reaches main or is released unless CI is green on the forge. Orchid's
own main is now protected by a ruleset (a PR and three ubuntu checks required), so a release
that writes the version and changelog could no longer push its commit to main, and
`orchid release` refused it. That blocked Orchid's own v0.1.0.

## Decision

Where streams land through PRs, a release that writes files lands that commit the same way:

- `orchid release`, or a milestone release after the owner's yes, commits the version files
  and changelog on `release/<tag>` from the green commit it was cut from, in a scratch worktree
  so the main checkout stays on main. It pushes that branch, opens a PR titled
  `release: <tag>` with the changelog section, records a pending release in the ledger
  (`release.pending`: tag, PR number, release commit) and stops.
- The daemon's land pass (every 5 minutes) finishes it: once the required checks are green on
  that exact commit it merges the PR pinned to it, then tags the release commit on main
  (annotated), pushes only the tag, publishes the forge release, settles the milestone
  proposal and posts once. A squash merge is found by its tree. Running `orchid release` again
  does the same step at once.
- The owner's yes for the release covers its PR: no high-risk hold.
- Red checks wait, a closed PR cancels the release, and each state is reported once. Every
  step is recorded before the next, so a restart resumes where it stopped and merges once.
- Only one release is in flight at a time. A release that writes no files is unchanged: it
  tags the green commit and pushes only the tag.

## Why

The PR is how CI runs on the exact commit that gets tagged, which is what ADR #47 asks for.
Tagging the release commit itself (not the merge commit) keeps the tag on the tree that holds
the new version, whatever else merged in the meantime.
