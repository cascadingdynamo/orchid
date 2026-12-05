---
description: One shell reader for every command guard; read-only programs, chains and pipes for agents; orchid issues/pr show; warnings only for what a branch adds, once, resolved when fixed.
areas: all
topic: agent command permissions and warning signal
status: active
---
# 2026-12-05: Permission fit, one shell reader, and warnings with signal

From the first two-hour real run (orchid.db and the journal).

## What the run showed

- 49 `permission.denied`. Classified: 17 single read-only programs (`grep`, `sed -n`, `wc -l`,
  `ls -la`); 11 `git grep` whose double-quoted pattern held `\|` (the quote regex skipped any
  double-quoted text with a backslash and then saw the `|`); 6 `cd x && ...` chains and pipes of
  read-only programs; 4 raw `gh` (agents could not read issue #17 at all); 3 inline interpreter
  scripts and 3 orchid/git messages, cut at 300 characters in the log, most with backslashes,
  backticks or `$` in double quotes; 2 loops or writes outside the worktree; 1 an installed
  orchid by path; 1 the Monitor tool. Each refusal cost a turn.
- 1,224 warnings raised and 1,223 given a reason, 1,206 of them by one bulk `--reason`; 1,144
  of the 1,152 modularity warnings and all 730 `duplicates` would-blocks were committed `dist/`
  (since skipped), and the 730 were the same 365 findings logged on each of two runs. An inbox
  note: the done move listed the same warning ids after the fixes landed.

## Decisions

- **One shell reader** (src/shell): the permission policy, the main-landing guard and the
  delete guard read commands with it. The two hand-written readers before it disagreed with bash
  and failed open (an audit: `gi''t merge`, `HEAD:$B`, `(cd /tmp); git merge`, `$((1<<2))`
  swallowing what followed). It parses quotes, lists, pipelines, subshells, groups, redirects,
  heredocs and expansions; a word with an expansion is marked unknown, and input it cannot read is
  an error. Each caller fails closed on both. The walker scopes `cd` to subshells and pipeline
  parts, follows `cd -`, `pushd` and `popd`, and sees through xargs, flock, watch and fish.
- **Agents may read.** Read-only programs (a registry, src/supervisor/readonly.ts, each entry
  naming the arguments that would make it write or run something) are allowed for every role;
  chains are allowed when every part is; a pipe may feed only read-only programs, so no program
  acts on another's output; a worker may redirect into its own worktree. Expansions, subshells,
  groups, loops and background jobs stay refused. Every refusal names what to use instead.
- **`orchid issues show` and `orchid pr show`** read through the forge interface (comments added
  to `IssueSource` and `PullRequests` for GitHub, GitLab and Gitea), so gh stays refused.
- **Warnings carry signal.** Duplicate checks flag only blocks the branch made (a block the file
  had at the merge base is not a copy); `orchid check` logs a would-block once per task and
  finding; every re-run of a check settles its warnings, so fixed findings are resolved, and the
  done move re-runs the review checks on a new head first; gate warnings keep one id across
  commits. Boards and status show one line of counts per gate, not each warning. A replay test
  (test/ledger/warning-signal.test.ts) shows the old code's 6 would-blocks, 2 warnings and 2
  stale open warnings become 1, 1 and none.
- Landing refusals name the path: `orchid stream pr`, then `orchid stream merge`, which merges
  once required checks are green and review is clean; high-risk work also waits for the owner.

Not done: the Monitor tool stays refused (it runs shell commands outside this policy), and an
installed Orchid run by path is not recognised as Orchid.
