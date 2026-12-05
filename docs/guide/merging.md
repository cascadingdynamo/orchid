# Landing streams on main

<!-- orchid:description How a stream reaches main: orchid stream pr, orchid stream merge, required CI checks, the main-landing refusal and the release CI gate. -->

Where a repository has an `origin` remote, a forge (`github.repo`) and CI files (GitHub
Actions workflows, GitLab CI, Forgejo or Gitea Actions, or Woodpecker),
a stream reaches main only as a pull request with green CI. Nothing is merged or pushed to main
locally, and nothing is released unless CI is green on the forge (issue #45, ADRs #46 and #47).
Agents still never run `gh`, `glab` or `tea`; Orchid does, through its forge interface.

1. **`orchid stream pr <stream>`** pushes the stream's branch (never forced: if the remote
   branch has commits the local one lacks, it stops and says so) and opens its PR into main, or
   updates the open one. The title comes from the stream's tasks. The body carries, between
   `<!-- orchid:links -->` markers, a line per task and the links the `pr_links` gate wants:
   `Closes #n` for each task's issue, `Plan: .orchid/plans/<task>.md` for each plan, and
   `Decision: #n` for each decision filed for its tasks (`orchid adr add --task`) or named in
   its plan as "ADR #n". Text you write outside the markers is kept on every rerun. The PR's
   number and link are saved on the stream in the ledger.
2. **`orchid stream merge <stream>`** merges the PR through the forge, and only when all of
   these hold, naming each that doesn't:
   - the PR is open and its head is the branch's head (push new commits with `stream pr`, and
     wait for CI on them);
   - every task in the stream is done;
   - the PR body has its links (the `pr_links` gate, read from the PR on the forge);
   - the required checks passed on that exact commit.

   The forge merges only that commit, so a push after the checks can't slip in. Then the stream
   is marked merged, waiting streams open, open streams get a "merge main in" task, and a clean
   main checkout is fast-forwarded to `origin/main`. Merging still waits for your say-so: the
   orchestrator runs it after you approve, as before, and a worker is refused.
3. **`orchid stream update <stream> --status merged`** is refused unless the stream's PR is
   merged on the forge (if you merged it there yourself, this records it). `--force` does not
   skip that; it only passes a `pr_links` refusal.
4. **The pre-tool-use hook** refuses, for every session, a `git merge` while main is checked
   out and a `git push` that updates main (`main`, `HEAD:main`, `x:refs/heads/main`, `--all`,
   a bare `git push` on main), following `cd` and `git -C`. It points at `orchid stream pr`
   and `orchid stream merge`. `git merge --ff-only origin/main` (bringing main up to date) and
   merging main into a stream branch are fine.
5. **`orchid release`** also asks the forge for CI on the commit it cuts from: every required
   check must have passed on it, on top of `release.checks`. The refusal names the failed,
   running and unreported checks. If the forge refuses the release push because main is
   protected, that is expected: the commit and tag stay local and Orchid says to land the commit
   through a PR, without retrying.

## Required checks

The checks that must pass come from the forge's branch protection on main when it can be read
(GitHub's required status checks, Gitea and Forgejo's status check contexts). Otherwise they
come from `merge.requiredChecks`. With neither, every check that ran must pass, and at least one
must have run. A check that failed and then passed on a rerun counts as passed.

```json
"merge": { "requiredChecks": ["ubuntu-latest · Node 22", "ubuntu-latest · Node 24", "ubuntu-latest · Node 26"] }
```

## Turning it off

`"merge": {"requirePr": false}` lets streams merge locally again, for a repository whose CI
you don't want to wait on. With no remote, no forge or no CI files it is off by itself.
`merge.base` names the branch streams land on when it isn't `release.branch` (default main).
