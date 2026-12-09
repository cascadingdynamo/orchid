# The main-landing refusal

<!-- orchid:description The hook that stops any session from landing work on main locally: what it refuses, what passes, how it reads shell commands, and what it is not. -->

Streams land on main only through Orchid ([Landing streams on main](merging.md)). This hook
makes sure no session gets there another way.

The pre-tool-use hook refuses, for every session, what would move main locally: `git merge`,
`rebase` and `cherry-pick` of other work while main is checked out, `git pull` from a source
other than main's upstream, and `reset` of main to a commit that isn't one of its own;
`branch -f main`, `update-ref refs/heads/main`, `checkout -B main` and `fetch x:main` from
anywhere; and a `git push` that updates main (`main`, `HEAD:main`, `@`, `x:refs/heads/main`,
`--all`, a bare `git push` on main, or a push that the remote's `push` config,
`-c remote.<r>.push=...` or `push.default=upstream` sends to main). It points at
`orchid stream pr` and `orchid stream merge`. It checks only the project's own repository and
its worktrees; git in any other repository (a scratch repo under /tmp, say) is not checked.

This hook does not refuse the commands below, but the shell policy for agents
([Who may do what](authority.md#what-is-enforced)) is stricter for the orchestrator in the main
checkout: there it may bring main up to date only with `git merge --ff-only origin/main` or
`git pull --ff-only origin main` (the base named: a bare pull follows main's upstream config, #89), and runs no other command that writes the working tree; `--exec` options
are refused for every agent.

Everyday commands pass this hook: bringing main up to date (`git pull`, `git pull --ff-only`,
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
and git aliases (from `-c alias.x=...` or the repository's config, `!` aliases too). A program
is known as the OS finds it: `git.exe` and `GIT` are git, `orchid.cmd` is Orchid (#180). Git's own
options are read as git reads them (src/authority/git-args.ts): one that takes a value, like
`--attr-source <tree>`, takes the next word, and a relative `--git-dir` or `--work-tree` is read
from the last `-C`, as git does (#164). Git the hook runs to read a command (its remote's URL, its
config, its HEAD) takes only where the command works, never its `-c` or variables, and never
fetches a missing object from a promisor remote the repository names (#240, PR #283).

It follows where each command runs: `cd`, `cd -`, `pushd` and `popd`, and a subshell's or a
pipeline part's `cd` stays inside it. Only bash's own `cd` moves it: `/usr/bin/cd`, `CD` and
`env cd` are programs that leave the shell where it is. Paths with `~`, `$HOME` or `${HOME}` are expanded, and a
`..` is judged after the links before it are followed, as the OS walks it; a path
with any other variable, a substitution or braces (`cd $SOMEWHERE`,
`cd "$(git rev-parse --show-toplevel)"`) counts as possibly the main checkout, so a merge there
is refused with a message asking for a literal path. A branch, ref or command named through an
expansion (`git push origin HEAD:$B`, `"$(echo main)"`, `ma{in,}`, `xargs git push`,
`git update-ref --stdin`) is unknown and refused for the commands that can land work, with a
message asking for it written literally. Shell the reader cannot parse (such as `case`) is
refused when git may be in it.

## What it is, and what it is not

Owner's decision (ADR #72, amending #57): the hook is a guardrail against an agent landing on
main by habit or mistake. It is not a sandbox, and it does not chase arbitrary interpreters.
Where it cannot be sure (nesting of shells, evals or aliases past its depth limit, an alias
that calls itself, a value only known when it runs) it fails closed: it refuses with a message saying the command is too deeply
nested to check, and never lets it through. Out of scope, so not checked: piping a script into
a shell (`echo ... | bash`) or a heredoc into one, `find -exec`, and `python -c`, `node -e` and
other interpreters. The hard boundary is branch protection on the forge, so protect main there
too.
