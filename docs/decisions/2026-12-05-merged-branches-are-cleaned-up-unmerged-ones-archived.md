---
description: Read before changing how Orchid closes issues, merges its own PRs, or deletes, archives and restores branches.
topic: landing honestly and branch upkeep
status: active
areas: all
---
# 2026-12-05: Orchid lands its own work, closes only what landed, and cleans up branches it can restore

## Context

Orchid's first real run on itself, reviewed from outside, found:

- Issues #17, #19 and #45 were closed as completed while their branches were not on main.
- Nothing could open or merge PRs, so the owner had to merge every one by hand.
- The `pr_links` gate asked PR #76 to say "Closes #62" because #62 (a maintenance task) had
  been routed by path area into a stream that was already finished. Merging would have closed
  #62 with none of its work done.
- Decision records (issues labelled `adr`) came back in as tasks.
- Merged branches piled up.

## Decision

- **Closed means landed.** An issue closes as completed only when its task's work is on the
  default branch: the stream merged, its PR merged, or one of its commits is on the remote
  default branch. Until then the issue stays open, labelled `orchid:waiting-to-land`, with one
  comment naming the branch and PR. This lives in the sync (`src/github/record.ts`), and the
  git facts come from one module (`src/streams/landed.ts`).
- **A PR closes only what it carries.** `Closes #n` is written and required only for tasks
  done or being verified with a commit on the branch. Area routing never adds work to a
  finished stream; that work starts a stream of its own.
- **Records are not work.** The intake skips issues labelled `adr`, `epic` or `orchid:epic`.
- **Orchid merges its own PRs** once the required checks are green and the review is clean
  (no open review warning on the stream's tasks, nobody asking for changes on the forge). The
  daemon does it every 5 minutes; `orchid stream merge` does it now. Only high-risk work (risk
  `high`) waits for the owner's yes, asked once per head commit. Agents still never run `gh`.
- **Branch upkeep is on by default** (owner decision, 2026-12-04: "merged branches pile up").
  `branches.cleanup` (default true): after a merge the stream's branch is deleted here and on
  the remote, with its worktree only if clean. An unmerged branch is never deleted; after
  `branches.archiveAfterDays` (14) with no commits it is archived as `refs/archive/<name>`,
  pushed to the remote, and only then is the name removed. This replaces the rule "never delete
  a worktree or a branch automatically".
- **Nothing is beyond undoing** (owner): each removed branch's tip is recorded in the ledger
  and the report before the name goes, and `orchid branch restore <name>` brings it back.
  `orchid stream revert <stream>` undoes a landed stream through a revert PR on the normal PR
  and CI path, never a direct push.
- **One base branch.** Landing and the release CI gate both read `baseOf` (`merge.base`, else
  `release.branch`, else the resolved base branch: 2026-12-10, "The base branch is resolved").
- **Links.** Every Discord post goes through one wrapped client that links issue and PR numbers
  with the forge's URL builder (`Forge.links`), so GitLab and Gitea links are right too.

## Consequences

The owner is no longer a merge relay and never sees an issue closed for work that is not on
main. A stream that waits to merge says why in its thread, once per change. `orchid branches`
became `orchid branch tidy`, beside `orchid branch restore`. `PullRequests` gained
`changesRequested`; a new forge adapter must say who asked for changes.
