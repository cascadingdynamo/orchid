# Running a project day to day

<!-- orchid:description Scheduled jobs, sandboxed streams, what agents may run, skill management, archiving instead of deleting, recall, and decisions as data. -->

What Orchid does between tasks: jobs at set times, where stream commands run, which skills
agents have, what happens to files nobody needs, and how agents find what was already decided.
The reasons are in [the decisions](../decisions/README.md); what runs on its own, [here](actors.md).

## Scheduled jobs

Say when in plain words, and what to do:

```sh
orchid schedule add "every friday at 5pm" summary
orchid schedule add "every night" sweep
orchid schedule add "weekdays at 9:30" "triage the inbox and report what needs me" --size small
orchid schedule try "every monday and thursday at 8am"   # how Orchid reads it, and the next three runs
orchid schedule                                          # the jobs and when each runs next
```

Orchid reads the times in code, so the same words always mean the same times: "every night"
(02:00), "every morning" (08:00), "weekdays", "weekends", day names, "at 5pm", "at noon",
"every 6 hours", "hourly". Times are in `timeZone` from orchid.config.json (an IANA name such as
`Europe/Berlin`), or the machine's. A job missed while Orchid was down runs once when it is back.

- `sweep` runs the health sweep; `summary` posts what happened since the last summary to #alerts
  (tasks built and landed, runs, questions, warnings gone past, held jobs). Both run in Orchid and use
  no Claude usage.
- Anything else is sent to the orchestrator as a message, so it uses Claude.

### Usage

Orchid looks ahead. Each minute, for every limit window Claude Code reports (the 5-hour
session, the week, and per-model weeks), it projects usage at each job's due time before that
window resets: what is used now, plus the burn rate so far in the window (streams included),
plus the jobs due before it, plus the job's own size. If a job would cross the hard limit in any
window, possibly days ahead (90% of the week used on Friday, reset on Sunday, a job on
Saturday), it asks in Discord: run anyway, reserve usage for it (streams slow down to leave
room until it has run), move it after that window resets, or skip. It asks once per job per
reset, and again only if the outlook gets worse. A job at risk in the 5-hour window can usually
just move to after that window resets.

At due time there is a last check: when usage is tight then, it asks run anyway, move it after
the reset, or skip. Nothing runs or is skipped without an answer.

Sizes are shares of the weekly limit. A full 5-hour window starts out as about a seventh of the
week (one session a day), and Orchid measures the real ratio from how the weekly reading moves
against the 5-hour one, since Anthropic can change it. That ratio translates between windows: a
job's size weighs about seven times as much in a 5-hour window as in the week.

- `--priority high` asks only at the usage limit; `normal` (default) when usage is behind pace;
  `low` also when a window is past 60%.
- `--size small|medium|large|extra-large` nudges that: a large job asks past 60% of a window,
  an extra-large one past 40% (and even at high priority when usage is behind pace), a small
  normal one only at the limit.

Orchid labels and relabels a repeating job's size from its runs, whoever set it, and notes
each change in #alerts. It measures each run first by the share of your plan's limit it used
(the rise over the hour after it ran, in whichever window it strained most, in weekly terms), so
sizes are relative to your plan, and by the tokens the orchestrator processed when there is no
share to go by. Going up is
easy: one run clearly over the current size. Going down needs more: the last five runs all at
least a size under it. Other work shares that hour, so the figures are rough: they are not
shown, and never used to skip a job. Skipped and deferred runs are logged and appear in the
summary.

### Usage pacing

Orchid opens fewer streams as your Claude usage climbs, so a busy week doesn't run into the
account's limit early. Three settings in `orchid.config.json` decide how:

- `usage.mode`:
  - `"pace"` (the default) compares how much of each limit is used with the time left before it
    resets. Ahead of an even pace, fewer streams open, and far ahead only the fix lane opens.
  - `"fixed"` ignores time: past `usage.softLimit` (0.75 when unset) it halves the streams and
    opens only the fix lane.
  - `"off"` doesn't pace at all. Only `usage.hardLimit` stops new streams.
