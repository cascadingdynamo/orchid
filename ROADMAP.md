# Orchid roadmap

Orchid now develops itself: this file is the orchestrator's work list. Each `##` phase is a GitHub milestone with the same title; each `###` under it is a task, linked to the issue it names. Keep the order: earlier phases unblock later ones. This is the plan the owner approved on 2026-12-07.

**Built so far (PRs #1 to #8, #15).** Discord control, the ledger and CLI, hooks and `orchid init`, the supervisor with clears and checkpoints, scheduling with streams and usage limits, GitHub as the record, live updates with rollback, the plugin and skills, maintenance budgets, doc checks, `orchid setup` and `doctor`, releases, Discord channels by id, one account across projects, `orchid adopt`, and GitLab and Gitea beside GitHub. CI runs on Ubuntu and Windows. Everything is tested offline against fakes.

**After the roadmap** (owner, 2026-12-07; see [the decision](docs/decisions/2026-12-07-after-the-roadmap.md)). Bug and security fixes are always welcome. Reliability and maintainability improvements need evidence. New features are deferred by default. Architectural changes are driven by research or a measured shortcoming.

**Later, not scheduled.** These are not tasks: agents don't pick them up, and each becomes one only when the owner schedules it.

- [#107](https://github.com/cascadingdynamo/orchid/issues/107) Measure Orchid as a harness: suggest a small first version after phase D.
- [#84](https://github.com/cascadingdynamo/orchid/issues/84) A recurring outside audit of Orchid's merged work, not run by Orchid.
- [#9](https://github.com/cascadingdynamo/orchid/issues/9), [#25](https://github.com/cascadingdynamo/orchid/issues/25), [#26](https://github.com/cascadingdynamo/orchid/issues/26) Real-machine runs: phase 11 against real services, Orchid supervising its own repo, and the phase 9 and 10 checks.
- [#28](https://github.com/cascadingdynamo/orchid/issues/28) Split the largest files. Done when: each module has one job, judged by review; 400 lines is a hint for where to look, not a limit.
- [#29](https://github.com/cascadingdynamo/orchid/issues/29) Real GitLab and Codeberg runs.
- [#23](https://github.com/cascadingdynamo/orchid/issues/23) The brand kit in the dashboard (favicon, header icon and palette).
- [#14](https://github.com/cascadingdynamo/orchid/issues/14) Tune job size thresholds and the usage forecast from real runs.
- [#13](https://github.com/cascadingdynamo/orchid/issues/13) Refine decision topics backfilled from titles.
- [#11](https://github.com/cascadingdynamo/orchid/issues/11) Count `/name` skills the owner types.

Later ideas, not tasks yet: more forges (Bitbucket, Azure DevOps, SourceHut, Gerrit-style hosts), ChatGPT and Codex as a backend, and Telegram or other chat apps. The session runner and `ChatClient` interfaces stay clean for them.

## A. Part 2 fixes

Fix what the reviews of Part 2 found, by class, in shared code. No new features here.

### Main stays on the remote's real main (#89)

Check the result, not the commands: after any orchestrator command in the main checkout, main must still be at or behind the remote's real main, or Orchid restores it from the snapshot taken before the command. The command parser stays only as an early warning.
Done when: a test that points main's upstream at a stream branch and fast-forwards, with the parser's warning ignored, ends with main restored from the snapshot.

### A missing or unknown role gets worker rights (#105)

The daemon takes the caller's role from its environment, so a worker that unsets `ORCHID_ROLE` runs as the orchestrator. A missing or unknown role must get the lowest rights.
Done when: a test sends a socket call with no role and one with an unknown role, and both run as a worker.

### Break the import cycle between config and docs (#109)

`src/config.ts` calls `docsConfig()` at load while `src/docs/docs.ts` imports config, so importing `src/orchestrator/prompt.ts` first crashes with `DEFAULT_DOCS` before initialization.
Done when: a test imports each entry module on its own without a crash, and the cycle is gone.

### Bug batch: place names, generated-output skip, GitLab review check (#94, #50, #79)

Place names refuse a leading dash and another stream's place (#94). The generated-output skip gets corpus tests, stops `**/generated/**` matching `src/regenerated` and matches nested `dist/` folders (#50). GitLab's "changes requested" check also reads approvals and unresolved discussions (#79).
Done when: each issue's case has a test and all three issues are closed.

### Bug batch: doctor, setup and bug reports (#44, #40, #39)

`orchid doctor` stops suggesting `worktreeSetup` when it isn't needed (#44). Setup's blocking checks come from a flag on each check, not a name list in `src/setup/wizard.ts` (#40). `orchid bug add` accepts plain-text reports of bugs that aren't crashes (#39).
Done when: each issue's case has a test and all three issues are closed.

### Bug batch: stream notes, adopt's test lookup, leftovers (#38, #18, #37, #73)

A command prints a stream's notes (#38). `orchid adopt` counts a file as tested when a test imports it (#18). Starting a reviewer leaves a `verifying` task alone (#37's leftover). The FETCH_HEAD check strips `user@` from SSH remote URLs (#73's leftover).
Done when: each issue's Done when has a test and all four issues are closed.

## B. v0.1.0

### Release v0.1.0 (#27)

Once phase A is merged and main is green, cut v0.1.0 through the `release/<tag>` PR. Agents can't release: Orchid asks the owner, and only their approval tags it. It does not wait for a real supervised run.
Done when: the v0.1.0 tag and GitHub release exist, and `orchid update` on this machine finds and installs it.

## C. Windows

### Windows tests green (#16)

66 of 109 test files fail on Windows. Fix by class (temp-dir and database lifecycle, the process-spawn layer, POSIX-only shell assumptions), then make the Windows CI jobs blocking.
Done when: the Windows CI jobs pass and `continue-on-error` is gone from `.github/workflows/ci.yml`.

## D. Harness discipline

This comes before new features so that every feature after it is built under rules that keep Orchid's own upkeep from outgrowing the work it supports.

### Mechanisms earn their place: rules 4 to 9 (#103)

Show the share of landed work that is Orchid's own upkeep and start no new self-work over the owner's limit (4), propose retiring guards that never fire (5), no counted targets (6), workers don't edit their own Done when lines (7), run the tests before building (8), and prompt lines earn their place too (9).
Done when: a self-work share over the limit blocks new self-work tasks, a mechanism idle past the limit produces one archive question, and rules 6 to 9 are in the code, prompt and brief, with tests where they can be checked.

### Review before merge for critical areas (#110)

Areas marked `"review": "before-merge"` in `docs/doc-map.json` (permissions, migrations, release, supervisor and daemon) need a passing blind review of the PR diff before it merges. The post-merge blind review stays for all.
Done when: tests show a diff touching a `before-merge` area is held until a passing pre-merge review, an ordinary diff isn't, and both still get the post-merge review.

## E. Trust

### Per-worker sandboxes and socket identity (#106)

One session per worker, started by the daemon, each with a sandbox that can write only its own clone. A worker's identity comes from its socket, not its environment.
Done when: tests show worker A cannot write worker B's clone at the OS level, a call on A's socket claiming to be B or the orchestrator acts as A, and the old cross-clone path check is gone.

### Narrow GitHub token (#80)

Orchid acts on GitHub with a fine-grained token for the one repo (contents, pull requests, issues). The owner creates the token; Orchid reads it from the secrets file and uses it for every forge call, and `orchid doctor` warns when the login in use has admin rights.
Done when: every forge call uses the token from the secrets file, and a test shows doctor's warning for an admin login.

## F. Owner features

### Plan from the owner's intent (#97)

`orchid adopt` and a project's first roadmap start by asking the owner for the purpose, the next release and what's out of scope, then draft a plan the owner approves piece by piece.
Done when: tests show adopt asks first and adds no task until its piece is approved.

### Referrer search before archiving, smallest form (#98)

Before an archive move, search the repo for links, relative ../ paths, symlinks and configs that point at the path, and list them on the approval card.
Done when: a test archive of a file with each kind of reference lists every one on the card.

### Block case-only name collisions, smallest form (#99)

One shared check refuses a move or write whose target differs from an existing name only by case, in the folder or the git index. `orchid adopt` and archive moves use it.
Done when: tests show adopt and archive refuse a case-only collision and name both paths.

### Hits and does not hit (#100)

Each area in `docs/doc-map.json` can list what a change there affects (`hits`) and what it doesn't (`doesNotHit`). `orchid docs check` validates them; briefs and blind review get them.
Done when: docs check rejects unknown names and warns on areas with neither list, and the brief for a task in an area shows both lists.

### Cold-agent walk test (#101)

For each doc-map area, count the reads from the entry file to that area's docs or code by following links, and warn when it takes more than three.
Done when: a test project with a deep area gets a warning naming the area, its count and the path taken.
