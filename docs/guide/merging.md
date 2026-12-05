# Landing streams on main

<!-- orchid:description How a stream reaches main: orchid stream pr, Orchid merging its own PRs, orchid stream merge and revert, required CI checks, the main-landing refusal and the release CI gate. -->

Where a repository has an `origin` remote, a forge (`github.repo`) and CI files (GitHub
Actions workflows, GitLab CI, Forgejo or Gitea Actions, or Woodpecker),
a stream reaches main only as a pull request with green CI. Nothing is merged or pushed to main
locally, and nothing is released unless CI is green on the forge (issue #45, ADRs #46 and #47).
Agents still never run `gh`, `glab` or `tea`; Orchid does, through its forge interface.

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
2. **Orchid merges it.** Every 5 minutes the daemon looks at each finished stream (all its
   tasks done): it opens the PR if there is none, rewrites its links if a task finished after
   it was opened, and merges it through the forge once the checks below pass. Nobody is asked
   per PR. Only a stream with high-risk work (a task with risk `high`) waits for your yes: Orchid
   asks once in #inbox, and asks again only after a new push. The stream's thread says what a PR
   still waits for, once per change. **`orchid stream merge <stream>`** does the same now; run
   by you it counts as your yes. It merges only when all of these hold, naming each that doesn't:
   - the PR goes into main, is open, and its head is the branch's head (push new commits with
     `stream pr`, and wait for CI on them);
   - every task in the stream is done;
   - the review is clean: no review warning on its tasks without a fix or reason, and nobody
     has asked for changes on the PR (GitHub and Gitea reviews; GitLab's merge status);
   - the PR body has its links (the `pr_links` gate, read from the PR on the forge; it blocks in
     block or strict mode, including the strict mode of a high-risk task);
   - the required checks passed on that exact commit.

   The forge merges only that commit, so a push after the checks makes the merge fail. Then the
   stream is marked merged, waiting streams open, open streams get a "merge main in" task, a
   clean main checkout is fast-forwarded to `origin/main`, and the stream's branch and worktree
   are cleaned up ([Branch upkeep](branches.md)). The orchestrator may run
   `stream merge` from the main checkout; it is refused for a worker (`ORCHID_ROLE`, or a
   worker's session in the ledger), inside `orchid run`, from any other checkout, and, through
   the hook, from any subagent however the command is wrapped. Agents never get `gh`.
3. **`orchid stream update <stream> --status merged`** is refused unless the stream's PR into
   main is merged on the forge and holds the branch's head (its merged head is the branch head,
   or the branch head is on `origin/main`). If you merged it there yourself, this records it.
   `--force` does not skip that; it only lets a `pr_links` refusal through, logged as forced.
4. **`orchid stream revert <stream>`** undoes a merged stream: it reverts what its PR brought
   into main (the merge commit, or the commits a fast-forward added) on a branch
   `revert/<stream>`, made in a scratch worktree, and opens a PR for it. The revert is a
   finished stream of its own, so it lands the same way once its checks are green. Nothing is
   pushed to main directly. If later work on main conflicts with the revert, nothing is opened
   and it says so. When the revert lands, the reverted stream's done tasks go back to
   planned (out of that stream, so they start a new one), and their issues reopen with one
   comment linking the revert PR.

Area routing never adds new work to a finished stream that is waiting to merge: that work
starts a stream of its own, so a PR never carries tasks it did not do.

## The main-landing refusal

The pre-tool-use hook refuses, for every session, what would move main locally: `git merge`,
`rebase` and `cherry-pick` of other work while main is checked out, `git pull` from a source
other than main's upstream, and `reset` of main to a commit that isn't one of its own;
`branch -f main`, `update-ref refs/heads/main`, `checkout -B main` and `fetch x:main` from
anywhere; and a `git push` that updates main (`main`, `HEAD:main`, `@`, `x:refs/heads/main`,
`--all`, a bare `git push` on main, or a push that the remote's `push` config,
`-c remote.<r>.push=...` or `push.default=upstream` sends to main). It points at
`orchid stream pr` and `orchid stream merge`. It checks only the project's own repository and
its worktrees; git in any other repository (a scratch repo under /tmp, say) is not checked.

Everyday commands pass: bringing main up to date (`git pull`, `git pull --ff-only`,
`git merge --ff-only origin/main`, `git merge -X theirs origin/main`,
`git reset --hard origin/main`, `git branch -f main origin/main`, and `git merge FETCH_HEAD`
after `git fetch origin main`, though not after fetching anything else), moving main back
(`git reset --soft HEAD~1`), merging or
rebasing main into a stream branch (`git rebase --onto origin/main main`,
`git rebase --exec "npm test" main`), `git branch -f old main`, and pushing a stream branch or
tags. The values of flags such as `--onto`, `-X`, `-s`, `-m` and `--exec` are not read as
branches.

The hook reads the command with Orchid's one shell reader (src/shell, shared with the
permission policy and the delete guard), the way bash does: quotes and backslashes first (so
`git commit -m "wip; git push origin main"` is fine, and `gi''t merge` is git), then `;`, `&&`,
`||`, `|`, `( )` subshells and `{ }` groups, and `$( )`, backticks and expanding heredoc
bodies, also inside double quotes. Quoted heredoc bodies are data, so the usual
`git commit -m "$(cat <<'EOF' ... EOF)"` passes whatever the message says; `$(( ))` is
arithmetic, not a heredoc. It looks through `orchid run ... --` (including `node .../cli.js`),
`env`, `command`, `timeout`, `nohup`, `sudo`, `xargs`, `flock`, `watch`, `sh -c`, `bash -c`,
`fish -c` and `eval`, absolute paths to git, `git -C`, `--git-dir`, `--work-tree`, `GIT_DIR=`,
and git aliases (from `-c alias.x=...` or the repository's config, `!` aliases too).

It follows where each command runs: `cd`, `cd -`, `pushd` and `popd`, and a subshell's or a
pipeline part's `cd` stays inside it. Paths with `~`, `$HOME` or `${HOME}` are expanded; a path
with any other variable, a substitution or braces (`cd $SOMEWHERE`,
`cd "$(git rev-parse --show-toplevel)"`) counts as possibly the main checkout, so a merge there
is refused with a message asking for a literal path. A branch, ref or command named through an
expansion (`git push origin HEAD:$B`, `"$(echo main)"`, `ma{in,}`, `xargs git push`,
`git update-ref --stdin`) is unknown and refused for the commands that can land work, with a
message asking for it written literally. Shell the reader cannot parse (such as `case`) is
refused when git may be in it.

### What it is, and what it is not

Owner's decision (ADR #72, amending #57): the hook is a guardrail against an agent landing on
main by habit or mistake. It is not a sandbox, and it does not chase arbitrary interpreters.
Where it cannot be sure (nesting of shells, evals or aliases past its depth limit, an alias
that calls itself, a value only known when it runs) it fails closed: it refuses with a message saying the command is too deeply
nested to check, and never lets it through. Out of scope, so not checked: piping a script into
a shell (`echo ... | bash`) or a heredoc into one, `find -exec`, and `python -c`, `node -e` and
other interpreters. The hard boundary is branch protection on the forge, so protect main there
too.

## Releases

`orchid release` also asks the forge for CI on the commit it cuts from: every required check
must have passed on it, on top of `release.checks`. The refusal names the failed, running and
unreported checks. A release here never pushes a commit to main: one that would write a version
commit (version files or a changelog) is refused unless cut with `--no-push`, so you can land
that commit through a PR (for a stream, `orchid stream pr`) and then push the tag. A release
that writes no files tags the green commit and pushes only the tag. Releasing through a PR by
itself is a follow-up (GH-45-release-pr). `orchid release --dry-run` previews instead of
refusing, and says what a real run would refuse. Milestone releases the daemon cuts after your
approval pass the same gates. If the forge refuses a push because main is protected, that is
expected and not retried.

## Required checks

Landing and releases read the same branch: `merge.base`, else `release.branch`, else `main`.
The checks that must pass come from the forge's branch protection on main when it can be read
(GitHub's required status checks, Gitea and Forgejo's status check contexts). Otherwise they
come from `merge.requiredChecks`. With neither, nothing is green: Orchid refuses and asks you to
set `merge.requiredChecks`, because "every check that ran passed" can be true before slower
workflows have even started. A check that failed and then passed on a rerun counts as passed.

```json
"merge": { "requiredChecks": ["ubuntu-latest · Node 22", "ubuntu-latest · Node 24", "ubuntu-latest · Node 26"] }
```

## Turning it off

`"merge": {"requirePr": false}` lets streams merge locally again, for a repository whose CI
you don't want to wait on. With no remote, no forge or no CI files it is off by itself.
`merge.base` names the branch streams land on when it isn't `release.branch` (default main).
