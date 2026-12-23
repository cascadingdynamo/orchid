# Commands

<!-- orchid:description Every orchid command with its one-line description, generated from the CLI. -->

Every `orchid` command, generated from the CLI by `orchid docs gen`. Run `orchid <command> --help` for its options.
In an agent's session these run in Orchid's daemon, sent over its socket; see
[Agents act through the daemon](authority.md#agents-act-through-the-daemon).

<!-- orchid:generated commands -->
- `orchid setup`: Set Orchid up for this project in a few answers: prerequisites, a preset, the Claude Code plugin, and Discord if you want it.
- `orchid adopt`: Bring Orchid to a project that already exists: read it, and draft a roadmap, doc areas, a release preset and a warn-mode config in .orchid/adopt/ for you to review. --apply copies them into place.
- `orchid doctor`: Check everything Orchid needs on this machine and in this project, with how to fix each problem.
- `orchid status`: Reconcile with git and live sessions, refresh STATE.md, and print the state.
- `orchid reconcile`: Compare the ledger with git worktrees and live sessions, and fix agent statuses.
- `orchid agent`: Register and update agents.
- `orchid agent register`: Add an agent to the ledger and print its id.
- `orchid agent update <id>`: Change an agent's fields. Only the options you pass change.
- `orchid agent show <id>`: Print one agent as JSON.
- `orchid agent start <id>`: Start a registered worker in a Claude Code session of its own, with its own sandbox (the orchestrator; needs orchid supervise). Its result comes back to you as a message.
- `orchid task`: Add and update tasks.
- `orchid task add <id> <title>`
- `orchid task kind <id> <kind>`: Set a task's kind: feature or foundation (both need a spec in the plan; a foundation also says what it unblocks and may go over new-code budgets), spike, or normal.
- `orchid task update <id>`
- `orchid task promote <id>`: Owner only: take a task out of the inbox (inbox → planned).
- `orchid task drop <id>`: Owner: drop a task (an inbox item not worth doing, for example).
- `orchid task merge <id>`: Owner: fold a duplicate into another task.
- `orchid task ready <id>`: planned → ready. Checks .orchid/plans/<id>.md (Scope, Done when, Risk, Test plan, Files). Spikes need only Scope. High risk needs your approval.
- `orchid task done <id>`: verifying → done: needs a passing `orchid run` on the task branch's head commit, from a clean tree. A spike needs only its finding.
- `orchid task priority <id> <n>`: Set a task's priority; higher runs sooner.
- `orchid task show <id>`: A task: status, stream, plan, risk, its effective gate mode, its last runs and reviews, and a finding's evidence (with the class round from pre-merge review round 3).
- `orchid task list`: List tasks a page at a time, oldest first: the unfinished ones, or with --all every task ever. The prompt and STATE.md list only a bounded selection.
- `orchid task review <id>`: Record a review of the task's head commit (the orchid:reviewer subagent runs this). A strict task needs a clean adversarial one to be done; gaming flagged by a review counts as a failed attempt.
- `orchid task selfcheck <id>`: Record the done self-check: each Done when line and acceptance criterion with the test that proves it, the likely ways the change fails, in proportion to it, with their tests, and each changed doc's promises with theirs.
- `orchid task repro <id>`: The verifier's proof that an issue's problem exists (needed before the task is ready), or that it could not reproduce it. A bug or security fix with no issue takes a proof too: in Maintenance its fix starts only once reproduced.
- `orchid task checklist <id>`: List the issue points, the plan's completion criteria and the proof a verifier re-runs after landing.
- `orchid task verify <id>`: Record the verifier's check of landed work on the default branch: the proof it re-ran and each checklist point. The issue closes only when every point is checked.
- `orchid task spike <id>`: Mark a task as a spike: short exploration whose code never lands on main (no push, no PR, no merge); it skips the ratchets.
- `orchid spec`: Specs for features, foundations and large tasks.
- `orchid spec template`: The spec sections a plan needs, to paste under the plan's own sections.
- `orchid warn`: Warn-mode warnings: each names the file, line, rule and fix; going past one takes a one-line reason.
- `orchid warn ack <id> <reason>`: Go past a warning with a one-line reason (logged, so the owner sees which rules get overridden).
- `orchid warn list`: Warnings, newest last: the open ones need a fix or a reason before the task is done.
- `orchid warn report`: For the owner: which rules get overridden most, with sample reasons.
- `orchid issues`: Issues on the forge: read one, or sync them as intake (needs github.repo in orchid.config.json and a logged-in gh, glab or tea).
- `orchid issues show <number>`: Print an issue: title, state, labels, body and its last comments (read-only).
- `orchid issues sync`: Pull issues labelled for Orchid in (queued, closes, retitles, milestones, priority:<n>), then file tasks as issues, keep milestones and epics, close finished issues with the PR linked, and update the Projects board.
- `orchid pr`: Pull requests (merge requests on GitLab), read-only. Streams open theirs with `orchid stream pr`.
- `orchid pr show <number>`: Print a pull request: title, state, branches, labels, body and its last comments (read-only).
- `orchid review`: The blind adversarial review of each landed stream, and before merge of a PR touching a critical area: the brief a fresh reviewer gets, its findings, and its end.
- `orchid review brief <stream>`: What the blind reviewer sees: the goal and the diff, never the author's notes or plans.
- `orchid review finding <stream>`: A finding the reviewer reproduced, with its evidence. A correction (request, plan, security) is fixed: before merge in the stream, after landing as planned work. An improvement or anything outside the request waits in the inbox for the owner.
- `orchid review done <stream>`: End the blind review of a stream (before merge, a pass when it has no findings).
- `orchid github`: GitHub as the record: issues, milestones, epics and the Projects board.
- `orchid github sync`: Same as `orchid issues sync`: pull issues in, then push tasks, phases and progress out.
- `orchid github doctor`: Check what the gh login may do in the configured repository, and which parts of the sync will run.
- `orchid roadmap`: The direction: purpose, release goals and their progress, and what waits in Next release; render writes ROADMAP.md from the ledger and GitHub.
- `orchid roadmap render`: Render ROADMAP.md from the tasks, their milestones and issues. Prints it unless --write.
- `orchid roadmap show`: The purpose, each release goal with how it serves it and its progress (built, landed, verified), and what waits in Next release.
- `orchid adr`: Decision records as GitHub issues (label adr), linked from the PRs that carry them out.
- `orchid adr add <title>`: File a decision record. Without GitHub it is written to its own file in docs/decisions/ instead. Refused while one is open for the same task or topic: amend that one, or pass --supersedes.
- `orchid adr amend <ref>`: Add to an open decision record instead of filing a new one: a comment on ADR issue <ref>, or a dated line in decision file <ref> (by name) without GitHub.
- `orchid adr list`: Decision records on GitHub.
- `orchid stream`: Streams: one branch in one worktree, one editing agent at a time.
- `orchid stream open <name>`: Open a stream (a short slug such as parser or web-auth). Refused over the stream cap in block mode, or with a --worktree that is, lies inside or holds the main checkout, the orchestrator's place or another live stream's place, or an existing place with another branch checked out. A refused open makes nothing on disk. With --worktree, its place starts from the base branch's head on the forge, and opening is refused while the base branch here is past it.
- `orchid stream setup <name>`: Run the project's worktreeSetup commands (such as npm ci) in the stream's worktree again, after a failure or a change.
- `orchid stream update <name>`: Change a stream. Marking it merged opens streams that waited for it and queues a merge of main into each open stream that depends on it. A --worktree that is, lies inside or holds the main checkout, the orchestrator's place or another live stream's place is refused, and so is bringing a merged or dropped stream back while another live stream has its branch or such a place, and a --branch or --worktree that leaves the stream recording a branch its place does not have checked out.
- `orchid stream pr <name>`: Push the stream's branch (never forced) and open its PR, or update it: Closes, Plan and Decision lines for its tasks.
- `orchid stream merge <name>`: Merge the stream now, then mark it merged and clean up its branch. Through its PR on the forge, once its tasks are done, its review is clean and the required CI checks are green (Orchid also does this by itself); where streams land without PRs, into local main, which only the owner may do.
- `orchid stream revert <name>`: Undo a merged stream: open a PR that reverts what its PR brought into main. It lands like any stream, once its checks are green; nothing is pushed to main.
- `orchid stream note <name> <text>`: Add a line to the stream's notes, which every fresh agent in it reads.
- `orchid stream notes <name>`: Print the stream's notes.
- `orchid stream list`
- `orchid stream not-now <name>`: Owner only: the stream can wait. Its open tasks go back to the inbox under Next release, the stream stops, and its branch is kept and archived as refs/archive/<branch>.
- `orchid stream regenerate`: While a merge stops on conflicts that are all in the project's generated files (config generated), rebuild them with their command through the job queue and stage the result; conflicts anywhere else are left to you. Never resolve generated files by hand.
- `orchid branch`: Branch upkeep: merged branches are deleted, idle unmerged ones archived, and either can be restored.
- `orchid branch tidy`: Tidy Orchid's own stream branches: delete merged ones (with their clean worktrees); archive unmerged ones with no commits for branches.archiveAfterDays as refs/archive/<name>, never deleting them. Live streams' branches and branches with an open PR are left alone.
- `orchid branch restore <name>`: Bring back a branch Orchid removed, at the commit it pointed at (or from refs/archive/<name>), here and on the remote (a spike's branch here only).
- `orchid next`: What to work on next: continue a stream, open a new one, or wait (and why).
- `orchid question`: Questions waiting on you.
- `orchid question list`: The open questions, each with the exact command that answers it. Read-only: agents may run it too; only the owner answers.
- `orchid question show <id>`: One question in full, open or settled: its text, everything its command would lose, and what came of it. Read-only: agents may run it too; only the owner answers.
- `orchid question ask <text>`: Ask the owner. Say what kind of answer you need; Orchid picks how it looks in Discord (see the README). One question per decision: restating an open one, or reusing its --about, updates it.
- `orchid question answer <id> [answer]`: Owner only: answer a question from your own terminal (agents are refused; the owner answers in #inbox too).
- `orchid checkpoint`: Save decisions, next steps and a note to the ledger before a clear.
- `orchid prompt`: Print the prompt a fresh orchestrator would get.
- `orchid run [kind] [command]`: Run a test, build or check through the machine-wide queue and record it as evidence: orchid run test -- npm test. Start it in the background from an agent: a Bash call times out long before a busy queue does.
- `orchid hook <name>`: Run a Claude Code hook (session-start, session-end, pre-compact, post-compact, subagent-start, subagent-stop, pre-tool-use, post-tool-use). Reads the payload from stdin.
- `orchid init`: Set up this repository for Orchid: config, roadmap, hooks, .gitignore and the ledger.
- `orchid catalog`: What the project already has (components, icons, images, style tokens, utilities), so you reuse it instead of making your own.
- `orchid check`: Check what this branch adds: project pattern rules, module boundaries, and code copied from elsewhere. Records a "check" run as evidence.
- `orchid image <file>`: Share a picture (PNG, JPEG, GIF or WebP, up to 8 MB), such as a UI screenshot, in Discord: the stream's thread, #inbox with a question, or #orchestrator.
- `orchid share <file>`: Spikes: share a file the spike made (an HTML prototype, a zip, a diagram, a report, data) in the spike's Discord thread, with a note on what to evaluate. Refused: files that hold or look like secrets, and HTML using common ways a page reaches other hosts (best effort).
- `orchid gates`: The task and code gates.
- `orchid gates report`: Per gate: how often block mode would have refused, which gates are quiet enough to move to block, and which streams could.
- `orchid gates set <gate> <mode>`: Set a gate's mode ("all" for every gate) for a stream (off, warn, block) or a task (block, strict). Tightening applies at once; loosening a stream needs the owner, and a task never loosens.
- `orchid gates show`: The modes in force: the project's, each stream's, and each open task's effective mode.
- `orchid ci`: GitHub CI as evidence.
- `orchid ci sync`: Record the GitHub checks on the task's head commit as a "ci" run (needs github.repo and a logged-in gh).
- `orchid reuse`: Search before create.
- `orchid reuse justify <file>`: Before a new file in a protected folder: name what you checked and why none of it fits.
- `orchid bug`: Bugs by class: the same failure seen twice is one bug with two hits.
- `orchid bug add [text]`: Report a bug: an error, stack trace, failing output or a plain description (from the text, --file, or stdin). Recurrences are counted, not filed again.
- `orchid bug list`
- `orchid bug show <id>`
- `orchid bug lesson <id> <text>`: Record what to remember from a fix. It goes into the owning stream's notes, which every new agent there reads.
- `orchid bug wontfix <id>`: Owner only: stop tracking a bug; new hits are counted but nothing is filed.
- `orchid bug report`: Recurring bug classes, the areas they come from, fixes that did not hold, and failures whose command also passed on the same commit.
- `orchid discord`: Discord helpers.
- `orchid discord setup`: Create the channels Orchid needs that your server lacks (#inbox, #orchestrator, #alerts, #activity and the tasks forum), in an Orchid category, and save their ids. Uses DISCORD_TOKEN and DISCORD_GUILD_ID.
- `orchid update`: Update Orchid to its newest release (a git checkout pulls and builds; an npm install reinstalls), smoke test, roll back on failure. With a supervisor running, it waits for a task boundary, checkpoints the orchestrator and restarts it.
- `orchid health`: Code health: budgets per metric, and ratchets where code is already outside them.
- `orchid health check`: Judge what this branch touched against the budgets and the baseline's bars, and record it for the done gate.
- `orchid health baseline`: Measure this checkout and write the baseline: a bar for everything over budget today.
- `orchid ratchet`: Ratchet bars and exceptions.
- `orchid ratchet allow <metric> <scope>`: Ask for an exception: let a metric get worse in one file or area, with a reason. The owner's, and an agent's for a warn-only metric, apply at once (recorded with the reason); an agent's for a blocking metric (type or lint errors) asks the owner. Strict tasks get none.
- `orchid ratchet list`: The baseline's bars and kept exceptions, and a task's last health check.
- `orchid sweep`: The weekly health sweep: notes on the largest files, hotspots, duplicates, untested areas and stale docs for the weekly report; only bugs that keep coming back go to the inbox (under Next release).
- `orchid standards`: Run the standard checks this project turned on (conventional-commits, docs-check, contract-kits). Wrap it as evidence: orchid run commit -- orchid standards.
- `orchid standards run`
- `orchid standards commit-msg <file>`: Check one commit message file; call it from a commit-msg hook.
- `orchid preference <sentence>`: Save a standing preference in your own terminal with Orchid stopped. Use one sentence such as “Always report roadmap progress as X of Y.” For formatting, try “Always use bullets for handoffs.” For routine work, try “Always read the plan before editing.” Add “For workers” or “Across all projects” to change its scope.
- `orchid purpose`: The project's purpose: the long-term goal its release goals serve. Only the owner sets it; an agent's purpose set asks the owner.
- `orchid purpose set <sentence>`: Set or change the purpose (one sentence), kept in the ledger and at the top of ROADMAP.md. From an agent, this asks the owner with a button that sets it.
- `orchid purpose show`: The purpose, its test, and who set it.
- `orchid goal`: Release goals: the milestones work may serve. Only the owner sets them; an agent's goal set asks the owner. Work that serves none waits in Next release.
- `orchid goal set <name>`: Set or change a release goal (a milestone or roadmap phase). From an agent, this asks the owner with a button that sets it.
- `orchid goal list`: The release goals, who set each, and Orchid's precision (how much of what it found itself was worth fixing).
- `orchid goal drop <name>`: Owner only: drop a release goal. New work for it waits in Next release.
- `orchid plan`: The first plan, drafted from the owner's intent as pieces (goals, then the tasks under each), each accepted, changed or dropped by the owner; a goal's Accept takes the tasks its question lists.
- `orchid plan brief <file>`: Review answers to the open setup questions from one text file. Use your own terminal with Orchid stopped.
- `orchid plan show`: Each drafted goal with its tasks under it, and where each stands: draft, asked, accepted or dropped.
- `orchid plan draft-answer <kind> <text>`: Draft the answer to an open setup question (purpose, release or out-of-scope) from what the owner already said. The owner takes it in one press, or answers their own way.
- `orchid plan propose-goal <name>`: Draft a release goal for the owner to accept, change or drop. It becomes a goal only when they accept it.
- `orchid plan propose-task <id> <title>`: Draft a task under a drafted or set goal. It is asked once its goal is accepted, and becomes a planned task only when the owner accepts it.
- `orchid plan apply`: Owner only, in your own terminal with Orchid stopped: apply your answers about the intent and the plan pieces now, and ask the next pieces. Orchid does this itself every minute while it runs; from anyone else this applies nothing.
- `orchid docs`: Doc staleness and size: covered code, references, generated sections, last-verified markers.
- `orchid docs check`: Flag references to nothing, out-of-date generated sections, decision frontmatter and missing descriptions; print advice on docs whose code moved on, orphans and growth.
- `orchid docs find <topic>`: Only the doc sections about a topic, with their file and lines; never whole files. For agents: read this instead of a long explainer.
- `orchid docs gen`: Rewrite the generated sections (<!-- orchid:generated commands|config|skills -->).
- `orchid docs verify <files>`: Mark docs as checked against their code today (<!-- orchid:verified YYYY-MM-DD -->). Commit them.
- `orchid docs size`: Lines, growth on this branch, the largest doc and staleness. Informational.
- `orchid docs walk`: How many reads a fresh agent needs from CLAUDE.md (else README.md) to each doc-map area, following links and backticked paths. Informational.
- `orchid release`: Versions from Conventional Commits: preview, consistency check, and cutting a release.
- `orchid release cut`: Release: compute the version, run the checks, write the version files and changelog, tag, push and publish the GitHub release. Where main is protected, the version commit lands through a release PR and is tagged once it merges.
- `orchid release next`: The version this branch would release, and its notes. Changes nothing.
- `orchid release check`: Do the version files, the latest release tag and the changelog agree?
- `orchid schedule`: Jobs at plain-English times: the sweep, a summary to Discord, or a message for the orchestrator.
- `orchid schedule add <when> <what>`: Add a job. <when> like "every friday at 5pm", "every night", "weekdays at 9:30", "every 6 hours". <what> is sweep or summary, or what to tell the orchestrator.
- `orchid schedule list`: The jobs, when each runs next, and their size (yours, or Orchid's from 5+ runs).
- `orchid schedule remove <id>`: Stop a job (it is removed from the list; its history stays in the ledger).
- `orchid schedule pause <id>`: Pause a job.
- `orchid schedule resume <id>`: Resume a job.
- `orchid schedule set <id>`: Change a job's size or priority.
- `orchid schedule try <when>`: How Orchid reads a time, and its next three runs, without adding anything.
- `orchid schedule summary`: Print the work summary the summary job posts (since the last one).
- `orchid network`: The hosts agents' commands may reach, on top of the project's package registry.
- `orchid network list`: The hosts the owner allowed one by one.
- `orchid network allow <host>`: Let agents' commands reach one exact host, at once. Owner only: agents ask with an action question.
- `orchid network remove <host>`: Take back a host you allowed. Owner only.
- `orchid archive`: Orchid deletes nothing: files move to .archive/ once the owner approves.
- `orchid archive request <paths>`: Ask the owner to archive these files or folders. They move to .archive/<date>/ when approved.
- `orchid archive list`: Archive requests and what became of them.
- `orchid archive apply`: Carry out approved requests now (the daemon does this every minute).
- `orchid sandbox`: Run a stream's commands in Docker or on an SSH host (`sandboxes` in orchid.config.json).
- `orchid sandbox set <stream> <name>`: Give a stream a sandbox by name, "off" to run it here, or "default" for the project's.
- `orchid sandbox list`: The sandboxes, and which streams use them.
- `orchid sandbox show <name> <command>`: The command Orchid would run instead, for checking a sandbox by hand.
- `orchid skill`: Manage the project's skills: propose, retire (to the archive), turn off or on.
- `orchid skill propose <name>`: Ask the owner to add the draft at .orchid/skills/drafts/<name>/SKILL.md. Names start orchid-; extend a skill when one fits.
- `orchid skill retire <name>`: Ask the owner to retire a project skill or a plugin: the skill and what it left behind move to .archive/; a plugin is turned off for the project.
- `orchid skill merge <from> <into>`: Fold one project skill into another: propose the merged <into> first (skill propose --extends), then this asks to retire <from>.
- `orchid skill residue <name>`: What a skill left in the project: files, mentions in docs, settings.
- `orchid skill disable <name>`: Turn one skill off for this project (skillOverrides in .claude/settings.local.json; plugin skills go by their plugin).
- `orchid skill enable <name>`: Turn one skill on for this project (skillOverrides in .claude/settings.local.json; plugin skills go by their plugin).
- `orchid skill apply`: Add the skills the owner approved now (the daemon does this every minute).
- `orchid recall [topic]`: What the project already knows about a topic: tasks and specs, the owner's answers, reasons given past warnings, runs, checkpoints, stream notes and active decisions. Short entries, each with where to read more.
- `orchid decisions`: Decisions as data: find duplicates and conflicts, merge with the owner's approval.
- `orchid decisions check`: Pairs to look at: active decisions on one topic (always), and ones with much the same text.
- `orchid decisions list`: Every decision in the decisions folder, oldest first: date, title, file and its one-line description. Derived from the files each time, never kept in a committed list (#329).
- `orchid decisions pair <a> <b>`: The two decisions side by side, short: what each decided, so an agent can judge only this pair.
- `orchid decisions distinct <a> <b>`: Record that two decisions were checked and are not duplicates, so the pair stops being flagged.
- `orchid decisions merge <names>`: Ask the owner to replace these decisions with the merged draft. When approved, the draft becomes the decision and the old ones are marked superseded and archived.
- `orchid decisions apply`: Carry out approved merges now (the daemon does this every minute).
- `orchid decisions backfill`: Give decisions written before topics existed a first topic and status (from the title). Review the topics after.
- `orchid idle [state]`: Idle: the orchestrator keeps chatting with its context, and no new development starts. `orchid idle` turns it on, `orchid idle off` turns it off, `orchid idle status` shows it.
- `orchid pause`: Stop all Claude use, as /orchid pause does: the orchestrator and its workers stop, running tasks are marked paused, and Orchid's own jobs hold until `orchid resume`. Owner only.
- `orchid resume`: Lift a pause, as /orchid resume does: the orchestrator starts again, interrupted tasks first. Owner only.
- `orchid usage`: Usage pacing: how it is set and what holds work back. `orchid usage free-until-reset` turns pacing off until the next weekly reset; `orchid usage paced` turns it back on sooner.
- `orchid usage status`: The usage mode, and what holds work back now, if anything.
- `orchid usage free-until-reset`: Spend freely until the next weekly reset: pacing is off, only usage.hardLimit stops new streams, and it ends by itself at the reset. Owner only.
- `orchid usage paced`: End spending freely before the reset: pacing applies again as orchid.config.json sets it. Owner only.
- `orchid actors`: What acts on its own: every autonomous part, its switch in orchid.config.json, and whether it runs now.
- `orchid undo <id>`: Put back what an approved destructive command changed: the files of its agent's place and the branches and tags it moved. The id is the approval question's number.
- `orchid restore`: Put a worktree's files back as they were in the latest snapshot at or before a time; with --ref, a branch or tag too.
- `orchid skills`: Skills Orchid's agents can use, as the last supervised session loaded them (else read from disk, as a guess), and the plugins, flagging missing required ones.
- `orchid dashboard`: Check whether the dashboard is running, who can see it and what setting is saved. Use --open to sign in on this computer. Owner only.
- `orchid dashboard on`: Serve the dashboard whenever Orchid runs (off by default). This computer only, unless --network.
- `orchid dashboard off`: Turn off the saved dashboard setting. A run started with --dashboard keeps serving until it stops.
- `orchid dashboard key`: Make a new access key for signing in from other devices, shown once; the old one stops working and everyone signed in with it is signed out.
- `orchid supervise`: Run the supervisor and the Discord bot until stopped (Ctrl+C).
<!-- /orchid:generated -->

## Examples


```sh
orchid status [--all] [--json] [--no-reconcile]
orchid reconcile
orchid agent register --role worker --task T1 --worktree ../wt-a --branch feat/a [--pid N]
orchid agent update <id> --status done --summary "merged"
orchid task add T1 "Build the parser" --ref "Phase 2" [--lane fix] [--severity critical] [--area src/parser]
                           # no --lane: fix for a bug report ("Bug: ...", "fix the crash"), else feature;
                           # an agent's --lane must match that, only the owner chooses (#315)
orchid task promote T1     # owner: inbox -> planned (files a GitHub issue if github is set)
orchid task ready T1       # planned -> ready: checks .orchid/plans/T1.md
orchid task done T1        # verifying -> done: needs a passing orchid run on the head commit
orchid task drop|merge|priority ...
orchid task list [--all] [--status done] [--milestone M2] [--limit 100] [--offset 100]  # every task, a page at a time
orchid run test --task T1 -- npm test    # through the machine-wide queue, recorded as evidence
orchid run --queue
orchid next                # what to work on: continue a stream, open one, or wait
orchid stream open parser --lane feature --task T1 --owns "src/parser/**" --branch feat/parser --worktree ../wt-parser
                           # with --task, the lane is the tasks' own; a different --lane is refused, and an
                           # agent's --lane needs --task (#315); the owner may choose any lane
orchid stream list|update|note ...
orchid issues sync         # GitHub both ways: issues in, tasks, phases and progress out (also: orchid github sync)
orchid github doctor       # what the gh login may do, and which parts of the sync will run
orchid roadmap render --write   # ROADMAP.md as a view of the milestones and issues
orchid adr add "Use SQLite" --decision "..." --context "..." --task T1
orchid question ask "Merge?" --options yes,no
orchid question answer 1 yes
orchid checkpoint --note "..." --decision "..." --next "..."
orchid prompt          # what a fresh orchestrator would be told
orchid hook <name>     # called by Claude Code, reads the payload on stdin
orchid bug add|list|show|lesson|wontfix|report   # bugs by class, counted on recurrence
orchid catalog [--stream S] [--query words]     # what already exists, before writing your own
orchid reuse justify <file> --checked A,B --reason "..."
orchid check [--task T1] [--base main] [--presets]  # patterns, boundaries, copied code
```

A path an agent names (`--worktree`, `--file`, `--area`, file arguments) must lie inside the project
or its worktrees. It is judged where it really leads, links followed as the OS walks them
(`link/..` is the parent of where the link points), and that same resolved path is what Orchid stores.
