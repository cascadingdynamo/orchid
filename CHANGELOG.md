# Changelog

## 0.7.1 - 2026-12-22

An owner working from a stopped terminal can now read the whole request, answer it once and come back to a finished review. (#707, #708, #709, #710)

### Approving commands

- Before you choose Allow, you see the full command with its secrets hidden, and the files it would delete. When hiding a secret could also hide part of the command, Orchid tells the worker to rewrite it and does not ask you. (#707)
- An answer nobody used yet survives a restart. The worker that takes over the same work gets it once, for exactly the same command, folder and files. If anything changed, Orchid asks again and names your earlier answer. (#708)
- `git clean` and several other ways to delete or overwrite uncommitted work now ask first. With a pattern such as `'*.ts'`, the question can name files that would have stayed. (#707)
- Orchid refuses a delete when it can't take a snapshot first. (#708)
- Orchid no longer asks about files a worker has just committed. It now asks before `git reset --hard`, `git checkout -f` or `git restore` throws away edits during a stopped rebase, deletes a new file you had staged, or removes one taken back out of the history. (#707)
- `cp` and `mv` into a folder are judged by each file they would write over there, also with a pattern such as `src/*.ts` or a name such as `[slug].tsx`. (#707)
- Git no longer tidies Orchid’s backup in the background, which could make a snapshot fail and a delete be refused.
- Deleting a folder that holds a git repository of its own asks first, since no snapshot keeps it. (#707)

### Reviews and merges

- A review finishes without waiting for your answer about scratch files. Orchid withdraws a request once nothing can use the answer, and records why. (#709)
- Orchid offers a local merge only after the review of the finished tasks has passed. `orchid status` and `orchid next` say what a merge waits for. To merge without waiting, name the commit: `orchid stream merge <stream> --commit <sha>`. (#710)

### Reports

- The measurement report counts each of your decisions once and tells planned stops from crashes. An ending it can't explain reads as unknown. (#711)
- When a test fails and then passes on the same commit, Orchid shows both runs. It points to a missing dependency only when the failed run's log names one that your project declares. (#712)
- A worker's failed attempt is left out of the retry count only when every run that failed since it started also passed on the same commit, with no uncommitted changes. Before, one such run excused every later worker too. (#712)
- `orchid bug` commands hide secrets in the output they show, for bugs stored by earlier versions too. Issues Orchid files on GitHub hide them as well.

### Broken configuration

- When `orchid.config.json` has a mistake, Discord keeps posting your questions, and `orchid status`, `orchid resume`, the Idle commands and the dashboard keep working. Each names the mistake. (#432)

### Current limits

- Orchid does not look inside a script for the files it deletes. A snapshot is taken before each agent command. It leaves out ignored files such as `.env`, files over the size limit and nested git repositories.
- A repository that uses SHA-256 object names can't be snapshotted, so deletes of uncommitted work there are always refused.
- The first look at a repository with 20,000 new files took 23 seconds.

## 0.7.0 - 2026-12-22

You can now start a project from the terminal, give Orchid one written brief and approve the first work without Discord. After a restart, Orchid plans the tasks you accepted with the examples from your release answer in view. (#491, #495)

Install the newest release with `npm install -g "github:cascadingdynamo/orchid#semver:*"`. Check it with `orchid --version`. GitHub lists Orchid’s releases as pre-releases until v1. (#560)

### Getting started

- Run `orchid --help` for first steps and daily commands. With Orchid stopped, use [`orchid plan brief <file>`](https://github.com/cascadingdynamo/orchid/blob/v0.7.0/docs/guide/direction.md#the-first-plan) in your terminal. Accept, edit or skip each answer, then run `orchid plan apply`. Keep secrets out of the brief. Orchid shares your chosen answers with Claude and writes the purpose and exclusions to your roadmap. (#491, #559)
- On Windows, follow the [WSL2 instructions](https://github.com/cascadingdynamo/orchid/blob/v0.7.0/README.md#windows-with-wsl2) before installing. The first check works even when a Windows launcher cannot find Node. Setup and doctor warn about mixed installations. (#551)
- `orchid skills` separates skills from installed plugins and explains how to get a missing plugin. Setup, doctor and the supervisor use the active Claude Code configuration folder. (#542, #561)
- The [Discord guide](https://github.com/cascadingdynamo/orchid/blob/v0.7.0/docs/guide/discord.md) explains which actions need Discord, how long setup takes, what it costs and what leaves your machine. It shows where to save the settings once. (#569, #570)
- From a second terminal, `orchid dashboard` reports the running page separately from your saved setting. Use `orchid dashboard --open` to sign in locally. The page explains who is waiting, available actions and usage limits. (#558, #571)

### Keeping your decisions

- Tell Orchid a standing preference, such as `orchid preference "Always report roadmap progress as X of Y."` while stopped. The next session uses the new choice. Project choices can override shared ones, and workers can have their own. Preferences never grant permissions or change verification rules. (#424)
- Plans need testable completion criteria. Orchid keeps the agreed checks and acceptance criteria when a task becomes ready. Workers keep them across context changes. After a successful sync, the orchestrator sees material changes to the issue. (#423)
- Add a [marked list](https://github.com/cascadingdynamo/orchid/blob/v0.7.0/docs/guide/releases.md#release-commitments) for an exact release tag to check required and optional work. `orchid release next` lists outstanding commitments. Required items need a landing or your explicit decision. Projects without a list can release as before. Orchid also flags plan changes and notices removed milestones. (#422)
- Purpose changes identify their source. When you apply an adoption draft after answering setup questions, Orchid preserves the existing roadmap and explains where to find the unused draft. (#554, #557)
- More ordinary commands can use temporary paths made with `mktemp` or `$TMPDIR`. When Orchid cannot establish where a command writes, use the simpler form suggested in its reply. (#665)

### Upgrading and current limits

- An existing task without usable completion criteria can fail its self-check. Move it back to `planned`, add a testable bullet under `## Done when` in its plan and mark it ready again. Use the same steps to revise agreed criteria. (#423)
- The terminal running `orchid supervise --no-discord` shows progress. Stop with Ctrl+C, use the printed answer or approval command and start supervision again. The interactive terminal is planned for v0.8.
- Standing preferences recognize a limited set of English communication and workflow instructions. Check any notice about an older `roleNote` that Orchid cannot use. Use `orchid prompt` to see the orchestrator’s preferences. Worker-only choices appear in worker sessions.
- The WSL2 path checks were tested with mixed paths. A fresh WSL2 installation and a live Discord setup were outside this release’s local verification.

## 0.6.4 - 2026-12-17

### Changed

- Run one supervisor per project. A second `orchid supervise` now stops and explains which supervisor already has the project. (#274)
- Check tasks already in progress. Orchid now counts “Done when” items that begin with inline code. If it can’t read a plan’s checklist, it asks for a fix before the task becomes ready. (#639)
- By default, Orchid waits for approval of new libraries listed under `## Dependencies`. One answer covers that package across the project. A direct instruction such as “Use X” can count as approval. Orchid checks supported npm, Python, Cargo and Go manifests again before landing. (#641)
- Once you give a reason for accepting a warning on a particular line, later tasks in that stream won’t repeat it for the same rule, file and unchanged code. (#636)

### Added

- The supervisor shows when work needs your answer. If Idle is on, the resume message tells you how to turn it off. (#539, #538, #541)
- The Discord board and `/orchid status` show when each worker started its current activity or was last active. Worker starts now produce one notice. Repeating an identical verification report no longer counts as another failure. (#635)

### Fixed

- Orchid follows mixed quoting in write paths and lets workers restore backups from their temporary folder. It still asks before overwriting uncommitted work. If it can’t follow a path, it explains what to spell out. (#634)
- Orchid checks commands inside timing wrappers and literal trap actions. It tracks folder changes under `time -p` and refuses shell settings that would run commands it can’t check. (#671, #682)
- Long filenames and link errors no longer interrupt the permission check. If Orchid can’t finish the check, it refuses the request. (#678)
- Setup completes the local steps it can before asking you to sign in. JavaScript-only projects no longer get a TypeScript plugin request just because they have a package manifest. Plugin instructions include the marketplace step. (#556, #567, #566)
- After a crash, the next start reconciles worker records and checks for surviving session processes. On macOS, Orchid also looks for commands left behind in worker folders and holds a folder if it can’t safely clear it. (#274, #661, #685)
- If Orchid restores protected settings while running, it turns on Idle. One notice names the settings and explains how to edit `orchid.config.json` while stopped and resume work. (#563)
- Orchid masks common credentials in command previews, alerts, approval questions, run events and GitHub landing comments. (#508)
- Startup and background forge calls have deadlines. If publication times out, check the releases page before creating another release. (#526, #686)
- Task completion reuses Git reads within one decision. On macOS, an unchanged snapshot index no longer triggers repeated rebuilds. (#662, #667)
- On large context windows, Orchid waits until at least 150,000 tokens before clearing at a task boundary when the configured threshold allows it. (#637)
- Orchid records its own self-check for tasks that merge main. `orchid next` can queue fixes to the same source file on one stream so they land together. (#638)
- `orchid agent start` prints “Refused” just once when Idle or the worker pool blocks a start. Goal questions no longer double their punctuation. (#334, #543)
- A package installed inside another repository now reports only its own version. An Orchid checkout still shows its commit. (#677)

### Known issues

- Keep secrets out of command lines. Exact run commands remain in the local ledger for evidence matching. Masking does not rewrite old records or cover every credential format.
- On macOS, a detached manual job in a worker folder during the same session may be mistaken for worker activity. Run manual background work in a separate folder.
- Dependency checks cover common TOML declarations. Vendored code and unsupported manifests still need manual review.

## 0.6.3 - 2026-12-12

### Changed

- Sandboxed workers can run any program or shell form Orchid can parse inside their own worktree. The orchestrator, restricted mode, Windows and a narrowed `workerBash` keep the strict list. `orchid doctor` shows which applies. (#598, #599)
- Review findings no longer loop until a clean round. Each finding goes to the inbox for a decision. (#623)
- A stream lands only after it contains current main. If main has moved, main is merged in and checks re-run. A hand-fixed conflict needs a new ✅. (#622)
- Deleting a `.env` at any depth asks first (excluding `node_modules` and tracked `.env.example`).
- A sandboxed worker's delete that Orchid can't resolve (`rm "$f"`, `dd`, `unzip`, …) is refused with advice instead of asking the owner.
- Fix tasks are ranked: the owner's request and the owner's forge issues first, incidental work after. (#624)

### Added

- `orchid network allow <host>` and a "Let agents reach <host>" button. (#596)
- `orchid plan draft-answer`: accept a drafted setup answer in one press. (#621)
- `orchid task selfcheck` and `orchid task verify` accept `--file -` (stdin). (#610)
- After a task's check on main fails three times, Orchid asks whether to close it anyway. The notice lists what was left unverified.
- The Discord board shows one line per worker: working, waiting or stopped, and when it last acted. (#600)

### Fixed

- Pressing Run on a question, promoting a task, or answering while stopped didn't reach the orchestrator. (#594, #595)
- The orchestrator replied twice to an answer given while Orchid was stopped. (#540)
- Owner decisions lost to a failed turn or crash weren't resent.
- Approvals were lost on restart. Now an unused Allow carries over once, for the same command in the same folder. (#615, #617)
- Approving a network request had no effect. (#596)
- A new project's first worker couldn't install packages. (#597)
- Workers couldn't reach their network after a manifest change. (#331)
- Ordinary file writes and look-around commands were refused, sometimes twice for different reasons. (#598, #599, #617)
- Sandbox placeholders appeared as untracked files in `git status`. (#601)
- The worker sandbox failed to start when a hidden socket folder vanished (Linux). (#629)
- Agents could list and message the owner's other Claude Code sessions. (#602)
- Orchid read its own "roadmap done" as tampering and went Idle. (#608)
- Without a forge, finished work couldn't reach main without a manual merge. Now Orchid merges into local main on the owner's ✅. (#609)
- A plan could change what the owner asked for unnoticed. (#620)
- Standalone requested work couldn't be marked complete. (#621)
- Maintenance mode toggled every minute.
- Every merge queued a sync task for every other stream. Worktree cleanup warned. (#622)
- A worker waiting for the owner left its task stuck. (#615)
- `orchid next` said "The roadmap may be done" on an empty roadmap. (#490)
- `orchid update` printed nothing for an approved update that was already installed, and reported an older branch as up to date. (#603)
- `orchid update` suggested running `orchid init` inside Orchid's own install. (#604)
- Ctrl-C twice left the running record and lock behind. (#580)
- `orchid status` reported a healthy worker as uncheckable.
- A worker's report was lost on an API error.
- `orchid docs check` ran git once per doc.

### Known issues

- Some safe commands are still refused: temp paths held in variables, mixed quoting earlier on the line, and writes after a `cd` in the agent's own scratch folder. This happened 8 times in a 47-minute test run (15 in v0.6.2's run). (#634)
- One event can produce up to three Discord posts. Progress while a worker runs is hard to see. (#635)
- The same warning repeats for each task touching a file. (#636)
- The orchestrator clears its context at 15% of a large window. (#637)
- Auto-added sync tasks can't record a self-check. (#638)
- `orchid task selfcheck` misreads a Done-when line that starts with inline code. (#639)
- With a forge, local landing requires `merge.requirePr: false`. Commits touching Git LFS files need a manual merge.

Release-gate test run: #605.

## 0.6.2 - 2026-12-11

### Fixed

- False stops in orchid update and the first-commit instructions (#592) (e843bcf)

## 0.6.1 - 2026-12-11

A patch release with bug fixes only (prerelease). Known limitations and how this release was verified: [v0.6.1 release notes](https://github.com/cascadingdynamo/orchid/releases/tag/v0.6.1).

### Before you upgrade

- **Override questions asked before the upgrade are asked again.** An override question (selfcheck, finding test, close check) asked before you upgraded no longer counts. Orchid asks it again, once, the next time that gate runs. A yes now covers only the exact commit it was asked about (#451).
- **Projects that already land on `main` stay on `main`.** Orchid now works out your base branch instead of assuming `main` (see below). If a project Orchid already manages (it has a ledger) lands on `main` but git now points at another branch, Orchid keeps `main` and tells you once how to switch (#497).
- **`orchid plan apply` is owner-only.** Run it in your own terminal while Orchid is stopped. Run by an agent, or from another terminal while Orchid has agents running, it writes nothing and says that Orchid applies your answers itself within a minute (#506).
- **The running-Orchid record moved.** It was at `~/.config/orchid/running-dir`; it now follows `XDG_CONFIG_HOME` (`%APPDATA%\orchid` on Windows). If your service sets `XDG_CONFIG_HOME` and your shell doesn't, `orchid dashboard` and `orchid doctor` in that shell won't find the running Orchid. Set the same value in both (#499).
- **A task's implementer that ends without reporting done counts as a failed attempt** (#518).

### Getting started and project setup

- **Projects whose main branch isn't called `main` work.** Orchid reads your base branch from `merge.base`, then `release.branch`, then git itself (the remote's default branch, the only local branch, or the branch of the first commit), and remembers it in `.orchid/base-branch.json`. A plain `git init` repository on `master` now works, and `orchid setup` runs a plain `git init`, so your own `init.defaultBranch` setting is used. If the config names a branch the repository doesn't have, `orchid supervise` stops and tells you which setting to fix. (#497, PR #513)
- **Workers run in projects with long paths.** A worker's temporary folder sat inside the project, so in a deeply nested project the sandbox's socket paths went over the 108-byte limit for a socket path and every command the worker ran failed. Temporary folders now live under the system temp folder (`orchid-tmp-<uid>/<project>/<agent>`). A sandbox that still fails to start ends the worker as failed, with the cause. Tested on a 166-character project path with spaces. (#498, PR #510)
- **Two Orchids on one machine no longer overwrite each other's running record.** `orchid supervise` ignored `XDG_CONFIG_HOME` when saving where its private folder is, so two instances shared one record. Each now keeps its own, removes it on every normal stop (so `orchid doctor` no longer warns about a stale record after Ctrl-C), and only trusts a record that names its own folder and whose process is running `orchid supervise`. (part of #495, PR #499)

### Using Orchid without Discord

- **The supervise window shows your questions and how to answer them.** Without Discord, each question appears once, set apart and marked `>>`, with the exact command to answer it. Each start lists the questions still open, and `orchid question list` shows them too. Other lines that need you (halted, paused, alerts) also start with `>>`. The question Orchid asks when a worker's sandbox is on hold says what to do for that cause. When Orchid refuses an agent's command, the window shows one line and the full text goes to `supervise.log`. (part of #495, PR #503)
- **The orchestrator's instructions match your setup.** Without Discord it no longer tells you to press buttons or read threads; it tells you to stop Orchid, answer, and start it again. Its list of allowed shell programs now comes from the same rules that check them, and when one of its shell lines is refused, it names the program that was refused and says that none of the line ran. (part of #495, PR #505)

You still can't answer while Orchid runs in the terminal. See Known limitations.

### Reliability

- **Git works in sandboxed clones.** Claude Code's sandbox leaves an empty `.git/objects/info/alternates` file in each clone, and Orchid refused to run git there. Passing test runs were reported as a dirty tree, and a stream's commit never left its worktree. Orchid now accepts a missing or empty alternates file and still refuses any other content. (#537, PR #573)
- **A broken worker sandbox gives you one hold and one question, not a retry loop.** The task is held with the cause shown and Orchid asks you one question. In the terminal that's one line ending in `orchid question answer N "Fixed, check again"`. Nothing starts the task again (no retry, 🔁, `orchid next` or fresh agent) until a re-check passes. A re-check runs when `orchid supervise` starts or after you answer. The held task keeps its worktree and its retry budget, and a sandbox failure doesn't count as a failed attempt. Orchid also no longer reports its own orchestrator worktree as an orphan. (#500, #521, PR #518; #498, PR #510)
- **Backups no longer miss a same-size edit.** A backup could miss an edit that kept a file's size and happened in the same second as the previous snapshot. Clone mirrors have had this problem since v0.1.0. Snapshots would have had it only after the git sandbox change below (#573), and no release shipped that change without this fix, so released snapshots never had it. (#586, PR #587)
- **Watch-only setups stay running.** `orchid supervise` with only watch-only projects (`"supervise": false`) used to exit straight away with "unsettled top-level await", and the keeper gave up after five restarts. It now runs until you stop it, and still exits with code 1 if it fails after starting. (#515, PR #528)
- **Ctrl-C stops Orchid cleanly.** One Ctrl-C could reach the supervise process twice when it ran under the keeper. The second copy killed it partway through stopping, left its lock behind and got the session marked as crashed on the next start. Copies within one second now count as one press; a second deliberate press says "Still stopping…", and a third forces an exit. (#517, PR #523)
- **Waiting for the ledger is first come, first served.** A process that released the ledger lease could take it back on its next call, before waiting processes got a turn, until their wait ran out with LEASE_WAIT. Waiters now queue in order, so a busy process can't starve them. (#549, PR #555)
- **A file that isn't a regular file no longer hangs Orchid.** If ROADMAP.md, `orchid.config.json`, a plan or a notes file was a named pipe, Orchid hung at start or on its once-a-minute pass. If one is a folder, you now get a clear setup problem at start, or one notice while Orchid runs. (#514, PR #522)
- **Conflict checks ignore your global merge drivers and your `generated` paths.** A merge driver in your global git config switched off conflict detection for every project, and files you declared as `generated` still counted as conflicts. Orchid's trial merges now run no merge driver and respect your `generated` paths. (#473, #475, PR #486)
- **A dropped stream can't be brought back over another stream's folder.** If stream X was dropped and stream Y then took a folder inside X's, reopening X (`orchid stream update x --status open`, or the owner watch putting it back) used to revive it around Y. Adding, reopening and putting back a stream now all use the same check, which follows links and ignores letter case where the disk does. The refusal names the other stream and its folder. (#410, PR #485)
- **Only the latest result of each CI check counts.** On GitHub, GitLab and Gitea, only the latest result of each check now counts. An old pass no longer outweighs a newer failure at the merge gate, and an old failure no longer outweighs a passing rerun in `orchid ci sync`. The merge gate, release gate, `orchid ci sync` and cancelled-run handling all use this rule. A rerun that no CI runner picked up after a failed run now reads "no runner took", not "failed", and gets the one automatic rerun. A part of a joined required check that no runner picked up is also rerun once; it used to fail the whole check, so the PR was treated as failed and never rerun. GitLab statuses are read up to 20 pages; past that the check counts as not green and says why. GitLab has one remaining gap; see Known limitations. (#446, PR #479; #527, PR #530)

### Security and owner authority

- **Agents can't make your decisions for you.** An agent running `orchid plan apply`, or answering a question as you, is now refused and writes nothing. Before, the orchestrator could set the purpose as if you had; Orchid then undid that change, and your own answer was lost ("Purpose: not set"). Answers you give in your own terminal (with Orchid stopped) or in Discord (while it runs) are kept across restarts and applied once, even if Orchid stops partway through applying one. If something other than Orchid writes a goal, purpose or plan entry straight into the ledger, Orchid puts back the original in full (for the purpose, its ROADMAP.md section too), so your real Accept still applies and the task under it isn't dropped. A task you accept while its goal still waits for you now waits with it instead of being dropped. Two gaps remain (#550, #563); see Known limitations. (#507, PR #506)
- **A yes to an override can't be reused.** A worker could quote another commit's key in its reason and reuse your yes. An override yes now counts only for the exact commit it was asked about. (#451, PR #477)
- **A roadmap kept outside the top folder is protected.** With a setting like `"roadmap": "docs/ROADMAP.md"`, an agent's shell could edit the file the orchestrator plans from, because the write rules only protected `ROADMAP.md` at the top level. All checks now read one list, and `roadmap` can only be set by you. An agent that edits the config also can't change where Orchid restores a purpose an agent changed. (#343, PR #487)
- **Orchid's own git can't be pointed outside an agent's folder.** Every git command Orchid runs on an agent's folder (fetching its commits, snapshots, status, restore) now runs in a small sandbox that can see only that folder and has no network. An agent that swaps a folder for a link mid-read can no longer get Orchid to copy another repository, your `~/.ssh` or another worker's snapshot. A non-empty `alternates` file, a `commondir` file, grafts and links inside the git folder are refused. On Windows, which has no OS sandbox, Orchid copies the git files without following links and reads the copy. Each such git command takes about 15 ms longer; a snapshot with changes takes about 0.2 s. (#537, PR #573)
- **Agents can't reach your terminal multiplexer (Linux).** A sandboxed agent could reach your tmux, screen or zellij server and type into your panes. Sockets you own in /tmp, /var/tmp, /dev/shm and /run, folders holding them, the sockets named in `TMUX` or `KITTY_LISTEN_ON`, and the multiplexers' own folders are now hidden from every agent sandbox. Sockets elsewhere in your home folder aren't searched; list those in `extraDenyRead`. Each sandbox setup takes about 0.1 s longer on a busy /tmp. (#536, PR #546)
- **The orchestrator can't reach workers' sockets in short-path projects.** In projects with short paths, Orchid keeps sockets inside the project (`.orchid/run`), and there the orchestrator could reach a worker's sockets. One list of socket locations now decides both where sockets go and what is hidden. (#393, PR #482)
- **`/proc` refusals give the same reason on every host.** The `/proc` rule now decides by name, before glob expansion and link checks. `Glob /proc/*/environ` used to be refused as "matches more than 512 entries" on a busy host, and `Read /proc/<pid>/cwd/x` as "holds the owner's credentials"; both now get the `/proc` reason. Five spellings that used to get through, such as `/pro[c]/self/environ` and `{/proc/self,/x}/environ`, are now refused. (#447, PR #492)
- **Agents can't use your questions to get you to run a command.** An agent's question is refused if its text, options, recommendation, reason or "unblocks" field contains a command. Only Orchid's own fixed wording may quote one. (part of #495, PR #503)

### Orchid's own CI and tests

These don't change how Orchid behaves, but they make its releases more trustworthy:

- A PR marked ready seconds after a push now gets its full CI checks. CI read the draft state and labels from the triggering event, which could be out of date. (#476, PR #478)
- Windows tests run in three parts, so each stays within its time budget. (part of #336, PR #533)
- A new test harness drives the real `orchid supervise --no-discord` in a terminal at two sizes on Linux, macOS and Windows, with only the AI model replaced. Known terminal problems are recorded as expected failures. (part of #544, PR #575)
- Several tests that failed at random were fixed at the cause: a time limit in the regular-file tests, the module-load test (47 s down to 10 s), the lease tests, and an `orchid share` test whose random data looked like an archive in about 1 run in 4,000. The lease test now also says why a competing process failed. (PR #577; part of #421, PR #582; #583, PR #584; #511, part of #549, PR #553)

## 0.6.0 - 2026-12-10

### Added

- Working hours, and Maintenance as the name for roadmap-done Idle (#426) (2502a04)
- Finish before starting: integration pressure slows only the new work that worsens it (#427) (1538d0f)
- **models:** Models per role with floors for critical work, recorded and shown (#256) (#276) (316438d)
- Shared foundations are announced to the work they reach, land first, and batches keep to one tier (#339 P7, P9) (#452) (311d9a7)
- Costly CI waits for a landing candidate; Orchid cancels its own superseded runs by commit (#339 P4, P5) (#445) (da51222)
- Findings keep their tests, round 3 turns to the class, boundary plans name their class (#339 P2, P3, P1) (#449) (67a95c8)
- A required job no runner took is rerun once, then shown as an infrastructure blocker (#260) (#460) (4e4ff7a)
- **streams:** Orchid next offers one finish action for a stuck PR (#428) (#466) (6f338f5)
- **streams:** Real conflicts between Orchid's own PRs hold work, shared files alone don't (#429) (#469) (c855f96)
- A clean, unrelated main merge keeps the passed pre-merge review (#339 P6) (#467) (b99f062)

### Fixed

- **db:** Every transaction goes through one counted entry point (#406) (82dab34)
- **daemon:** Socket paths fit the host's limit (#387) (8440a30)
- **jobs:** One rule decides whether Orchid runs on CI (#409) (516dffd)
- Caches answer only while their inputs are unchanged (#324) (#369) (f2d5745)
- **streams:** The owner watch revives a stream only by the place and branch rule (#400) (426446c)
- **sandbox:** Workers can't read the owner's other projects (#408) (0b47023)
- **git:** Every git process is timed and checked (#382) (fee589b)
- **authority:** Protected paths follow symlinks, match case, and cover Grep/Glob and glob words (#226) (#230) (ff813b9)
- **git:** One read of the owner's git config per answer, one for every place without an includeIf (#437) (#441) (8a21a81)
- **backup:** Never snapshot Orchid's own folder, whatever .gitignore says (#457) (#458) (c8ac997)
- **db:** A write waits while other writers keep committing (#438) (#443) (3c01c22)
- **streams:** Finishing floor cut once, wait records age by land passes (#434) (#459) (64ea693)
- **streams:** A job Orchid cancelled reads as Orchid's cancellation while another check still runs (#461) (#468) (0f93874)
- Generated files stop conflicting: derived decisions index, rebuilt dist-only merges (#329, #339 P8) (#463) (86211d6)
- A first run with no commits or no git identity says what to run (#489) (#493) (ca87429)
- **update:** Act on an update record only while it's current (#488) (#529) (68e6075)

### Performance

- **authority:** One look at the disk per decision, each path read once (#442) (#450) (2ae7609)

## 0.5.3 - 2026-12-09

### Fixed

- **streams:** One place and branch rule for every stream write; diagnostics only read (#332) (#372) (c431c1e)

## 0.5.2 - 2026-12-09

### Fixed

- **tests:** Host- and load-independent tests, with a time budget guard (#354, #218, #336, #344, #320, #193) (#356) (06473db)
- **git:** A failed git read is a failure, never 'nothing changed' (#322, #307) (#359) (ff7736a)
- **tests:** Hook timeouts follow the time budget (#373) (4c6d5fe)

## 0.5.1 - 2026-12-09

### Fixed

- **git:** Keep agent-controlled git config out of Orchid's git (#228, #239, #240) (#283) (9a2b0d5)
- **review:** Every area that feeds a security decision is held before merge (#340) (#349) (636a2b2)
- **authority:** Identity and lane come from Orchid's records, not the caller (#318, #309, #315) (#351) (407e044)
- **git:** The daemon never acts through what agents control (#201, #237, #273, #306, #333, #341) (#352) (7279dd6)
- **tests:** The isolation guard covers the main checkout from any worktree (#358) (af96e57)

## 0.5.0 - 2026-12-09

### Added

- **context:** Bounded initial context for fresh sessions (#277) (0350dc2)
- **supervisor:** One session per worker with its own sandbox and socket (#234) (1621efd)
- Approve once: goal with its tasks, fix follow-ups, one high-risk approval, high risk defined (D1–D4) (#301) (27bd449)

### Fixed

- **adopt:** Draft only what the project's evidence supports (#262) (3c74c08)
- Worker starts, release takeover messages, plan pieces and bug-report lanes (#282) (f15f8e0)
- I/O robustness: CRLF project text, share scanning, closed output pipes (#288) (0aa75df)
- Ledger and harness batch: shared opener for the lock copy, typed gate names, no per-stream scans, defensive row parse (#323) (5d50769)
- **skills:** Skills work in supervised sessions without wider powers (#296) (cb4c30f)
- Merge holds and done gates fail closed on a failed diff; place the reviewer claim (#308) (e8ac06e)
- Dashboard private files, wrong-key holds on shutdown, release-tree sweep race (#303) (8da8312)
- Exact file identity and per-worker test temp folders (Windows red on main) (#338) (201753a)

### Performance

- **backup:** Fewer git processes per judged command and per launch (#312) (252f78f)

## 0.4.0 - 2026-12-08

### Breaking

- **usage:** Pacing off switch, higher hard limit, spend-until-reset, and naming what holds work back (#232) (#245) (29e9430)

### Added

- **docs:** Warn when an area is more than three reads from the entry file (#101) (#207) (3d096c8)
- **measure:** Harness measurement tooling and task fixtures (#107, part A) (#214) (c13d2f5)
- **spikes:** Short exploration tasks that never land, with shared artifacts (#136) (#212) (ee1d1f5)
- **billing:** API billing with a monthly spending budget (#142) (#215) (732fd74)
- **dashboard:** Optional LAN dashboard with login and an off switch (#163) (#236) (563604c)

### Fixed

- **account:** Supervisors under the daemon reach the account database (#216) (#220) (3179c4a)
- **macos:** Make the macOS test jobs pass (#217) (#219) (38cfb6c)
- **authority:** Hide a custom account database from agents (#221) (#225) (fe6758e)
- **authority:** Windows long paths, .exe names and system git config (#180) (#183) (9552793)
- **billing:** Close the turn-end spend window, exact tests, plain alerts (#223) (#227) (cf6a14e)
- **share:** Scan stubbed zips with trailing bytes and unknown tar types (#222) (#224) (f441cfb)
- **git:** Keep the no-hooks folder where agents can't write (#184) (#238) (1141150)

## 0.3.0 - 2026-12-08

### Added

- **direction:** Plan from the owner's intent, approved piece by piece (#97) (#205) (1823a95)
- **archive:** List what points at a path before archiving it (#98) (#209) (347d873)
- **docs:** Doc-map areas say what a change hits and doesn't (#100) (#206) (51f70b3)

### Fixed

- **archive:** Refuse case-only name collisions in adopt and archive moves (#99) (#202) (561d9c6)
- **authority:** Git's writes are judged, and a line that runs git is literal-only (#164) (#199) (18853ca)

## 0.2.0 - 2026-12-08

### Added

- **idle:** Orchid stops by itself when the roadmap is done (#172) (630bea6)
- **review:** Independent review before merge for critical areas (#110) (#181) (4483dc8)
- **dashboard:** Redesigned dashboard with owner-only actions (#161, #23) (#189) (085e28b)
- **harness:** Mechanisms earn their place, rules 4–9 (#103) (#192) (ef91e1c)
- **daemon:** Bound socket identity and one-session sandbox plan (#106 steps 1–3) (#194) (439c46f)
- **forge:** Orchid uses a narrow GitHub token from the secrets file (#80) (#200) (ca994ff)

### Fixed

- Windows tests green (#16) (#157) (b86ccaf)
- **release:** Bump every version file and test the bumped tree (#190) (9285246)
- **supervisor:** Timers stop before the ledger closes; tests fail on leaked handles (#178) (#197) (3a8a39a)

## 0.1.0 - 2026-12-08

### Added

- **maintenance:** Budgets and ratchets, spikes, exceptions, sweep, poll, standards (wip, untested) (4327453)
- **maintenance:** Tests, weekly sweep in the daemon, maintenance share in next, handoff redo-better warning (bf9346b)
- **docs:** Doc staleness and size checks after another project (covered code, references, generated sections, verified markers, hubs, orphans, growth) (884d881)
- **setup:** Orchid setup wizard, orchid doctor, secrets file outside repos, install from GitHub (2909684)
- **release:** Versions from commits, configurable per project, and orchid release (d8c3cbf)
- **discord:** Keep channel ids and put Orchid's channels in a category (28b689c)
- Share one Claude account across projects: readings, limits, fair slot shares, cross-project status (6f6b158)
- **identity:** Icons and images in the catalog, search notes for assets and tokens, look tests and screenshots for UI work (001381b)
- **setup:** Offer git init and a first commit; link git installers (014b1ea)
- **update:** Follow release tags, support npm installs, offer new releases as a question (6517d28)
- **setup:** Orchid adopt drafts Orchid for an existing project (b7bdcbb)
- **forge:** GitLab via glab and Gitea/Forgejo via tea beside GitHub; later hosts on the roadmap (c222365)
- **release:** Release.enabled switch; orchid adopt drafts versioning off (95dd86e)
- **docs:** Lean retrieval: descriptions, docs find, section-steered reads, area notes, one decision per file (ce54d46)
- **intake:** Specs for features, foundations and large tasks; acceptance criteria map to tests (6cb5015)
- **gates:** The warn-mode standard: specific warnings at the moment of action, a logged reason to go past, deduped per task and spot (4e79310)
- **review:** Modularity and comment hygiene checks, at the moment of writing and at done (ba692c2)
- **setup:** Principles doc, adopt foundations for the worst spots; docs and decisions for building well (2ac43ed)
- Scheduled jobs, sandboxed streams, skill management, archive-not-delete, recall, decisions as data (b23e10b)
- **schedule:** Forecast usage per limit window and warn days ahead; reserve usage for a job; learn the 5-hour to weekly ratio (f40a269)
- **streams:** Land streams on main only through a PR with green CI (#45) (214e847)
- **adr:** Refuse a second open ADR for one task or topic; add adr amend (22126fe)
- **forge:** Orchid issues show and orchid pr show for agents (9aed2ce)
- **ledger:** One question per decision, owner actions, no silent defaults (7385b0d)
- **discord:** Acknowledge owner messages, Waiting on you, action buttons, links (f691855)
- **git:** Clean up merged branches, archive idle unmerged ones (36552be)
- **streams:** Orchid merges its own finished streams (eccb3ff)
- **discord:** Link issue and PR numbers to their forge pages (b9edc5f)
- **git:** Record every removed branch and restore it with orchid branch restore (012c6fe)
- **streams:** Orchid stream revert opens a PR that undoes a landed stream (6d06e75)
- **discord:** Owner edits, answer links, change answer and notes in windows (d12149c)
- **streams:** A landed revert plans the reverted work again and reopens its issues (fe54543)
- Show the owner the pictures agents look at to check their work (#92) (05e8820)
- OS sandbox for agents, agents act through the daemon, protection against lost work (#93) (5b647a5)
- **pause:** A pause stops all Claude use, from Discord or the terminal, in one project or all (#138) (02bfac9)
- **jobs:** Admit test runs by measured free memory (#150) (#173) (c49b2bb)

### Fixed

- **install:** Use node:sqlite instead of better-sqlite3 so installs never compile (2e0387d)
- **sqlite:** No ExperimentalWarning on Node 22; ci: Windows runs but does not block yet (cb43cf1)
- **sqlite:** A failed rollback never hides the original error (b18748a)
- **setup:** Adopt drafts maxStreams from the lanes' minimum so loadConfig accepts it (55d00a9)
- **doctor:** A bad config is its own line, not a login problem (#20) (7c3d983)
- **setup:** Stop on a bad config before writing; doctor de-duplicates only the Config line (6d8188a)
- **install:** Commit dist/ so npm install -g github:cascadingdynamo/orchid works (3c776cc)
- **update:** Keeper test fails on install, docs avoid naming the removed build script (bdb6787)
- **streams:** Set up a fresh stream worktree once, through the queue, from worktreeSetup (2d87a86)
- **checks:** Code checks skip committed build output (dist/) (f7ee1ba)
- **streams:** Worktree setup claims the worktree, knows a re-added one, and never runs unprepared (c082d24)
- **streams:** A stale or dead setup claim is taken over, waiters name the claimant, stream setup says whose result it is (92678aa)
- **test:** Clear ORCHID_* and sandbox Orchid state for the whole suite (bug #3) (62405fe)
- **streams:** Setup claims get a heartbeat and an id; a holder that was taken over writes nothing and waits (d763e5d)
- **test:** Sandbox HOME, guard the main checkout's ledger, compare canonical paths (90d0d2c)
- **streams:** Narrow the landing config type; document the release CI gate (#45) (5dea372)
- **streams:** Workers may open PRs but not merge them (#45) (e336b7e)
- **streams:** Review fixes for PR-only landing (#45) (48eae08)
- **merge:** Hook allows everyday git, fails closed when too deep; milestone releases pass the CI gate (8c160fc)
- **hooks:** Skip heredoc bodies; check only the project repo; FETCH_HEAD and branch -f main origin/main are syncs (0d326e3)
- **usage:** Stale, reset and refusal-only readings never block for long (6c1f7b2)
- **github:** Never import decision records or epics as tasks (84cb84d)
- **streams:** Area routing never adds work to a finished stream (774aac2)
- **github:** Close an issue only once its work is on main (e8f3c1c)
- **adr:** Fall back to the decision files when the forge cannot list ADRs (52e2bbb)
- **permissions:** Read-only programs, && chains and read-only pipes for agents (9feed36)
- **usage:** Drop stale and future-dated readings before picking each window's newest (25c1710)
- **doctor:** Run claude auth status without the API key variables (#20) (e1cf0cd)
- **forge:** Find a Gitea PR past the first page, and read requested changes (2f2a835)
- **warnings:** Flag only what a branch adds, once, and resolve fixed findings (eb5d113)
- **prepare:** Renew the setup claim while a command runs; treat a corrupt setup record as absent (eaa0885)
- **discord:** Keep re-tagged posts archived, send status only when it changes (8d438fa)
- **shell:** One shell reader for permissions, the landing guard and the delete guard (9dc7c8e)
- **ledger:** Every answer consumer marks it acted on; relays persist across restarts (5b96083)
- **discord:** Keep queued owner messages across restarts (f08bb06)
- **permissions:** Read-only programs take only known-safe options, so GNU abbreviations cannot reach writing ones (e7f3b2b)
- **branches:** Tidy only Orchid's stream branches, never one with an open PR, and never call a branch without commits merged (ea57ab7)
- **record:** Judge landing by the commits a task made, not a red run's branch point (7ec3459)
- **discord:** An owner action runs once; a second press or a re-run after Change answer is refused (50a3d25)
- **discord:** Forget Waiting on you only on Unknown Message; stop tagging deleted posts and back off from archived or forbidden ones (c771c2a)
- **prompt:** Issues close once the work is on main, and Orchid writes the PR's links itself (d0ae996)
- **discord:** Keep the saved owner queue on restart; re-queue first and remove entries only as their turns finish (1fa31fc)
- **permissions:** Refuse rg --hostname-bin, which runs a program (846142a)
- **release:** Commit the CLI entry executable, and keep it so on every build (#90) (f649ed3)
- **cli:** Orchid --version and --help print nothing on stderr outside a git repo (#102) (cf2a1b3)
- Bring the PR 8 audit fixes to main (test-locally guide, plugin skill usage) (#104) (35e6014)
- **streams:** Refuse a place name with a leading dash, or one that is another stream's (60cebca)
- **supervisor:** Every fresh orchid supervise start says why it halted, and never "supervising" (490a3fb)
- **streams:** Stream update --worktree refuses another stream's place too (b6590cb)
- **supervisor:** A resume that cannot run answers with the reason, and limit and pause advice fits the surface (ba3f5a5)
- **daemon:** A call with no role or an unknown role runs as a worker, not the orchestrator (#112) (aca9ba1)
- **doctor:** Suggest worktreeSetup when a lockfile is present and the key is unset (2bb3827)
- **setup:** Blocking checks are a flag on each Check, not a name list (36f5553)
- Every module loads on its own (config defaults move to leaf modules) (#115) (7e04fc9)
- **streams:** Refuse a stream worktree inside the main checkout or another's place (9c756fc)
- **roadmap:** A reference's issue number matches only as a whole token (2a9d8c6)
- **bugs:** Orchid bug add takes plain-text reports of bugs that are not crashes (d8e17bf)
- **supervisor:** #alerts gets a refused sandbox once across restarts, and a halted limit resume says why (3904fea)
- **supervisor:** Every halt posts to chat once across restarts, through halt() (213ad6e)
- **checks:** Match generated-output folders by whole path segment, at any depth (#116) (5ed7b49)
- **bugs:** Plain reports that use an error word stay separate bugs (67df26a)
- **forge:** GitLab's review check reads reviewer states and open threads (#121) (c2995a0)
- **supervisor:** A halt says why on every start, and resume answers with the reason (#128) (c712155)
- Orchid stream notes prints a stream's notes; adopt counts a file tested when a test imports it (#134) (d9abe77)
- SSH remotes pass the FETCH_HEAD check; a reviewer leaves a verifying task alone (#135) (9fac185)
- A warn-mode gate finding no longer hides the blocking self-check (#147) (8bb569c)
- Detect and block a base the forge doesn't confirm (#89) (#148) (873c88b)
- Agents can't write Orchid's own state through tools, links or odd paths (#117) (#149) (26ab8dc)
- A halt counts as told only once the owner has it (#127) (#153) (9543a47)
- **release:** Leave user-listed names out of changelog and release notes (#159) (9e22888)
- **docs:** Working notes are advice; tracked docs always count (#162) (8a27cb4)
- **authority:** Protected paths hold across letter case and git targets (#166) (b6249bb)
- **release:** Tell pending releases apart by PR, not by tag (#175) (e6225dc)
