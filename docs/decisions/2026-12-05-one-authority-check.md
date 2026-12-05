---
description: One authority module decides who is calling (owner, orchestrator, worker) and holds the one list of owner-only actions, reserved question tags and protected paths; every CLI, Discord, hook and ledger path asks it.
topic: authority owner-only checks who is calling
status: active
areas: src/authority, src/ledger, src/cli, src/hooks, src/supervisor, src/discord
---
# 2026-12-05: One authority check

An independent review of PR #88 found the owner-only guarantees bypassable. Its repro: a worker
asks `orchid question ask "... [abc1234567]" --agent selfcheck:t1`, then runs
`orchid question answer 1 approve`, and the self-check gate reads that as the owner's yes for
commit abc1234567. The same path forged close_verify overrides, high-risk plan, spec, regression
and landing approvals and maintenance-poll answers. The root cause was a class, not one command:
each command carried its own copy of the owner check (`if (env.ORCHID_ROLE) throw`), some had
none, and the ledger trusted whatever wrote to it.

## Decision

`src/authority/` is the one place that answers "may this caller do this?":

- **`actor(env, where)`**: owner, orchestrator or worker. Any of ORCHID_ROLE, ORCHID_SESSION_ID or
  ORCHID_SUPERVISED marks an agent (the supervisor sets them, subagents inherit them, and the Bash
  policy refuses `env`, `unset` and `VAR=` prefixes). A worker is told apart by its session in the
  ledger or by running in a linked worktree. `discordActor` maps a Discord user: only
  DISCORD_OWNER_ID is the owner.
- **`OWNER_ONLY`**: the registry of owner-only actions (answering questions, `--force`, promoting,
  an agent's task status, recording a merge, Not now, Idle, releases, adoption, won't fix,
  archive now, sandboxes, skills, owner config keys). `requireOwner(actor, id)` is the only check.
- **Ledger writes funnel through it.** `answerQuestion` and `changeAnswer` take the actor and
  refuse anyone but the owner, and record `answered_by`. Every answer consumer reads through
  `consumeAnswer`, which treats an answer not recorded as the owner's as no answer, so an answer
  from before this change (or written around the ledger) moves no gate; those gates ask again.
- **Reserved question tags.** An agent's question carries its own identity; `--agent` with a tag
  (anything with a `:`, or supervisor/owner) is refused. An agent's question never updates one of
  Orchid's by restating it or reusing its subject.
- **Protected paths.** One list for both roles: no agent edits the main checkout's
  orchid.config.json, `.claude/settings*.json`, or the ROADMAP.md purpose section; a worker also
  stays inside its worktree and out of `.orchid/`; and owner config keys (gates, actors,
  attribution, questions, idle, permission lists) change only by the owner, in any checkout. The
  supervisor's permission callback and the PreToolUse hook both ask `editProblem`.

The same review's other findings are fixed by class in shared code: `verified` needs a proof and
checked points covering the whole checklist (`src/streams/checklist.ts`); a verifier must not be
anyone who worked on the task (`independenceProblem`); agent tasks never pick their status, a
`request:` link must be the owner's issue or Discord message, and `bug:` evidence is a recorded
failed run; recording a merge needs the branch on main even for the owner; the repro gate is for
bugs only and an unknown issue author is not the owner; a squash-merged PR lands its tasks with
the forge's merge commit (also used to tag a squash-merged release); claims get a note appended
instead of words replaced; the spawn hook refuses in Idle; and close_verify keeps one question per
issue, updated in place.

## Extending it

A new owner-only power: add an entry to `OWNER_ONLY` and call `requireOwner` where the power is
used. A new Orchid question tag: give it a `:` and it is reserved. A new protected file: add it to
`src/authority/paths.ts`.
