---
description: Main's real head comes from the forge's API, never from git; before starting a stream, merging, syncing or releasing, Orchid checks local main and its tracking ref are on it, and refuses and reports when not; it never resets, restores or rewrites refs, files or config; the command parser is only an early warning.
topic: main fast-forward upstream tracking ref
status: active
areas: src/authority, src/streams, src/release, src/forge, src/hooks, src/cli
---
# 2026-12-07: What main fast-forwards from stays put

Issue #89, found in the independent review of #88. An agent could fast-forward the main
checkout's main onto a stream's unmerged commit with commands each allowed on its own:
`git branch -u origin/<stream>` then `git pull --ff-only`, or
`git fetch origin <stream>:refs/remotes/origin/main` then `git merge --ff-only origin/main`. Later
reviews found more routes: symbolic refs (origin/HEAD, or refs/heads/main itself), `update-ref
HEAD`, abbreviated options (`--refm`, `--set-upstream-t`), renaming main and making it again with
`worktree add -b`, `fetch --set-upstream`, and config that redirects the remote (url.insteadOf, an
include).

A first fix checked the result after each command and put refs back. Review broke it: it asked the
remote with ls-remote (a decoy branch `a/refs/heads/main` matched the prefix; insteadOf or an include
redirected both ls-remote and the fetch), kept its record in a file the orchestrator could edit, and
compared against a shared snapshot. It also undid the owner's own commits and remote changes.

## Decision

The owner decided: **detect and block, never restore.**

1. **The truth is the forge.** `realBase` (src/authority/real-base.ts) reads the base branch's head
   from the forge's API (`PullRequests.branchHead`: GitHub `git/ref/heads/<base>`, exact match only;
   GitLab and Gitea their branch endpoints), for the repository orchid.config.json names. Git
   config, the remote URL, ls-remote and refs/remotes are never asked. A forge chosen by the remote
   URL (no `forge` setting and the URL says something other than GitHub) is refused, since config
   can change what the URL says (`forgeNamingProblem`).
2. **Orchid's own uses of main use only that commit.** A new stream's place starts from it. Merging
   a stream's PR records it as the base before the merge, and decides "already landed" against it.
   Syncing the main checkout after a merge moves the tracking ref forward to it and fast-forwards
   main to it. A release is cut only from a HEAD on it and tagged only on a commit on it. A missing
   commit is fetched (an empty `--refmap`, so no ref is written) and confirmed by its own name.
3. **Detect and block.** `baseProblem` checks the main repository: `refs/heads/<base>` and
   `refs/remotes/<remote>/<base>` must each be the real head or behind it. A commit Orchid does not
   have is unknown: reported, never guessed. When the check fails, Orchid says which ref is ahead and
   by which commits. It then refuses to start streams, merge, sync or release until someone resets
   the ref: the owner, or the orchestrator for its own state. Orchid never resets, restores or
   rewrites a ref, a file or config itself. There is no record file and no snapshot read.
4. **Where it runs.** Before every step in 2, which is the guarantee. After agents' Bash commands
   too, as early detection: the PostToolUse hook, only in Orchid's agent sessions (an owner session
   with the hooks installed is skipped). It runs locally, with no forge call and no network. It
   compares the base refs with the head last verified with the forge, which the ledger keeps under
   `base.verified` (agents cannot write the ledger under the sandbox). It reports once per state,
   as `{decision: "block", reason}` (Claude Code shows the reason to the agent; the command has
   already run). A ref past that head may only mean the forge moved on, so the hook never decides
   anything.
5. **The command parser stays as an early warning** (src/authority/base-source.ts, asked by the
   authority check and the main-landing hook). It refuses the known commands that change what main
   fast-forwards from: main's upstream, the remotes' settings, writes to main, its tracking ref or
   names that shadow them. The orchestrator's pull in the main checkout must name the base. It is
   not extended per bypass: per [Mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md)
   (#103 rule 3), the boundary is the forge check, and the parser only saves a round trip.

Normal work is unchanged: fetching and merging origin/main in a stream or the main checkout,
pushing streams, and a PR landing and the main checkout syncing to the forge's head. The owner's own
local commit on main is never touched. It blocks landing with a message naming it, which is the
accepted cost.

## Considered

- **Restoring refs after each command** (the first fix): attackable at every git-side source of
  truth, and it destroyed the owner's work. Rejected by the owner.
- **Extending the parser for each new route**: four bypasses in a row; rule 3 of #103.
- **Calling the forge after every agent command**: the hook is synchronous and runs on every Bash
  call. The local comparison with the last verified head is enough for early warning, because the
  guarantee is before the steps that matter.

Limits: a project with no forge has no remote truth; there, a stream starts from main as before.
The check covers the main repository; agents' own clones never feed the base back (the daemon's
mirrors take the base from the main repository only).