- `usage.hardLimit` (default 0.9): at this share of any limit, no new streams open, whatever the
  mode. It can go up to 0.98. Orchid refuses anything higher: at 100% your account's usage limit
  stops every session, the orchestrator's too, until that limit resets. Earlier versions took up to 1, and a
  number in quotes. A config like that now fails to load, and `orchid doctor` says to set
  `usage.hardLimit` to 0.98 or lower, as a number.
- `usage.softLimit` (optional): the line for `"fixed"`, and in `"pace"` a floor that always slows
  streams. With `"off"` it does nothing, so Orchid refuses it there.

`orchid doctor` and `orchid setup` show the mode and the hard limit.

**Spend freely until the reset.** To use what's left of the week without editing the config, run
`orchid usage free-until-reset`, or `/orchid usage set:free` in Discord. Pacing is off, as with
`"off"`, until the next weekly reset, and then it ends by itself. The hard limit still applies.
`orchid usage paced` (or `set:paced`) ends it sooner. Only you can turn it on or off: agents are
refused. While it's on, `orchid status`, `orchid usage`, the Discord board and the dashboard say
so, with its end time. Orchid needs to have seen one usage reading first, to know when the
weekly limit resets.

**What holds work back.** When usage slows or stops streams, `orchid status`, `orchid stream
list`, `orchid usage`, `orchid next`, the Discord board and the dashboard all give the same
reason. The dashboard explains the effect on open streams in plain words. The detailed
reports also name the setting, the reading and what to change, for example: `Held by usage.mode
"pace": 87% of the weekly limit is used with 4.2 days left before it resets, ahead of an even
pace, so 1 stream, fix lane only. To use more before the reset, run orchid usage
free-until-reset or set usage.mode to "off".` The orchestrator reads it from `orchid next` and
passes it on when nothing can start.

### What `orchid next` picks first

`orchid next` looks in steps: first an open stream continues its own task, then a stream opens
for new work, then planned work gets planned. Within each step, it ranks critical work first, then
interrupted work, then work that serves your request or an accepted goal, then higher priority,
then the order tasks were added. Serving your request means you filed it, or it names your request
or a goal and isn't a promoted inbox item or a review finding. A task it depends on, and the
finish and merge-main tasks of its stream, count too. Priority orders work within each group, so
an agent's priority never puts its improvement ahead of your request. Work that can't start
doesn't hold anything back: while your request is blocked, an improvement still starts.

