# Who may do what

<!-- orchid:description Who is calling (you, the orchestrator or a worker), what only you may do, who answers questions, Orchid's reserved question tags, and the files no agent edits. -->

An independent review found that an agent could approve its own work: a worker asked a question
under one of Orchid's tags and answered it itself. Since then one module, `src/authority`, decides
who is calling and what only you may do, and every command, Discord control, hook and ledger
write asks it ([the decision](../decisions/2026-12-05-one-authority-check.md)).

## Who is calling

You, when the shell has none of the variables Orchid gives its agents (ORCHID_ROLE,
ORCHID_SESSION_ID, ORCHID_SUPERVISED): your terminal, or a Discord button that runs a command as
you. In Discord only `DISCORD_OWNER_ID` is you. Otherwise it is an agent: a worker when its session
is a worker's in the ledger or it runs in a linked worktree, else the orchestrator. Agents cannot
drop those variables: the Bash policy refuses `env`, `unset` and `VAR=value`.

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

One list, checked by the supervisor and the PreToolUse hook: the main checkout's
orchid.config.json, `.claude/settings*.json`, and the purpose section of ROADMAP.md. A worker
also edits only inside its own worktree and never under `.orchid/`. In a worktree's
orchid.config.json it may change any key but gates, enforcement, actors, attribution, questions,
idle and the permission lists, which are yours.
