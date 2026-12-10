---
description: Read before changing when costly CI runs on a head (.github/ci-plan.json, scripts/ci-plan.ts, the plan job in ci.yml), the not-ready label or run cancelling (src/streams/verify-stage.ts), or how a skipped required check is read (checksState). Costly checks wait for a landing candidate, chosen by the project's own cost and relevance; superseded runs of Orchid's own PRs are cancelled by commit; no required check passes by being skipped.
topic: CI by lifecycle state landing candidate not ready label cancel superseded runs head SHA costly checks macOS Windows skipped required check
areas: src/streams/verify-stage.ts, src/forge/pulls.ts, src/github/ci.ts, .github/workflows, .github/ci-plan.json, scripts/ci-plan.ts
status: active
---
# 2026-12-09: Costly checks wait for a landing candidate; superseded runs are cancelled by commit

Issue #339, proposals P4 and P5 as the owner generalized them, with #260 (macOS jobs cancelled
while queued) and #319's left-out follow-up (cancelling Orchid's own queued CI when a PR goes back
for fixes). On the night of 2026-12-08, 72 of 110 runs on 11 PRs were cancelled, most superseded
by a fixer's push; every push ran all 14 jobs; twice 15-16 queued runs starved macOS and the
operator cancelled runs by hand, once the wrong one. Windows is about 60 of the roughly 75
runner-minutes of a full run.

**Two layers, kept apart.**

