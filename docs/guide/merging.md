# Landing streams on main

<!-- orchid:description How a stream reaches main: orchid stream pr, Orchid merging its own PRs, the owner's ✅ merging into local main, orchid stream merge and revert, required CI checks and the release CI gate. -->

Where a repository has an `origin` remote, a forge (`github.repo`) and CI files (GitHub
Actions workflows, GitLab CI, Forgejo or Gitea Actions, or Woodpecker),
a stream reaches main only as a pull request with green CI. Nothing is merged or pushed to main
locally, and nothing is released unless CI is green on the forge (issue #45, ADRs #46 and #47).
Agents still never run `gh`, `glab` or `tea`; Orchid does, through its forge interface.
Anywhere else, your yes lands it: [Without PRs](#without-prs-your-yes-and-orchid-merges).

## The flow

1. **`orchid stream pr <stream>`** pushes the stream's branch (never forced: if the remote
   branch has commits the local one lacks, it stops and says so) and opens its PR into main, or
   updates the open one. The title comes from the stream's tasks. The body carries, between
   `<!-- orchid:links -->` markers, a line per task and the links the `pr_links` gate wants:
   `Closes #n` for the issue of each task whose work is on the branch (done or being verified;
   a planned task only routed to the stream is not named), `Plan: .orchid/plans/<task>.md` for
   each plan, and
   `Decision: #n` for each decision filed for its tasks (`orchid adr add --task`) or named in
   its plan as "ADR #n". Text you write outside the markers is kept on every rerun. The PR's
   number and link are saved on the stream in the ledger. A PR into another branch is not
   updated: change its base on the forge. A merged PR that doesn't hold the branch's head
   (commits added after the merge, or an old PR from a reused branch name) gets a new PR.
   When the branch changes protected files, you are asked about them now, against main as the
   forge has it. When Orchid can't read main from the forge, or doesn't have that commit, it
   asks nothing yet and says "protected files are checked when it merges".
2. **Orchid merges it.** Every 5 minutes the daemon looks at each finished stream (all its
   tasks done): it opens the PR if there is none, rewrites its links if a task finished after
   it was opened, and merges it through the forge once the checks below pass. Nobody is asked
   per PR. High-risk work (a task with risk `high`) lands on your approval of its plan, given
   once when the task became ready. Orchid asks you again in #inbox only when the work departs
   from that plan materially: the plan reads differently from when you approved it. Adding or
   removing a bare file path under Files, adding one of your configured test commands under Test
   plan (a `release.checks` entry or a test-kind command such as `npm test`, alone, with the
   runner's own word such as `vitest run`, with flag or path arguments such as `--grep=keys` or
   a test file's path, or in `orchid run test -- ...`, but with no other words, no `&&`, `&`,
   `|`, `;`, redirect or `$`, and no sentence written as a long flag or a path of plain words), re-wrapping
   text, moving a section and deleting the template's own comments do not count; other wording
   under Files, any other line added to the Test plan, any other comment, and removing or changing
   an approved test line do,
   a gate on it was forced past after your yes, or it has no approval
   on record. That question is asked once per push. The protected-file question and the release
   question stay separate. In restricted mode (agents without
   the operating system sandbox, [The agent sandbox](sandbox.md#restricted-mode-no-operating-system-sandbox))
   it merges nothing: every PR waits for `orchid stream merge`. The stream's thread says what a PR
   still waits for, once per change. **`orchid stream merge <stream>`** does the same now; run
   by you it counts as your yes. It merges only when all of these hold, naming each that doesn't:
   - the PR goes into main, is open, and its head is the branch's head (push new commits with
     `stream pr`, and wait for CI on them);
   - its head holds main as the forge has it: CI ran on an older main otherwise, so a worker
     merges main in and CI runs on the result first (#622);
   - every task in the stream is built (done on its branch);
   - the review is clean: no review warning on its tasks without a fix or reason, and nobody
     has asked for changes on the PR (GitHub and Gitea reviews; on GitLab each reviewer's state,
     the merge status, and threads the project requires resolved);
   - the PR body has its links (the `pr_links` gate, read from the PR on the forge; it blocks in
     block or strict mode, including the strict mode of a high-risk task);
   - the required checks passed on that exact commit;
   - when it changes a critical area (`"review": "before-merge"` in `docs/doc-map.json`), a
     blind review of that exact commit passed it
     ([Review before merge](honesty.md#review-before-merge-for-critical-areas)); this holds when
     you run `stream merge` too. Each finding goes back to the stream as a fix task whose test
     must name it, and from round three each fix is a class round. A head that only merges main
     cleanly, bringing user guides (`docs/guide/**.md`) and nothing else, none of them a doc of a
     before-merge area or of an area the PR changes, keeps the passed review of the head before
     it, recorded as reused with why; high-risk work never does;
   - Orchid can read what the branch changes. It lists the changed files by their exact names
     (a name with an accent, a quote or a tab is read as it is) and reads only the protected
     ones, so a submodule bump or a large file elsewhere never holds a PR. When git can't list
     or show a change (an object missing from the store, a protected file over 64 MB), the PR
     waits with one line that says why and what to do, and Orchid tries again on its own. A
     change it can't read never counts as no change, and never shares a digest with another, so
     your yes to protected files covers only the change you saw. A submodule link, folder or
     symlink put where a protected file goes waits for your yes like any protected change;
   - main in the main checkout, and its tracking ref, are on main as the forge has it. If either
     holds commits the forge's main doesn't, nothing merges until you reset it, and the refusal
     names those commits. Orchid never moves it back itself
     ([Where main really is](authority.md#where-main-really-is)).

   The forge merges only that commit, so a push after the checks makes the merge fail. Then the
   stream is marked merged, waiting streams open, an open stream with work left that depends on it gets a "merge main in" task (any other stream gets
   main right before it lands, below), a
   clean main checkout is fast-forwarded to main's head on the forge (never to whatever
   `origin/main` says here), and the stream's branch and worktree
   are cleaned up ([Branch upkeep](branches.md)). The orchestrator may run
   `stream merge` from the main checkout; it is refused for any agent whose `ORCHID_ROLE` is not
   exactly `orchestrator` or whose session is a worker's in the ledger, inside `orchid run`, from any other checkout, and, through
   the hook, from any subagent however the command is wrapped. Agents never get `gh`.
3. **`orchid stream update <stream> --status merged`** is yours alone (agents are refused), and
   refused unless the stream's PR into main is merged on the forge and holds the branch's head
   (its merged head is the branch head, or the branch head is on `origin/main`). Where streams
   do not need a PR, the branch's head must be on `origin/main` (else the local main). If you
   merged it yourself, this records it. `--force`, also yours alone, does not skip that; it only
   lets a `pr_links` refusal through, logged as forced.
4. **`orchid stream revert <stream>`** undoes a merged stream: it reverts what its PR brought
   into main (the merge commit, or the commits a fast-forward added) on a branch
   `revert/<stream>`, made in a scratch worktree in Orchid's state folder (Orchid's git there is
   pinned to the main repository's records, [Git under the sandbox](sandbox.md#git-under-the-sandbox)), and opens a PR for it. The revert is a
   finished stream of its own, so it lands the same way once its checks are green. Nothing is
   pushed to main directly. If later work on main conflicts with the revert, nothing is opened
   and it says so. When the revert lands, the reverted stream's done tasks go back to
   planned (out of that stream, so they start a new one), and their issues reopen with one
   comment linking the revert PR.

Area routing never adds new work to a finished stream that is waiting to merge: that work
starts a stream of its own, so a PR never carries tasks it did not do.

Once a stream lands, its tasks show as landed, and a blind review of the stream is asked for,
with the diff pinned before cleanup can delete the branch ([blind review](honesty.md#blind-review-of-landed-streams)).
A run's commit that the default branch already had when the run was recorded is never counted
as the task's own work, with or without a stream.

A spike stream never lands: Orchid does not push it, open its PR or merge it, and `orchid stream
update --status merged` refuses it even with `--force` ([spikes](building-well.md#spikes)).

### Conflicts between Orchid's own PRs

At the end of each pass, the land pass checks whether any two of Orchid's open PRs that change the
same file really conflict, by merging them in memory with git (src/streams/conflicts.ts). It merges
nothing for real and changes no PR. The later PR of a conflicting pair waits on `conflict`, which
holds only new work in the conflicting paths ([integration pressure](operations.md)). Each pair of
heads is merged once. If the check itself fails, the event log says why (`stream.conflicts_failed`)
and the rest of the pass still runs. A conflict only in generated files, the ones you declare in
`generated` included, is not real: `orchid stream regenerate` rebuilds them. A file both PRs
change that their own `.gitattributes` keep from a text merge (`binary`, `-merge`, a merge
driver) counts as a conflict, since a real merge stops there. A pair is not merged while an
attribute picks a merge driver your git config defines for a file the merge could merge
([sandbox](sandbox.md#merges-orchid-makes-to-find-conflicts)).

## Generated files on a merge of main

A project may commit files it builds from others (Orchid commits dist/). Two branches that
change the sources both change those files, so a merge of main conflicts in files nobody edits.
Declare them with their command in `generated` (`[{ "paths": ["dist/**"], "command": "npm run
compile" }]`); the key is the owner's, so a branch changing it waits for the owner. When a merge
stops and every conflicted path is under those paths, the agent runs `orchid stream
regenerate`: it removes each conflicted file, runs the command through the job queue in the
agent's sandbox, and stages what the command wrote; a conflicted file the command did not make
again is staged as deleted. They are never resolved by hand. A failed command stages nothing:
the conflict stays in the index. Refused, with nothing changed: no merge in progress (a rebase,
cherry-pick or stash pop), a conflicted path outside the declared paths, or a submodule link
among the conflicts. Those are left to the agent.
CI's check that the built files match their sources verifies the result, and required checks
still run on the final commit. Each use is a `merge.regenerated` event, so how often it happens
is counted.

Declare only files a command really builds. Orchid also leaves the declared paths out when it
looks for [conflicts between its own PRs](#conflicts-between-orchids-own-prs): they never hold
new work and never make a conflict real. Declaring sources (`src/**`, say) turns conflict
detection off for them, and two PRs that collide there are found only when one is merged.

## The main-landing refusal

A pre-tool-use hook refuses, for every session, any command that would move main locally, and
points at `orchid stream pr` and `orchid stream merge`. What it refuses, what passes and how it
reads commands: [The main-landing refusal](landing-guard.md).

## Releases

`orchid release` also asks the forge for CI on the commit it cuts from: every required check
must have passed on it, on top of `release.checks`. The refusal names the failed, running and
unreported checks. A release here never pushes a commit to main. One that writes the version
or a changelog opens a PR from `release/<tag>`, and the land pass merges it once its checks are
green, then tags it and pushes only the tag ([Releases through a PR](releases.md#releases-through-a-pr)).
A release that writes no files tags the green commit and pushes only the tag.
`orchid release --dry-run` previews. Milestone releases the daemon cuts after your approval pass
the same gates.

## Required checks

Streams land on the base branch: `merge.base`, else `release.branch`, else the branch Orchid
found and kept in `.orchid/base-branch.json`: the remote's default branch (`origin/HEAD`), else a
new repository's branch, its only branch, or the branch its first commit was made on. When git
can't tell, Orchid lands nothing in that project: it lists the branches and asks you to set
`merge.base`. A project that landed on main before keeps main and is told how to switch. While
Orchid runs the base doesn't change, and the kept file is watched like your config. Orchid never
renames branches. Releases are cut from `release.branch`, by default main where it exists, else
the base branch.
The checks that must pass come from the forge's branch protection on main when it can be read
(GitHub's required status checks, Gitea and Forgejo's status check contexts). Otherwise they
come from `merge.requiredChecks`. With neither, nothing is green: Orchid refuses and asks you to
set `merge.requiredChecks`, because "every check that ran passed" can be true before slower
workflows have even started. Only the latest result of each check on the commit counts: a check
that failed and then passed on a rerun counts as passed, and one that passed and then failed on a
rerun counts as failed. The latest is the one created last (the forge's newer id; a rerun is
always created after the run it repeats), even when an older run on the same commit finished
after it; a rerun still running or queued makes the check wait, whatever finished before it. If
the forge has more results on the commit than Orchid reads (GitLab: 2,000 statuses), CI is not
green and the reason says so.

When a PR waits on its checks, the reason names each one by state: `failed: …`, `still running:
…`, `waiting for a CI runner: …` (queued, with no runner yet) and `not reported: …` (not started on
that commit). Waiting for a runner or a report is a wait on CI capacity: it is shown, apart from
review, and does not slow new streams by itself ([Finish before starting](operations.md#finish-before-starting)).

A required job cancelled before any of its steps started (`no runner took: …`) is runner capacity,
not a result; Orchid decides it from the job's own data on GitHub (no step ran and no runner was
assigned), and a job that started and was then cancelled or timed out stays a failure. On a
landing candidate, once no other required check has failed or is still running or queued, Orchid
reruns exactly that job, once per commit and check, with no step from you; no other job runs
again. If no runner takes it after
that, the PR shows an infrastructure blocker: "no runner was available for <check> on <commit>",
in `orchid status`, `orchid next`, the Discord board (`blocked: no CI runner`) and the PR's wait
reasons, never as failed CI. Rerun it on the forge when runners are free, or push a new commit,
which gets its own rerun.

```json
"merge": { "requiredChecks": ["ubuntu-latest · Node 22", "ubuntu-latest · Node 24", "ubuntu-latest · Node 26"] }
```

A required check that only skipped on the commit has not passed: the reason says `skipped, which is
not a pass: …`. CI that holds a costly check back must leave it out of that commit's run, never
start it and skip it, because a skip is no evidence that the check ran.

## Costly checks wait for a landing candidate

A PR's head that review has sent back will be replaced, so a full CI run on it is mostly wasted.
Orchid marks each of its own PRs by where its head is (src/streams/verify-stage.ts):

- **Landing candidate**: the stream's tasks are done and no review sent this head back. Orchid
  keeps no label on the PR, so its CI runs everything.
- **Not ready to land**: the stream has unfinished work (a fix task from the pre-merge review, a
  "merge main in" task, an editor at work), or the head got changes requested or review findings.
  Orchid puts the label `orchid: not ready to land` on the PR and cancels the queued and running CI
  runs of exactly the head that was sent back, on that branch: the head the findings name, or the
  head the PR was a candidate at. A newer head (a fix pushed before its task is marked done) is the
  next candidate, and its runs are left alone. When the head becomes a candidate the label comes
  off. If that head is one Orchid cancelled (a finding withdrawn with no new push), its cancelled
  runs start again, each tried once: at once where no label came off, and otherwise on a later
  pass, unless the label's removal already started a run of that head or its checks reported. One
  the forge refuses is named in the log for you to rerun. Until they run, the PR's wait says
  "Orchid cancelled CI on <commit> when it went back for fixes … Rerun them on the forge, or push a
  new commit", never just "failed". A forge that refuses the label is logged once per head.

Which checks are costly, and which changes make one worth running early, is the project's own say
in its CI. Orchid only sets the label: a project's CI can read it to run only its cheap checks on
heads that are still being fixed, as long as it runs every required check on the final head. On
GitHub and Gitea, listen for the `unlabeled` pull request event so the candidate gets its run;
GitLab starts no pipeline when a label changes, so Orchid starts a merge request pipeline itself.
Gitea and Forgejo have no API to cancel an Actions run, so there a superseded run finishes.

Only Orchid's own PRs are touched: the streams in this project's ledger, each on its own branch,
never the base branch, another branch or a fork. Each change is logged as `stream.verify_stage`.
Orchid's own CI does this through [.github/ci-plan.json](../../.github/ci-plan.json) and
`scripts/ci-plan.ts`: Linux runs on every push; Windows and macOS run on the candidate, or early
when the change touches a folder or file where that platform's code lives (on either side of a
rename) or a changed line names the platform, or when CI has nothing else queued. A diff that
can't be read counts as touching every platform. A job that waits is left out of its run, so its
check never reports and the merge waits for it. The plan reads the PR's draft state and labels
from the API when it runs, not from the event that started the run: a PR marked ready seconds
after a push could otherwise keep the light plan, because the run that survives the branch's
concurrency group can carry the push's older event. A PR the API can't give counts as a landing
candidate, so every job runs. Your own CI should do the same if it reads the label.

## Without PRs: your yes, and Orchid merges

With no remote, no forge or no CI files, and with `"merge": {"requirePr": false}` (for a repository
whose CI you don't want to wait on), streams land on local main without a PR (#609).

1. When a stream's last task is done and [no review of its tasks is open](#a-task-review-comes-before-the-question),
   Orchid asks you in #orchestrator. Your **✅** is a yes to one
   commit, the one its checks passed on. Commits an agent adds later are not merged by it: when the
   next task in the stream is done, Orchid asks again. Without Discord the terminal prints what to
   do: stop Orchid, run `orchid stream merge <stream> --commit <sha>`, start it again.
2. Orchid merges that commit into main itself. Neither you nor an agent runs Git, and an agent's
   `orchid stream merge` is refused. It runs no Git hook, merge driver or filter program from your
   Git config (a commit that changes Git LFS files waits for you to merge it).
   A project that names a forge lands this way only with `merge.requirePr` set to false.
3. The stream is marked merged, its branch is cleaned up, its blind review is asked for, and each of
   its tasks is verified on main, against its issue or, with none, its plan's Done when lines. A
   point the verifier finds broken plans the task again, and the orchestrator has it fixed.

Orchid holds the merge, says why once, and tries again every 5 minutes without another ✅:

- **You have uncommitted work in a file it changes.** #alerts names the files. Commit or move them.
  Other uncommitted files, such as what `orchid init` left, don't matter.
- **You are in the middle of a Git rebase, merge, cherry-pick, revert or bisect.** Finish or abort it.
- **Main has moved on since its checks ran** (#622). A worker merges main into the stream and runs
  its checks again, so main never gets a result no check ran on. If that merge is git's own and
  nothing else changed, your ✅ still covers it and it lands; a conflict resolved by hand or a fix
  asks you again for the new commit.
- **A review warning has no reason yet.** The orchestrator has a worker fix it in the stream, and
  you are asked again for the new commit.
- **It changes protected files**, or a critical area with no blind review yet: the same holds as for
  a PR. High-risk work needs no second question: the ✅ is your yes.

If you merge the branch yourself, ✅ records it. With a remote, Orchid pushes nothing: that is yours.

`merge.base` names the branch streams land on when it isn't `release.branch` (by default the
base branch found as above).

### A task review comes before the question

A reviewer the orchestrator starts on a finished task (`orchid:reviewer`) may still find something to
fix. So nothing offers the merge until every reviewer of the stream's finished tasks has given its verdict
and each reviewed task has passed (#710): no ✅ post or terminal notice, no entry in "Waiting on you", and `orchid next`, `orchid status`,
`orchid stream list`, the board and the forum tag say what it waits for instead. The merge waits while:

- a reviewer is at work and has not given its own verdict. One registered with `--task` covers that task;
  one registered with `--stream` owes a verdict on each finished task of the stream;
- a reviewer asked for changes;
- a reviewer ended, stalled or was paused without a verdict, or is registered and was never started;
- a reviewer asked you something it needs: nobody starts another one until you answer;
- the task was reviewed before its last round of work, or at another commit than the one that would land;
- the orchestrator has not read the finished worker's result, since that is when it starts a review. If that worker
  crashed or hangs, this ends `stallMinutes` (20 by default) after its last sign of life.

A clean verdict ends the wait when its reviewer started after all of that: after the last round of work,
the request for changes and the reviewer that gave no verdict. `orchid next` tells the orchestrator to start
that review. If the last clean review was of a commit made after the task was called done, `orchid next` has the
task called done again first, since only the commit it was called done at would land.

A reviewer that has started nothing new for `stallMinutes` (20 minutes if you set it to 0) may be stuck. The hold then
says how to end it: `orchid agent update <id> --status abandoned`. (`--status done` only changes what its row says, and
leaves its session open.) After that a fresh reviewer takes its place.

In Idle Orchid starts no reviewer, so the hold says what you can do: lift Idle, or record the review
yourself with `orchid task review <task> --verdict clean` (where the task has to be called done again, only
lifting Idle helps). While Orchid is stopped, paused or at a limit, a review goes
on when Orchid does.

Work nobody reviews (documentation, say) is offered as soon as the orchestrator has read the result. A ✅ you gave
before a review started waits for that review and still counts if the commit stays the same.
`orchid stream merge <stream>` names the review it waits for; with `--commit <sha>` it merges without
waiting, which is yours to decide. The
[blind review](honesty.md#blind-review-of-landed-streams) comes after landing, so it never holds this.
