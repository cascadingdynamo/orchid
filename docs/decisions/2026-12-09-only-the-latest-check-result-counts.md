---
description: Read before changing how CI results on a commit become a verdict (checksState, ciVerdict, the land pass, the release CI gate, settleCancelled, the #260 no-runner rerun) or a forge's checkRuns. Only the latest result of each check name counts, read through latestRuns/latestPerCheck in src/github/ci.ts; nothing aggregates several results of one name with some()/every().
topic: latest check result rerun retry required checks merge gate verdict
areas: src/github/ci.ts, src/forge/pulls.ts, src/forge/gitlab.ts, src/forge/gitea.ts, src/streams/merge.ts, src/streams/verify-stage.ts
status: active
---
# 2026-12-09: Only the latest result of each check counts

Issue #446, found in the independent review of #445. `checksState` asked `some(passing)` across
every result with one check name, so an older success outweighed a newer failure. GitHub's own
required-check gate uses the latest result, but on GitLab and Gitea Orchid's gate may be the only
one, so a rerun that failed after an earlier pass could land.

**The class.** Several results of one check name reduced to one verdict with some()/every(). It was
in four places, each with its own rule: the merge gate (checksState, which the land pass and the
release CI gate read through ciWait/ciNotGreen), `orchid ci sync`'s verdict (ciVerdict, any failure
failed even after a passing rerun), the cancelled-run settle step (settleCancelled, "every result
cancelled"), and the GitLab adapter, which kept the newest id itself.

**Decision.**

- One reader: `latestRuns(ci, sha)` in src/github/ci.ts returns one run per check name, the latest
  (`latestPerCheck`). checksState and ciVerdict also apply it, so a raw list can't mislead them.
- Latest means most recently created. A run still going is newer than any finished one (a rerun in
  flight; in progress before queued), so the check waits. Finished runs go by the forge's id first:
  a rerun or retry is always created after the run it repeats, but an older run can finish later.
  On GitLab a branch pipeline and a detached merge request pipeline on one commit both run `test`;
  if the newer job fails at 10:00 and the older passes at 10:05, the check has failed (the PR #479
  review found completion-time-first order passed it). Only where either run has no id does
  completion time decide (`CheckRun.completedAt`: GitHub `completed_at`, GitLab `finished_at`, Gitea
  `updated_at`), then the forge's order (later wins).
- Adapters return every result with its id and time and never pick one themselves. GitLab lists a
  commit's statuses oldest first, 100 to a page, so the adapter reads every page, up to 20. Past
  that it throws `UnreadableChecks`, and ciWait answers "not green" (kind `setup`) with the reason,
  never a verdict from part of the list.
- #260: the no-runner rule reads the latest run. A rerun no runner took after a run that ran is
  capacity (the latest has no result yet), and only the latest job is handed on for the one rerun.
  #461: `neverStarted` comes from the same latest runs, so the cancelled-by-Orchid wording is
  unchanged.

**Guard.** test/github/latest-check.test.ts fails if code outside src/github/ci.ts names
`checkRuns` at all (a call, `["checkRuns"]`, `{ checkRuns } =`) other than an adapter's own method,
so every reader goes through latestRuns, and if a read inside ci.ts is not passed straight into
latestPerCheck.