- **Orchid the product** decides where each of its own PRs' heads is, and says so on the forge
  (src/streams/verify-stage.ts, the one owner). A head is a *landing candidate* when the stream's
  tasks are done and no review sent it back (no `changes` or `findings` in #319's wait record);
  otherwise it is *not ready to land*. Orchid puts the label `orchid: not ready to land` on a PR
  that is not ready and takes it off when it is a candidate. On entering not-ready it cancels the
  queued and running runs of exactly that head, on that branch, of that repository (P5). If a head
  it cancelled becomes a candidate with no new push (a finding withdrawn), those runs start again.
  The land pass does this for every live stream with a PR, only when the stage changes, and logs
  `stream.verify_stage`. GitHub (`gh api`), GitLab (labels, pipelines, and a new merge request
  pipeline when a PR becomes ready, since a label change starts none there) and Gitea (labels by
  id) all mark PRs; GitHub and GitLab cancel and rerun. Gitea and Forgejo have no API to cancel an
  Actions run (`features.cancelCi` is false, with a note), so a superseded run finishes there. A
  project that lands without PRs does nothing (`landReady` returns early).
- **Orchid's own CI** (.github/workflows/ci.yml) applies the same rule to this repository. A plan
  job runs `scripts/ci-plan.ts` over `.github/ci-plan.json`, the repository's own say on cost and
  relevance. Linux is marked cheap and runs on every push. Windows (runner-minutes) and macOS
  (scarce concurrency, #260) are marked costly, each with the measured reason, and run when the
  head is a landing candidate (not a draft, no not-ready label; a push to main and a manual run
  always are), when the change is relevant to them early (CI files and the toolchain concern
  every platform; a platform's own paths; a changed line naming it, such as `win32` or `darwin`),
  or when CI has no other run queued or running (spare capacity). The planner names no operating
  system or job: another project's file with other platforms plans the same way (tested).

**Bug class ended: a required check that passes because it was skipped.** GitHub counts a skipped
required job as passed. A deferred job is therefore never started and skipped: the plan leaves it
out of the job's matrix, so no check of a required name reports on that head and the merge waits
for it. The parts check that joins Windows' two halves is held back only by its empty-matrix
guard, so a skipped run of it has no matrix value and can't carry a required name. In the
product, `checksState` no longer reads a required check that only skipped as passed (`skipped,
which is not a pass: …`, a `ci-failed` wait), so another project's CI that skips instead of
leaving out is caught at Orchid's merge. Guards: the plan tests assert that a candidate reports
every required check and a deferred plan reports none of a costly platform's; text guards on
ci.yml pin the job names to the planner's and every matrix to the plan's outputs, with no static
operating-system list; the policy is refused when no test job is cheap or a candidate would miss a
required check.

**Bug class ended: a cancel that hits the wrong run.** Cancels are keyed by the exact commit, the
stream's branch and the repository, never "the latest run"; a head that is a candidate is never
cancelled, and findings recorded on an older head cancel nothing on the PR's new head. Guards: the
adapter tests give runs of other commits, branches, forks and finished runs, and only the live
runs of that commit and branch are cancelled; a PR that is not Orchid's own is never read.

**Required checks stay.** The required set (`ruleset 28807621`: Ubuntu, Windows and macOS test
jobs) is unchanged, and every one runs on the final head of every PR. Nothing here marks a check
as passed.

**#260.** The job logs say "The job was not acquired by Runner of type hosted even after multiple
attempts" (2026-12-09, #382): GitHub's hosted macOS capacity, not a timeout counting queue time or
the workflow's `concurrency`. This change cuts macOS load to candidate heads and relevant changes
(test, probe and README install jobs). Whether macOS stays a required check on every PR, or runs on
the release PR and a schedule only, changes branch protection, so it is the owner's decision.

**#260, decided (owner, 2026-12-09).** macOS stays required, with no ruleset change. Class: a
capacity cancellation counted as a verification failure. Guard: `checksState` puts a check whose
every run was cancelled before anything ran (GitHub's job data: no step ran and no runner was
assigned, `CheckRun.started === false`; unknown is never read as "no runner") in `noRunner`,
which `ciWait` reports as `ci-queued`. `ciWait` hands it on for a rerun only when no required
check failed, skipped, or is still running or queued, so a real failure is never rerun beside it
and the one retry is never spent on a run that is still going. The land pass then reruns exactly
that job (`CiSource.rerunJobs`, GitHub's per-job rerun) on a landing candidate, once per head and
check (`noRunner` on the `land.stage:` record), and after that reports an infrastructure blocker
naming the check and the short commit. #445's `rerunRuns` is unchanged. (Independent review of
#460: a first version reran the whole run with `rerun-failed-jobs`, which also reran a job that
really failed in it; the gate and the per-job rerun replace that.)

**After the independent review (2026-12-09, same day).** Four fixes, each with a test:
a rerun the forge refused threw before the stage was recorded, so every pass reran the ids that
had started (a full Windows and macOS run about every 20 minutes); now the stage is recorded
whatever the forge says, each id is tried once, and a refused one is named in the log. Relevance
read markers only on changed lines and paths only for two folders, so an edit to `DEVICE_NAME` in
src/authority/paths.ts, glob.ts's separator, a Windows-only test, or a move out of src/fs deferred
Windows; the path list now names the folders and files where platform code lives (from a grep
for `win32` and `darwin`), and both sides of a rename count (`--name-status -z -M`). A land pass between a fixer's push and the task being marked done cancelled
the fix head's runs and later reran them while the label removal started another; now only the
head the PR was a candidate at (or the head the findings name) is cancelled, and cancelled runs
start again only where no label came off. A refused label was logged every pass; now once per
head and error.

**After the second review (same day).** Taking the label off was trusted to start the head's run,
which only a CI that listens for `unlabeled` does; elsewhere a withdrawn finding left a candidate
whose checks Orchid had cancelled, reading "failed" forever. The candidate record now keeps the
cancelled ids, and a later pass starts them again, once, when no run of that head is going and
some check has only cancelled runs; a run the label's removal started settles it without a
rerun. Until then the wait says Orchid cancelled the run and to rerun or push. The candidate head
is the guarantee, and relevance is a path list: early platform runs are only an optimisation, so
the plan job reads no changed file's text (a whole-file scan was tried and dropped: its symlink,
size and binary cases cost more than an earlier run is worth).

**Not done here.** Measuring each check's cost from CI's own timings rather than the file's
reasons; P6's scoped re-reviews.