A ready task whose plan's Files name a source file that an open stream's tasks already change joins
that stream instead of opening one of its own (#638): two fixes to one source file in parallel
streams would each need main merged in after the other lands. Folders, globs and files most changes
share (anything under `docs/`, README, CHANGELOG, `package.json` and lockfiles) don't count. It
joins only a stream in its lane that is open (not waiting on another stream or on your answer), and
only within its tier (no low-risk task beside unfinished high-risk work). A critical task never
joins: it gets its own stream. Work in other files still opens its own stream and runs in parallel.

### Finish before starting

Usage pacing slows work when the account runs low. Integration pressure slows only the new work
that would make a backlog of Orchid's own unmerged PRs worse. It is a separate input to stream
opening and `orchid next`, never fix-only mode, and no lane is exempt from it: more bug-fix
streams can worsen a backlog too.

- **What counts.** Each pass, the land pass records why each of Orchid's PRs waits, by kind.
  Only waits Orchid can act on count: changes requested, open review findings, failed CI, a PR
  behind its branch, and fix rounds under way. Waits on a CI runner, a running check, the blind
  review or the owner are shown, but never slow new starts by themselves. A wait on others that
  lasts longer than 9 in 10 of this project's own landings counts too, because unmerged work
  piles up and can conflict. Other people's PRs are never counted: only Orchid's own streams.
  The same record marks a PR whose head was sent back as not ready to land, and cancels that
  head's CI runs, so a runner goes to work closer to landing ([Costly checks wait for a landing
  candidate](merging.md#costly-checks-wait-for-a-landing-candidate)).
- **Work that overlaps waits.** While any of Orchid's PRs is stuck, a new stream whose plan
  changes files that PR changes or works in, or whose task depends on a task in it, waits for it
  to land. Independent work still starts. Critical work keeps its exception.
- **Real conflicts, not shared files.** Two of Orchid's PRs that change the same file may still
  merge cleanly. At the end of each land pass, git merges each pair of Orchid's open PRs that
  share a file in memory (`git merge-tree`). The later PR of a pair that really conflicts waits on
  `conflict`. Like a stuck PR, it holds new work, but only work in the paths that conflict, not
  its other files or folders, and it takes no fix-round slot. A pair that merges cleanly holds
  nothing. Generated output (`dist/`, node_modules, minified `.js`, and the paths you declare in
  `generated`, which `orchid stream regenerate` rebuilds) never holds work and never makes a
  conflict real; everything else counts, the hand-written `docs/doc-map.json` included.
  Pairs that share no other file never run git. Each pair of heads is merged once and the answer
  is kept, so `orchid next`, status and later passes don't run git. A merge git can't make (a
  lock, a timeout, a git older than 2.40) leaves the pair with the hold by shared files, and is
  tried again after 2, 4, 8, then every 12 passes. A file both PRs change that their own
  `.gitattributes` keep from a text merge (`binary`, `-merge`) is a conflict. A pair is not merged
  while your attributes pick a merge driver your git config defines for a file the merge could
  merge; a driver no attribute picks there stops nothing
  ([sandbox](sandbox.md#merges-orchid-makes-to-find-conflicts)).
- **A floor for fix rounds.** When more PRs are stuck than this project normally has waiting at
  once, a slot is kept for each fix round they need (critical work is never held by it), and
  `orchid next` continues streams with an open PR before others. The norm is the project's own landing rate times its median time to
  land, over its last 20 landings. Until it has 3, the norm is half `maxStreams`. No threshold is
  a fixed count.
- **A finish action for a stuck PR.** Under integration pressure, `orchid next` may add one fix
  task to a stream when all of these hold:
  - one of Orchid's PRs has changes requested by a reviewer with write access, or open review
    warnings;
  - the PR is at its branch's head;
  - its stream's tasks are all done, and the land pass has looked at the PR since they were;
  - no critical task is waiting to open, and Orchid is not in Maintenance.

  Then `orchid next` tells the orchestrator to continue that stream. The task covers only that PR's
  open findings ([Work an agent may start without you](authority.md#work-an-agent-may-start-without-you)).
  Orchid adds one per PR head and at most 3 per PR, and tells you once at the last round. Nothing is
  offered for a stream that is not open, is a spike, or has no approved work done, nor for a PR
  Orchid did not open. Nothing is offered either when the PR waits only on CI, on reviews from
  outside, on open threads or on your no. Work an agent files with `orchid task add` still goes to
  the inbox (src/streams/finish.ts).
- **Other projects on the account.** A backlogged project wants only work that does not worsen
  its backlog, and its place in the line falls with how far past its norm it is. The slots it leaves go to
  other projects, except its fix-round floor, which no project's new work takes. The floor is never
  more than the project could run itself, nor more than its configured fair share of the account
  leaves, so one backlogged project can't starve the others. Both come back as its PRs land.
- **Old records don't hold work.** The land pass refreshes each PR's wait every pass. A record it
  has not refreshed for 3 passes (landing off, or the pass failing) is ignored, and a closed PR's
  record is cleared. Passes are counted, not minutes: while the daemon is stopped or the machine
  sleeps, records don't age.
- **Review and verification are unchanged.** Nothing here skips or shortens a review or a check.
- **Foundations and tiers.** A change to a shared foundation notes the open streams that also
  change it when it goes ready, and an idle stream takes work by area only while it holds none, so a
  low-risk task never joins a high-risk stream ([Foundations](building-well.md#foundations)).

`orchid status`, `orchid next` and the Discord board say it in one sentence, for example:
`Finishing first: 3 of Orchid's PRs are stuck, and this project usually has about 2 PRs waiting,
so new work in their files waits and 2 slots are kept to fix them. Other work still starts.`
A refused open names the PR and the file:
`O1 waits for PR #11 (parser) to land: both change src/parser/lexer.ts`. `orchid stream list` and
the Discord board show a finished stream's wait as "waiting on CI capacity" apart from "waiting on
review", "waiting on review fixes" and "CI failed".

### Readings that are old or left over

The stream cap comes from the last reading Claude Code gave for each window. While nothing
runs, nothing replaces a reading, so an old one could hold every stream forever. It cannot:

- A reading whose reset time has passed counts as a reset window (nothing used).
- A refusal with no reset time holds new streams for 15 minutes, then lets one probe session
  start, so a fresh reading replaces it.
- A reading older than its window (5 hours, 7 days), or `usage.maxReadingAgeHours` when set, is
  ignored. `orchid status` and `orchid stream list` list it as stale, with its age and project.

When usage slows or stops streams, the reason ends with the reading's age and the project
that reported it, such as "(reading 20 minutes old, from my-app)", so a real reading and a
leftover one look different. A real, current reading at the hard limit still stops new streams.

## Sandboxed streams

A stream's shell commands can run in a Docker container or on an SSH host instead of on this
machine. The agent, its edits and Orchid stay here; only commands move.

```json
{
  "sandboxes": {
    "box": { "kind": "docker", "image": "node:22", "network": "none" },
    "lab": { "kind": "ssh", "host": "build@lab.local", "path": "/srv/myapp" }
  },
  "sandbox": "box"
}
```

`sandbox` is the default for every stream; `orchid sandbox set <stream> lab|off|default` changes
one. Docker runs each command in a fresh `docker run --rm` with the worktree and repository
mounted at the same paths. SSH copies the worktree to `path` with rsync before the command and
copies results back after, never with `--delete` and never `.orchid/` either way; git commands stay local. `orchid` commands
always run here, and `orchid run` runs its command in the sandbox and keeps the result as
evidence. For an agent, that command (`docker run` or `ssh`) starts from the agent's own shell,
like every command `orchid run` runs for an agent. `orchid sandbox show <name> <command>` prints the command Orchid would run.

## Agent commands

The supervisor answers each Bash call itself. In the OS sandbox a worker runs any program, with
loops, variables and files made in its own worktree
([what stays refused](../decisions/2026-12-11-sandboxed-workers-run-any-program.md)). The list below
holds for the orchestrator, and for workers in restricted mode, on Windows, once you take a default
program off `workerBash`, or while a Claude Code settings file changes the sandbox (`sandbox.excludedCommands`, say; `orchid doctor` names it):

- Orchid itself, and the programs in `orchestratorBash` or `workerBash` (and `skillBash` while
  a skill that bundles code runs: a scripts or bin folder, or a script or executable beside its
  SKILL.md; a skill whose folder Orchid cannot find keeps `skillBash`, and one the session did not
  report loading gets none), with any arguments. A bare skill name is the user's skill before the
  project's, as in Claude Code; Orchid's and plugins' skills go by `<plugin>:<skill>` only. A skill runs from its Skill call until the orchestrator's
  turn ends, or for 10 minutes in a worker. Keep read-only programs out of these lists: listed,
  they lose the argument checks below.
- Read-only programs, with the arguments that keep them read-only: grep (its common options
  only), rg (not `--pre`, `-L`/`--follow`), head, tail, wc, cat, ls and du (not `-L`), find (its
  tests, `-maxdepth`, `-prune` and `-print`/`-print0`/`-printf`/`-ls` only), diff, cmp, comm, jq,
  sort (ordering options only), uniq (one input), `sed` that only prints (`sed -n '1,80p' f`),
  cut, tr, nl, column, stat, df, realpath, readlink, basename, dirname, pwd, which, echo,
  printf. In Claude Code's Bash tool `grep` and `find` run its own ugrep and bfs (on Windows too),
  so grep and find take only options that read the same there and in GNU's: no option that
  follows links (`grep -R`/`-S`, `find -L`/`-follow`), runs or deletes (`find -exec`, `-delete`,
  bfs's `-rm`), or writes (`find -fprint`, `-fls`). wc, du, sort and find don't take
  `--files0-from`, whose list of files Orchid can't see. jq
  takes only its common options (not `-L`/`--library-path`, `-f`/`--from-file` or `--run-tests`),
  and its program can't use `import`, `include`, `modulemeta`, `env` or `$ENV`: a module path
  reads any file, and the environment holds Orchid's. sort, uniq, sed and jq take only the options
  known to be safe, spelled in full: GNU tools accept any abbreviation (`--i` for `--in-place`), so
  anything unlisted is refused. sed's script is read command by command as sed reads it, and may
  only print (`p`, `=`, `l`, `q`, `d`, `n`, `N`, and `s` without its `w` or `e` flag); a regex bracket
  holding `/` is refused, since sed versions disagree on where that regex ends. awk is not
  allowed: its program can read and write any file and run commands.
- Chains of those with `&&`, `||` or `;` (`cd <dir> && git status && git log -3`), and pipes
  into read-only programs (`git log | head`, `grep -rn x src | sort | uniq -c`).
- Output redirects to `/dev/null`, and, for a worker, into its own worktree.

Refused, with the alternative named in the message: `$VAR`, `$( )`, backticks and other
expansions (put text in single quotes; put a script in a file in your worktree), subshells,
groups, loops and background jobs, writes elsewhere, `rm` (use `orchid archive`), network
tools (use WebFetch), and gh, glab or tea (use `orchid issues show <n>`, `orchid pr show <n>`
and `orchid stream pr`). The shared shell reader (src/shell) reads every command; anything it
cannot read is refused. A command that names your logins or Orchid's state is refused in every
mode, a wildcard or brace word too when what comes before the wildcard may lead there
(`cat ~/.ssh/id_*`, `cat {,~/.ssh/}id_rsa`) or when a path it matches on disk does (`cat in/*`
when that folder holds a link to `~/.netrc`), a bare name after `cd` (`cd ~ && cat .netrc`) or after an
option that moves the program (`git -C src diff ../../../.netrc /dev/null`), and grep or any
recursive reader over a folder that holds them (`grep token ~`, `diff ~ x`; [Who may do
what](authority.md)). grep's and rg's pattern is not a path (`grep -rn '~/' src` runs). diff
compares the files a link in a folder leads to, so give it `--no-dereference` to compare
folders.

An agent's `orchid` command is carried out by the daemon, over the socket named in
`ORCHID_DAEMON_SOCKET`, and only the project code it runs (`orchid run`, worktree setup, health
commands) comes back to the agent's shell: see
[Agents act through the daemon](authority.md#agents-act-through-the-daemon).

Edits are checked against one list of protected paths, by the supervisor and the PreToolUse
hook alike: see [Who may do what](authority.md#files-no-agent-edits).

Idle holds new workers the same way in both places: the supervisor's permission callback and the
PreToolUse hook refuse an Agent spawn while Orchid is idle, except in Maintenance (the roadmap-done Idle), where
a worker whose `[orchid:<id>]` tag names a reproduced bug or security task starts, and so does a fresh agent for a failed
fix worker ([Maintenance](actors.md#maintenance-when-the-roadmap-is-done)).

## Skills

Agents may write skills for this project's know-how, never general method, and never in
place of an installed skill such as Superpowers.

- A skill is named `orchid-<name>`. An agent drafts it in `.orchid/skills/drafts/<name>/SKILL.md`
  and runs `orchid skill propose <name> --extends <skill>` (or `--none-fits "why"` for a new
  one). You approve it on Discord; only then is it added to `.claude/skills/`. Writing into
  `.claude/skills/` directly is refused.
- A project keeps at most `skills.cap` (default 10) of its own skills. Past that, merge
  (`orchid skill merge <from> <into>`) or retire one first.
- `orchid skills` (and `/orchid skills`) lists the skills and plugins the last supervised session
  loaded, as its init message reported them. With no session yet it reads the disk and says the list
  is a guess. A skill turned off with `skillOverrides` is not listed. MCP servers that failed to start
  and plugins that did not load cleanly get one alert when they change, and a line each in
  `orchid doctor`.
- `orchid skills --usage` lists every skill with its source and how often agents used it. A
  skill you type as `/name` yourself is not counted (Claude Code does not run hooks for it).
- A skill Orchid added through an approved proposal gets one question when Orchid has seen no sign
  of use for `skills.retireAfterDays` (default 30). Signs of use are Skill calls, files written
  under it, or an update. The question shows what the skill is for, what Orchid saw, what is recalled
  about it, and what Orchid cannot see (a `/name` you type). Orchid recommends keeping it, and once
  you answer it never asks about that skill again. Plugins, your own skills (in `~/.claude/skills`
  or written into the project by you, `orchid-` name or not) and Orchid's bundled skills are never
  offered: retire one yourself with `orchid skill retire`.
- `orchid skill retire <name> --reason "..."` asks first. Approved, a project skill's folder and
  its residue move to the archive; a plugin is turned off for the project (`enabledPlugins`),
  its own files untouched. Residue is what the skill left: its usual output folders (such as
  docs/superpowers/), files agents wrote while using it, and settings that name it. Mentions
  in docs become a cleanup task. `orchid skill residue <name>` shows it without asking.
- `orchid skill disable|enable <name>` turns one skill off or on for the project
  (`skillOverrides` in `.claude/settings.local.json`). Claude Code does not let one plugin
  skill be turned off on its own; turn its plugin off instead. Orchid copies that file (and
  `CLAUDE.local.md`) into the orchestrator's place and a worker's place each time a session starts
  there, so a turned-off skill stays off for every agent; git in those places ignores the copies.
  A session that is already running keeps the settings it started with: a change reaches each
  agent at its next session.

## Archive, never delete

Orchid deletes nothing. Files that should go move to `.archive/<date>/<their path>`, with a line
in that folder's `ARCHIVED.md` saying why and who asked. An agent asks with
`orchid archive <paths> --reason "..."`; the files move when you approve on Discord. Your own
`orchid archive <paths> --reason "..." --now` moves them at once. An agent's `rm` or `git rm` of
a tracked file (read by the shared shell reader, so quoting, `cd` and `sh -c` count) is refused with that command instead (the `delete` gate, which blocks unless the
project sets it otherwise). Untracked scratch files are not affected. To restore a file, move
it back.

Before asking, Orchid searches the repo for what points at the paths, since it breaks when they
move: Markdown and HTML links, `./` and `../` paths resolved from the file that holds them,
symlinks, and config files (JSON, YAML, TOML, `.env`, `package.json` scripts, CI workflows) that
name the path or its file name (a match on the file name alone is marked "by file name only",
since it may mean another file of that name). The approval card lists each one (file, line and
kind), up to ten and then a count of the rest, or says no references were found in the repo.
It reads the files git lists (tracked, and untracked ones it doesn't ignore), skipping
`node_modules`, `.orchid`, the archive folder, binaries and files over 1 MB. It stops after
20,000 files or 2 seconds; then the card says how many files it searched and that there may be
more, never that none were found. Cron jobs, systemd units and other repos are out of its
sight, and the card says so.

A move whose target differs only in letter case from a name already in the archive folder (on
disk or tracked by git) is refused, naming both: on macOS and Windows `Old.md` and `old.md` are
the same file, so one would overwrite the other. If an approved request hits this, nothing
moves: #activity says once which files were not archived and why, `orchid archive apply` prints
the same, and `orchid archive list` shows the request as `blocked` with the reason.

## Recall

`orchid recall <topic>` answers "what do we already know about this?" in a few short lines,
each with where to read more:

```text
[decision] docs/decisions/2026-12-01-retries.md (2026-12-01): Job retries: Failed jobs retry three times with backoff.
  more: orchid docs find "Job retries"
[answer] #12 (2026-12-03): Should retries back off exponentially?: answer: yes, cap at five minutes
  more: orchid recall --show answer:#12
```

It searches tasks and their specs, your answers to questions, the reasons agents gave to go past
warnings, runs, checkpoints, stream notes, and the active decisions (superseded ones are left
out). `--source answer,decision` narrows it; `--show <source:ref>` prints one entry in full.

## Decisions as data

Each decision's frontmatter has `topic` (what question it settles, shared by decisions on the
same question), `status` (`active` or `superseded`) and, for a merged one, `supersedes`.

- `orchid docs check` flags a decision without a topic, and any two active decisions on the
  same topic.
- `orchid decisions check` also lists pairs with much the same text (no AI call; word overlap).
- An agent reads only the pair (`orchid decisions pair <a> <b>`) and judges it: distinct
  (`orchid decisions distinct <a> <b>`, so it stops being flagged), or the same or in conflict,
  in which case it drafts one merged decision and runs `orchid decisions merge <a> <b> --draft
  <file>`. Once you approve, the draft becomes the decision and the old ones are marked
  superseded and moved to the archive.
- `orchid adr add` first looks for active decisions the new one may repeat or contradict. An
  agent must merge, or give `--reason`.
