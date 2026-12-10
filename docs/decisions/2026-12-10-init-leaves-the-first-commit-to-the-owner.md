---
description: orchid init never commits; in a repository with no commits, or with no git name and email, init, doctor, setup and supervise say one plain sentence naming the command to run, and supervise stops before it reads or writes anything else, so a rerun after the fix keeps every answer.
topic: init first commit unborn head no commits git identity user.name user.email supervise first run 489
status: active
areas: src/git/first-run.ts src/git/unborn.ts src/git/daemon-git.ts src/cli/app.ts src/setup
---
# 2026-12-10: init leaves the first commit to the owner

## Context

The owner ran `git init`, then `orchid init`, then `orchid supervise --no-discord` (#489).
Supervise stopped with git's raw "Needed a single revision" and the whole command line with every
safety `-c` flag. Then `git commit` failed with "Author identity unknown": the machine had no git
name or email.

## Decided

1. **`orchid init` does not commit.** Its documented role (docs/guide/setup.md) is writing Orchid's
   files and merging settings, and it "overwrites nothing". A commit would also take whatever else
   is in the folder. Only `orchid setup`, when it runs `git init` itself, makes a first commit, as
   it already documented. Conservative choice; the owner may revisit it (#489 PR).
2. **One sentence, the command to run.** In a repository with no commits, `orchid init` (and
   `setup`) ends with "<project> has no commits yet, and Orchid needs one to start. Run: git add -A,
   then git commit -m "chore: initial commit"". With no git identity it says to set one first, here
   or with `--global`. `orchid doctor` shows the same as its Commits line. No message mentions
   Discord; each names a terminal command.
3. **Supervise checks first.** `orchid supervise` checks every supervised project for both before
   the keeper starts and before it opens a ledger, Discord or a session, and stops with exit 78
   (a setup problem, not restarted). Nothing is written, so after the fix the same command picks up
   every answer, question and ledger row already there; nothing is asked again.
4. **Class: reads that assume HEAD exists.** The shared runner (execGit and its internal form in
   src/git/daemon-git.ts) turns a failed read that names HEAD, on a branch proven to have no
   commits, into UnbornHead: a GitRefusal of kind "unborn" with the same sentence, never git's
   command line. runGit carries the kind. Gate reads already answered "no commit" (commitAt).
5. **Class: commits with no identity.** failureOf and shellGit read git's identity error as kind
   "no-identity" with what to set. setup checks with `git var` before its commit. A place Orchid
   makes for an agent gets the name and email the main checkout commits with, since a clone has
   none of the main repository's own config.

6. **A start that fails ends.** A failure while the daemon starts stops all it started (sockets,
   timers, bots, supervisors), each step guarded so one failing skips none of the rest, clears each
   project's `.orchid/supervisor.json` and records one `orchid.start_failed` event per project. A
   failed `supervise` process also ends within a second whatever it left open. What happens next
   depends on the failure: a setup problem (78, including a missing or bad projects file) and a
   start that can't work on the machine (70: no `claude` CLI, no login; typed StartProblem) stop
   the keeper; every other failure is a crash it restarts with backoff (0, 2, 4, 8, 16 s), since a
   network blip or a briefly held ledger clears on its own.
7. **setup says it last.** With no first commit (or no identity), setup ends with "Not ready to
   start yet." and the commands, `git add -A` included, instead of "Done."; the mid-setup line only
   says the commit is missing.
8. **No branch is assumed, none is invented.** init records `release.branch` only for a brand-new
   repository (HEAD on a branch with no commits, no other branch) not on `main`, and says so.
   Any other repository gets no branch from init: which branch Orchid works against is resolved by
   #497 (owner config, the forge's default, then the checked-out branch).
9. **History elsewhere.** When HEAD names a branch with no commits but another branch has some
   (a fetched origin/main), a first commit would start an unrelated history: Orchid says to switch
   to that branch instead (`git switch <name>`).
10. **Commands every shell runs.** The commands are given one by one with double quotes (`git add
   -A`, then `git commit -m "chore: initial commit"`), since PowerShell 5.1 and cmd have no `&&`
   and no single quotes.

## Guards

test/git/first-run.test.ts: real repositories with a home and global config of their own (no
identity, `user.useConfigOnly`, autocrlf off): init then supervise on a fresh repository; the
identity message; the continuity run (answer, stop, fix, rerun, answer kept); and the sweep of HEAD
reads through the runner; a failed daemon start (lock cleared, one event, nothing left open); a
real child that can't start ending its keeper with no restart; setup's last lines; a `master` repository.
