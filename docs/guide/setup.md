# Setting up a project

<!-- orchid:description Setting up a new project (git init) or adopting an existing one with orchid adopt. -->

## A new project

`orchid setup` in the project's folder checks the machine (it stops on a missing or broken Node.js, git, Claude Code, Claude login
or config, and only reports the rest) and writes `orchid.config.json` from
a preset. Git is required: Orchid keeps branches, worktrees and evidence in it. If the folder
is not a repository yet, setup offers to run `git init` and make a first commit, and `--yes`
accepts. It never sets your git name or email; if git has none, it tells you the command to run.
The branch is the one git picks (your init.defaultBranch), and setup and `orchid init` say which
branch Orchid will land work on and why, or ask you to set `merge.base` when they can't tell
([Merging](merging.md#required-checks)); neither writes a branch into your config.
`orchid init` never commits. In a repository with no commits yet it ends with the commands to run
(`git add -A`, then `git commit --allow-empty -m "chore: initial commit"`), and `orchid supervise` stops there
with the same sentence until that first commit exists; with no git name and email it says to set
them first (`git config user.name` and `user.email`, here or with `--global`). When the checkout's
branch has no commits but another branch does, it says to switch to that one instead. Supervise stops before it reads
or writes anything else, so after the fix the same command keeps every answer already given. A
start that can't work on the machine (no `claude` CLI, no login) ends with exit 70 and the reason;
any other failure is restarted ([Updates](updates.md))
([decision](../decisions/2026-12-10-init-leaves-the-first-commit-to-the-owner.md)).
`orchid doctor` links the git installer for your platform when git is missing, and checks
the Claude login with `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` removed, so it reports the
subscription login Orchid's sessions use, not an API key. When the project has a lockfile but
no `worktreeSetup`, doctor warns and names the line to add ([Fresh stream worktrees](worktrees.md)). GitHub is
optional: without it the issue sync and PR links are off and everything else works. On GitLab,
Gitea or Forgejo, doctor warns until orchid.config.json names the forge (`forge.kind` and
`forge.host`): until then Orchid won't land, merge, sync, release or start streams, because it reads
where main really is only from a forge the config names ([Who may do what](authority.md#where-main-really-is)).
On GitHub, doctor warns when the login Orchid uses is an admin of the repository, and recommends
a fine-grained token for that one repository ([A narrow GitHub token](github.md#a-narrow-github-token)).
Doctor and setup show whether the [dashboard](dashboard.md) is running and what setting is
saved. Use `orchid dashboard` to check it again after starting Orchid.
Doctor and setup also recommend `pools.test` from the machine's CPU threads and memory, with the reason
("8 CPU threads, 16 GB: 3 test slots"); it is a heuristic ([Tests and memory](quality.md#tests-and-memory)).
Doctor reads the shell Claude Code gives agents (its newest shell snapshot) and warns when your
startup files put a relative folder such as `.` on PATH, or make `cd` a function, as zoxide and rvm
do ([Who may do what](authority.md)).

If you use a separate Claude Code profile, set `CLAUDE_CONFIG_DIR` to its absolute path
in the shell you use for setup, doctor and supervise. `orchid skills` lists skills separately
from installed plugins. If the project enables Orchid's plugin and this profile lacks it,
the list includes both commands to install it.

Doctor gives each MCP server that failed to start and each plugin that did not load cleanly in the
last supervised session its own line, with the command to check it. That line is the only place
they show: Orchid records each change in the ledger but posts nothing to #alerts.

Setup asks two questions about credit lines, with yes recommended: keep Claude Code's lines
(Co-Authored-By, "Generated with Claude Code") in commits and PRs, and add a "via Orchid" line
to the PRs and releases Orchid creates. The answers go to `attribution` in
`orchid.config.json`, and Claude Code's own setting in `.claude/settings.json` is written to
match (see [Credit lines](attribution.md)).

Setup (and `orchid init`) adds Orchid's Claude Code hooks to `.claude/settings.json`: session
start and end, compaction, subagent start and stop, every tool call before it runs, and Read of
a picture file after it runs, which shows the owner the pictures agents open
([Pictures agents look at](discord.md#pictures-agents-look-at)). Your own hooks are kept, and
running it again replaces only Orchid's.

Last, setup (and `orchid init`) asks you three questions: what the project is for in one
sentence, what the next release should do, and what is out of scope. It prints the command that
answers each, such as `orchid question answer 1 "<your answer>"`; `orchid question list` shows
them again in full, and with Discord they are in #inbox too. Nothing is set until you answer, and
none is asked twice: one already open or answered is left as it is. The orchestrator drafts the first plan from your answers, and you accept, change or
drop each goal and task on its own ([The first plan](direction.md#the-first-plan)). A project
that already has release goals is not asked. One that has none and was never asked is not asked
later either: its open roadmap sections stand for your intent, and you check each piece drafted
from them.

## Connecting Discord

To answer while agents work, review [what goes to Discord](discord.md#should-i-set-up-discord)
and run `orchid setup --discord`. The wizard saves the bot token outside your project.
Start with `orchid supervise`. To stay in the terminal, use `orchid supervise --no-discord`.

## Windows and WSL2

Start with the [shell check](../../README.md#windows-with-wsl2). A Windows npm launcher
can fail before Orchid starts. If the wrong tool still comes first after installing inside
WSL, open a new Linux terminal and check `which -a node npm claude orchid` again. If you use
nvm, select your Linux Node version in that shell. Once Orchid can run, `orchid doctor`,
`orchid setup` and `orchid supervise` warn about tools or projects on Windows drives.

WSL normally adds Windows directories to your search path. You can [turn that off for the
distribution](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#interop-settings) with
`appendWindowsPath=false` under `[interop]` in `/etc/wsl.conf`. This affects other Windows
tools too. It's optional. [Keep your checkout in the Linux file system](https://learn.microsoft.com/en-us/windows/wsl/filesystems#file-storage-and-performance-across-file-systems)
for better performance.

## A project that already exists

`orchid adopt` reads a project Orchid has never seen and drafts what Orchid needs, for you
to review. It looks at:

- the README (name and description);
- the layout (packages in a monorepo, else folders under src, lib or app), which
  become the likely stream areas, largest first;
- docs, the test command, CI, release tags and the version your files hold (the same files
  `orchid release` reads). The test command comes only from the project's own evidence: a
  package's test script, run with the package manager its lockfile names; pytest for Python
  files; `cargo test` or `go test ./...`. Otherwise PLAN.md says "none found" rather than guess;
- open GitHub milestones, when the remote is on GitHub and `gh` is logged in.

It writes `.orchid/adopt/`:

- `PLAN.md`: what it found and why it chose each draft, and under "Found in the repo, offered
  as input" the open milestones and issues, the README's description and the foundation spots
  where the signals together justify one (docs/guide/building-well.md). None of it is a goal or
  a task;
- `orchid.config.json`: warn mode (gates log and warn, nothing is refused), as few streams
  as the lanes' guaranteed slots allow (3 with the default lanes), the issue sync on dry run,
  and versioning off. Every draft passes the same validation `orchid.config.json` gets at load;
- `ROADMAP.md`: a header and no phases. The plan comes from your answers, not from what adopt
  found;
- `docs/doc-map.json`: areas whose docs match them by name (docs/parser.md for a src/parser folder).

Versioning starts off for an adopted project, since it already releases its own way: Orchid
won't cut or propose releases until you set `release.enabled` to true. The drafted preset is
ready for that day. It follows your tags: semver tags give `semver` (or `tags-only` when no file
carries the version), calendar tags give `calver`, and a different prefix such as `release-`
is kept. The drafted config shows both `attribution` switches on; `--apply` writes Claude
Code's setting to match. Edit the drafts, then run `orchid adopt --apply`. It copies them into place and never
over a file you already have. If you ran `orchid plan apply` first, your purpose and exclusions
stay in `ROADMAP.md`. Compare the unused draft at `.orchid/adopt/ROADMAP.md` and copy across
anything else you want to keep. If a draft's name differs from one of yours only in letter case
(ROADMAP.md beside your own roadmap.md, on disk or tracked by git), it copies nothing and names
both files: on macOS and Windows those are the same file. Then run `orchid setup`, `orchid health baseline` (so existing
code is not flagged retroactively) and `orchid supervise`.

Adopt also asks you the three questions about the purpose, the next release and what is out of
scope. A purpose the repo already states (a "Purpose" heading or a `Purpose:` line in
ROADMAP.md, README.md or docs/) is the recommended answer to the first; the open milestones and
the ROADMAP.md and TODO.md sections are listed in the second. Nothing becomes a goal, a
milestone or a task until you accept it ([The first plan](direction.md#the-first-plan)).

## Claude login and billing

By default Orchid uses your Claude Code subscription login: it removes `ANTHROPIC_API_KEY` and
`ANTHROPIC_AUTH_TOKEN` from its sessions, and `orchid doctor` and the supervisor refuse a Claude
Code login that bills an API account or a cloud provider (Bedrock, Vertex), so nothing is billed
by accident.

To run on API billing on purpose, answer `a` when `orchid setup` asks how you pay for Claude, or
set `"allowApiBilling": true` in `orchid.config.json`. Sessions then keep the API key variables,
and Orchid counts as API billing when Claude Code is logged in with an API account or one of those
variables is set. With one of those variables set, Claude Code needs no login of its own: the
sessions use the key. API billing needs a monthly budget in US dollars, `apiBudget.monthlyUsd`; setup
asks for it, and `orchid doctor` reports it. The default is 0, and with 0 Orchid spends nothing:
it does not start the orchestrator and says so once.

- **What counts.** After each orchestrator turn, Orchid adds what that turn cost to this calendar
  month's total (UTC). The cost is Claude Code's own estimate (the Agent SDK's `total_cost_usd`,
  which includes the session's subagents), not your invoice, so keep an eye on your API account
  too. A turn billed to the subscription is recorded apart and never counts toward an API budget,
  so a project that moves to API billing mid-month starts from its API spend only.
- **When it stops.** Once the month's spend reaches the budget, Orchid stops as it does at a
  usage limit: running tasks are marked paused, a checkpoint is saved, the session ends, and one
  alert says how much was spent. There is no question to answer and no earlier warning.
- **How far past the budget it can go.** Orchid checks only when an orchestrator turn ends (and
  before starting one); nothing stops a turn while it runs. One long turn, or several workers
  running in parallel inside one turn, can spend well past the budget before that check. Set
  the budget with that room in mind, and keep a hard limit on the API account itself.
- **When spend cannot be counted.** If this month's spend in the ledger is not a number, the
  shared account database does not open, or recording a turn's spend fails, Orchid stops API work
  as if over the budget, and one alert names the cause. Fix it, then resume. Spend the ledger or
  the account database refused waits in `.orchid/spend-pending.json` and still counts toward the
  budgets; it leaves that file once both have taken it. With
  `apiBudget.accountMonthlyUsd` set, a failed write to the account total stops work too; without
  it, one alert says the account total couldn't be updated, and Orchid adds that spend once the
  account database takes it.
- **When it starts again.** At the start of the next month (UTC), or when you raise the budget in
  `orchid.config.json` and send `/orchid resume` (or restart `orchid supervise`). A resume while
  still over the budget answers with the amount and the setting to raise, and starts nothing.
- **Several projects.** `apiBudget.accountMonthlyUsd` caps every project on this machine
  together; each project that sets it stops once the total reaches it.
- **Where you see it.** API billing shows only its spend: one dashboard badge ("API $12.40 of
  $50"), and one line in `/orchid status` and `orchid status` ("API $12.40 of $50 this month").
  A subscription login sees its usage limits and nothing about API spend.
