---
description: Main's real head comes from the forge's API, never from git; before starting a stream, merging, syncing or releasing, Orchid checks local main and its tracking ref are on it, and refuses and reports when not; it never moves local main or the owner's work back; history checks ignore replace refs and grafts; a small parser refuses the two reported routes early; no post-command hook.
topic: main fast-forward upstream tracking ref
status: active
areas: src/authority, src/streams, src/release, src/forge, src/cli, src/daemon.ts, src/git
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
   the ref: the owner, or the orchestrator for its own state. Orchid never moves local main or the
   owner's work back, and changes no file or config. (Its ordinary fetches of the base can still
   put a poisoned `refs/remotes` tracking ref back to the remote's, which loses nothing.) There is no
   record file and no snapshot read. Every git Orchid runs sees only real history:
   `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE=/dev/null`, both needed, are set for all of it
   (src/git/daemon-git.ts). A review showed `git replace --graft` or `.git/info/grafts` otherwise
   make `merge-base --is-ancestor` say unmerged work is on main. Syncing refuses a symbolic main or
   tracking ref, and writes the tracking ref with `--no-deref`.
4. **Where it runs.** Before every step in 2: the forge check is the boundary. The daemon verifies
   once before starting the orchestrator, whose place starts from the head last verified (kept in
   the ledger as `base.verified`, which agents cannot write under the sandbox), and once per land
   pass. While main is ahead, that pass posts one line per problem, not one per waiting stream or
   release, and the ledger records the problem once.
5. **The parser is a small early refusal** for the two routes the issue reported
   (src/authority/base-source.ts, asked by the authority check). In the main checkout it refuses
   changing what `git pull` follows there: `branch -u`/`--set-upstream-to`/`--unset-upstream`, and
   config writes to `branch.*.merge`/`.remote`, `remote.*.url`/`.fetch` and `url.*.insteadOf`. The
   orchestrator's pull there must name the remote and the base. It has no coverage of abbreviated
   options, the environment or shadowing refs, and it is not extended per bypass: per
   [Mechanisms earn their place](2026-12-07-mechanisms-earn-their-place.md) (#103 rule 3), the
   boundary is the forge check. There is no check after agents' commands: the owner decided
   (#103 rule 2) to simplify rather than keep a post-command hook that couldn't tell an outside
   move (a merge on the web, the owner's pull) from an agent's.
6. **The forge and the base are the owner's.** `github`, `forge`, `merge.base`,
   `merge.requirePr`, `merge.requiredChecks`, `release.remote` and `release.branch` are owner keys of orchid.config.json, so a stream PR that changes where
   main is read from waits for the owner. A config that names a forge Orchid can't set up refuses
   new streams rather than falling back on refs here. `orchid doctor` warns when a non-GitHub
   project leaves `forge.kind` and `forge.host` unset: those projects are now refused until they
   set them.

Normal work is unchanged: fetching and merging origin/main in a stream or the main checkout,
pushing streams, and a PR landing and the main checkout syncing to the forge's head. The owner's own
local commit on main is never touched. It blocks landing with a message naming it, which is the
accepted cost.

## Considered

- **Restoring refs after each command** (the first fix): attackable at every git-side source of
  truth, and it destroyed the owner's work. Rejected by the owner.
- **Extending the parser for each new route**: four bypasses in a row; rule 3 of #103.
- **A check after every agent command** (a PostToolUse hook comparing main with the last verified
  head): built, then removed by the owner (#103 rule 2). It could only report, couldn't tell an
  outside move from an agent's, and the check before each step already decides.
- **The full command parser** from the first commit (shadowing refs, abbreviations, `-c` and
  environment config, refspec writes): cut back to the two reported routes for the same reason.

Limits: a project with no forge has no remote truth; there, a stream starts from main as before.
With `merge.requirePr` off and a forge named, streams land on local main, so after a landing main
here is ahead of the forge's: Orchid refuses new streams, syncing and releases (a direct release
too) until main is pushed to the forge. The refusal then advises `git push origin main`, never a
reset, which would discard landed work.
The check covers the main repository; agents' own clones never feed the base back (the daemon's
mirrors take the base from the main repository only).
