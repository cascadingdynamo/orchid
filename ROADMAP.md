# Orchid roadmap

Orchid now develops itself: this file is the orchestrator's work list. Each `##` phase is a
GitHub milestone with an epic issue; each `###` under it is a task, linked to the issue it
names. Keep the order: earlier phases unblock later ones.

**Built so far (PRs #1 to #8, #15).** Discord control, the ledger and CLI, hooks and
`orchid init`, the supervisor with clears and checkpoints, scheduling with streams and usage
limits, GitHub as the record, live updates with rollback, the plugin and skills, maintenance
budgets, doc checks, `orchid setup` and `doctor`, releases, Discord channels by id, one
account across projects, `orchid adopt`, and GitLab and Gitea beside GitHub. CI runs on
Ubuntu and Windows. Everything is tested offline against fakes; phase 11 is the first real use.

## 11. Ready for a large project

Deadline: Saturday 2026-12-05 at noon (MST), when Orchid starts running a large
project on this machine (Arch-based Linux, Node 26). Stability beats new features: fix what
real use breaks, by class, in shared code. No refactors and no new features in this phase.

Done when: Orchid has supervised itself on this repo for several hours with at least two
clears and no lost work, every bug that run found is fixed or filed, CI is green on Ubuntu,
and v0.1.0 is released with `orchid release`.

### adopt drafts a config Orchid accepts (#19)

The config `orchid adopt` writes fails Orchid's own validation (maxStreams 2 is below the
lanes' 3 minimum slots), so adopt, apply, setup fails on every project. A large project is next.

Done when: every config adopt or init can write passes `loadConfig`, with a test.

### doctor names the real problem (#20)

A bad config shows as "could not read `claude auth status`", sending the user to log in again.

Done when: the config gets its own doctor line, the login check only reports login problems,
and a test covers both.

### Supervise Orchid on its own repo, and fix what breaks

The run itself is the test (old "Test locally" items 1 to 4): Discord control, hooks across
`/clear`, the supervisor's clears and checkpoints over hours, and the real Agent SDK and
discord.js adapters. File every problem as an issue labelled `bug` with what happened and
the log lines, then fix the ones that would hurt a long run on a large project first.

Done when: several hours of supervised work show at least two clears with checkpoints, no
lost work, and no open bug that would stop a run on a large project.

### Install the README way (#17)

`npm install -g github:cascadingdynamo/orchid` fails on a clean machine. Make the README's
install line work, on Ubuntu and Windows, checked by CI.

Done when: a CI job installs Orchid exactly as the README says and runs `orchid --version`
with no stderr.

### adopt counts tests by import, not by file name (#18)

A large project will be adopted with `orchid adopt`, so its drafts must not invent foundation tasks
for well-tested files.

Done when: adopt on this repo no longer reports "no tests found" for `src/cli/app.ts`,
`src/hooks/handlers.ts` or `src/config.ts`, with a test.

### Phase 9 and 10 checks against real services

From the old "Test locally" list: `orchid update` under `orchid supervise` across a task
boundary, including a deliberately broken build that must roll back; `orchid skills`
listing the plugin's skills; `orchid health baseline` and `orchid docs check` on a large
project (read only) compared with its own `docs:check`; `orchid github doctor` and the issue sync
on this repo. GitLab and Codeberg checks wait for phase 13.

Done when: each check has passed once, or has an issue filed for what failed.

### Release v0.1.0

Turn on `release.enabled`, preview with `orchid release next`, then cut v0.1.0 with
`orchid release` once everything above is done. Agents can't run a release: when the
milestone's tasks are done, Orchid asks the owner on Discord, and only their approval cuts it.

Done when: the v0.1.0 tag and GitHub release exist, and `orchid update` on this machine
finds and installs it.

## 12. Windows

The owner uses Windows as often as Linux.

### Windows tests green (#16)

32 of 56 test files fail on Windows. Fix by class (temp-dir and database lifecycle, the
process-spawn layer, POSIX-only shell assumptions), then make the Windows CI jobs blocking.

Done when: the Windows CI jobs pass and `continue-on-error` is gone from
`.github/workflows/ci.yml`.

## 13. Later

Not before a large project runs well on Orchid.

### Foundations: split the largest files

`src/cli/app.ts` (1709 lines), `src/discord/control.ts` (1361) and
`src/supervisor/supervisor.ts` (990) change often. Split each into modules with one job,
behind one entry file, with the tests unchanged. Drafted by `orchid adopt`; see
`.orchid/adopt/ROADMAP.md`.

Done when: no part of them is over 400 lines and the tests pass unchanged.

### Real GitLab and Codeberg runs

Point `github.repo` at a scratch GitLab project and run `orchid github doctor`,
`orchid issues sync --dry-run` then `--apply`, and `orchid release`; the same on Codeberg
with `tea`.

Done when: both pass once, or have issues filed.

Later ideas, not tasks yet: more forges (Bitbucket, Azure DevOps, SourceHut, Gerrit-style hosts), ChatGPT and Codex as a
backend, and Telegram or other chat apps. The session runner and `ChatClient` interfaces
stay clean for them.
