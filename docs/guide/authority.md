# Who may do what

<!-- orchid:description Who is calling (you, the orchestrator or a worker), owner authority through Discord while agents run, what only you may do, the files no agent edits, what is enforced, what is detected and put back, and the same-user limit (#80). -->

An independent review found that an agent could approve its own work: a worker asked a question
under one of Orchid's tags and answered it itself. Since then one module, `src/authority`, decides
who is calling and what only you may do, and every command, Discord control, hook and ledger
write asks it ([the decision](../decisions/2026-12-05-one-authority-check.md)).

## Who is calling

You, when the shell has none of the variables Orchid gives its agents (ORCHID_ROLE,
ORCHID_SESSION_ID, ORCHID_SUPERVISED) and Orchid is not running agents for the project. While the
daemon supervises the project (it keeps `.orchid/supervisor.json` with its process id), a shell
without those variables could be an agent that dropped them, so Orchid does not take it for you:
see [While Orchid runs agents](#while-orchid-runs-agents). In Discord only `DISCORD_OWNER_ID` is
you.

Otherwise it is an agent. A worker is named by its own session: Claude Code runs a subagent's
tools in the orchestrator's process, so Orchid puts `ORCHID_ROLE=worker`, the worker's session and
its ledger agent id in front of every command a worker runs (the PreToolUse hook does it, and the
supervisor's permission callback when the hook is not installed). Independence checks (a verifier
never verified its own work) use that agent, never the folder it runs in alone, and refuse a
worker the ledger cannot name.

## While Orchid runs agents

Your decisions come from Discord. An owner-only command typed in a terminal does not act: it posts
"You ran `<command>` in a terminal. Apply it?" in #inbox and prints "Confirm in Discord". Run
there applies it, in the daemon's own process; the recommendation is Run when the command came from
an interactive terminal (agents have none) and Decline otherwise. Without Discord nobody can
confirm it, so the command refuses: stop Orchid and run it again, or fix Discord and run it again.
With no supervisor running there are no agents, and your terminal acts as before.

## What only you do

Answer questions; `--force` past a gate or the stream cap; promote inbox work; record a stream as
merged by hand; Not now; Idle on or off; cut a release; apply adoption drafts; close a bug as
won't fix; archive now; choose a sandbox; turn skills on or off; and change the owner keys of
orchid.config.json. An agent asks for these with an action question, whose button runs the
command as you.

## Questions

Only your answers count. An agent's `orchid question answer` is refused, the ledger records who
answered each question, and every gate reads only answers recorded as yours (answers from before
this was recorded count as none, and their gates ask again). An agent's question carries its own
name: `--agent` with one of Orchid's tags (`selfcheck:`, `closecheck:`, `plan:`, `landing:`,
`spec:`, `regression:`, `maintenance-poll:` and any other tag with a `:`) is refused, and an
agent's question never rewrites one of Orchid's by restating it or sharing its subject.

## Files no agent edits

One list in `src/authority/paths.ts`, for the Edit tools and the shell alike: the main checkout's
orchid.config.json, `.claude/settings*.json` anywhere, `.git`, git's own config (`~/.gitconfig`),
Orchid's ledger and lock, and the purpose section of ROADMAP.md. A worker also edits only inside
its own worktree and never under `.orchid/`. In a worktree's orchid.config.json it may change any
key but gates, enforcement, actors, attribution, questions, idle and the permission lists, which
are yours. The shell cannot show Orchid what a write leaves behind, so through the shell those
files are refused whole: use the Edit tool for the rest of a config or roadmap.

## What is enforced

These are refused before they run, for the orchestrator and workers alike:

- Answering, forcing, promoting and every other owner-only action, from any agent.
- Commands that make git run a program: `git -c` or `git config` with `alias.*`, `core.pager`,
  `core.sshCommand`, `core.hooksPath`, `core.fsmonitor`, `core.editor`, `diff.external`,
  `*.textconv`, `filter.*`, `credential.helper`, `sequence.editor`, `gpg.program` and similar
  keys, and `GIT_*` variables.
- Dropping the variables that say who is calling: `env -u`, `env -i`, `unset`, `VAR=value`.
- Writing a protected file through `>`, `>>`, tee, cp, mv, ln, install, rsync, dd, truncate,
  rm, `sed -i`, `perl -i`, or `git checkout|restore <rev> -- <file>` (or `.`), in the main
  checkout or a worktree.
- A worker leaving its worktree with cd, pushd, `git -C`, `--git-dir`, `--work-tree` or `env -C`.

## What is detected and put back

Agents run as your Unix user, and a worker may run node, npm and python, which can do anything
your user can: write the ledger file, or edit the config, past every check above. Orchid cannot
stop that; it notices. The daemon applies your decisions itself and keeps a note of each one in
its own memory, with a ledger event (`authority.owner_applied`) naming the Discord interaction.
Every few seconds it compares your answers, Idle, the purpose, the goals, events labelled as your
Discord decisions, and the owner keys of orchid.config.json with what it last saw. A change it did
not make is put back, logged as `authority.forgery_detected`, reported once in #alerts with what
changed and when, and Idle goes on so no new work starts. A gate that read a forged answer in the
seconds before it was put back may already have moved; the alert names it so you can look.

This also catches you: if you edit the owner keys of orchid.config.json by hand while Orchid runs,
they are put back. Stop Orchid first, or ask for the change in Discord.

## The limit, and the sandbox

None of this holds against an agent that sets out to get around it: it runs as you, so it can
read and write what you can. The aim is that no easy path gives an agent your authority and that
anything it forges is seen and undone. Keeping agents apart from your user needs an operating
system sandbox (a separate user or container), which is
[issue #80](https://github.com/cascadingdynamo/orchid/issues/80).
