---
description: One authority module decides who is calling (owner, orchestrator, worker, unconfirmed) and holds the one list of owner-only actions, reserved question tags and protected paths; while agents run, owner authority comes from Discord the OS (process tree, service cgroup) tells agents apart on Linux, and the daemon puts back forged owner writes and actions.
topic: authority owner-only checks who is calling
status: active
areas: src/authority, src/ledger, src/cli, src/hooks, src/supervisor, src/discord, src/streams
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

- **`actor(env, where)`**: owner, orchestrator, worker or unconfirmed. Any of ORCHID_ROLE,
  ORCHID_SESSION_ID or ORCHID_SUPERVISED marks an agent. A shell with none of them is the owner
  only when no supervisor runs for the project; while one does it is unconfirmed (see the
  re-review below). A worker is told apart by its session in the ledger. `discordActor` maps a
  Discord user: only DISCORD_OWNER_ID is the owner.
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

## The re-review: agents run as the owner's user

A second independent review broke this layer. `git -c alias.z='!env -u ORCHID_ROLE -u
ORCHID_SESSION_ID -u ORCHID_SUPERVISED orchid question answer 1 approve' z` answered as the owner
(as did `node -e` and `python3 -c` dropping the variables); the orchestrator could `git checkout
HEAD~1 -- orchid.config.json`; a worker could `echo {} > orchid.config.json`; workers inherited the
orchestrator's variables, so a worker that ran `cd` into the main checkout verified its own task;
and the claims check missed and invented claims. The root cause: the owner was "a shell without
an agent's variables", and every agent runs as the owner's Unix user, so any program it may run
can become that shell. No same-user check is unbreakable.

The threat model we adopt: owner authority must not come from an agent's process by any easy path,
and any forged owner decision is detected, put back and reported. Keeping agents apart from the
owner's user is an OS sandbox, #80, out of scope here.

- **Authority is rooted in Discord while a supervisor runs** (`supervised.ts`). The daemon keeps
  `.orchid/supervisor.json` (pid, start time, whether it has Discord). While it is alive, a shell
  without agent variables is `unconfirmed`; `requireOwner` throws `ConfirmInDiscord`, and the CLI
  posts an action question ("You ran `<command>` in a terminal. Apply it?", Run recommended only
  from an interactive terminal) instead of acting, or refuses without Discord. The owner's Run
  runs the command in the daemon's process with an in-memory grant no shell can set. With no
  supervisor there are no agents, and the terminal acts as before.
- **Forged owner writes are detected** (`applied.ts`, `watch.ts`). Every owner-attributed ledger
  write (answers, Idle, purpose, goals, owner-labelled events) notes itself in the writing
  process's memory, tied to the Discord interaction (`authority.owner_applied`). The daemon's
  watch compares that state, and the config's owner keys, every 3 seconds; what it did not write
  is put back, logged as `authority.forgery_detected`, alerted once, and Idle goes on. A snapshot
  diff, not triggers: a forger could drop triggers, not the daemon's memory.
- **One shell check for both roles** (`bash.ts`), asked by judgeBash and the PreToolUse hook: git
  options and config keys that run programs, `GIT_*` variables, `env -u`/`-i`, `unset`, and
  writes to the protected paths through redirects and the usual writers, in any checkout. The
  protected list is the one `editProblem` uses (`PROTECTED`); through the shell, files an edit may
  change in part are refused whole.
- **Each worker carries its own identity.** The Agent SDK has no per-subagent environment
  (checked in @anthropic-ai/claude-agent-sdk 0.3.336: `canUseTool` gets `agentID`, hooks get
  `agent_id`, both may return `updatedInput`). So the hook, and `canUseTool` when the hook is not
  installed, prefix each worker command with `export ORCHID_ROLE=worker ORCHID_SESSION_ID=<agent>
  ORCHID_AGENT_ID=<ledger id>`, and judge it without the prefix. Workers may not leave their
  worktree; independence uses the resolved agent and refuses an unnamed worker.

## Round 2: the OS, owner actions, and git

A third review got around this by design: an agent deleted `.orchid/supervisor.json`, dropped its
variables and ran `orchid task promote T13`, which acted and left nothing the watch read; and it
forged an archive answer in the ledger, ran `orchid archive apply`, and put the answer back before
the watch looked. It also found git running programs (`grep --open-files-in-pager`, `rebase
--exec`, `bisect run`, `--upload-pack`, `ext::` ...), the orchestrator rewriting protected files
through `git checkout <rev> .claude`, `reset --hard` or a merge in the main checkout, and protected
changes on a branch landing unchecked.

- **Agents are told apart by the OS** (`os.ts`). On Linux a process is an agent when the daemon
  is an ancestor, an ancestor started with an agent's variables, or it runs in the daemon's
  systemd service (the daemon records its cgroup in the lock); an unreadable cgroup while agents
  run counts as an agent. Elsewhere the variables and lock decide. The lock has a ledger copy, and
  the daemon puts both back every tick (`authority.lock_tampered`).
- **Owner actions are watched, not only state.** `requireOwner` records each allowed owner-only
  action as an `owner.action` event (the CLI installs the recorder), and `consumeAnswer` records
  `owner.answer_used` the first time a gate acts on an answer. The watch checks both against the
  daemon's memory (what it ran from Discord, the answers it applied or found at start): anything
  else is forged, alerted, Idle goes on, and what can be put back is (task and stream statuses,
  besides answers, settings and config); what cannot (a release, archived files) is named with
  how to undo it. A gap in the event ids and `.claude/settings*.json` are watched too.
- **Git**: options whose names say they take a program, the subcommands that exist to run one,
  and every working-tree-writing subcommand for the orchestrator in the main checkout are refused
  (`bash.ts`). Landing goes through PRs.
- **Protected changes on a branch** wait for the owner (`protectedHold` in src/streams/land.ts):
  one question per PR, asked again only if those changes differ, Reject recommended; the check is
  `protectedChange` on the same list.
- **The Run recommendation** for a terminal command comes from the OS check, not from whether a
  terminal is attached (a pseudo-terminal is easy to open).

- **Orchid's own protected writes** go through one writer, `writeProtected`, which notes the text
  for the watch (a final review found the watch flagging a skill turned off from Discord, a
  plugin disabled after a retire, and an owner-approved PR fast-forwarded onto main, each of
  which would have turned Idle on). The baseline follows HEAD when it moves to a commit on
  origin/<base>; that is also why the orchestrator may run exactly `git merge --ff-only
  origin/<base>` in the main checkout, and the hook's advice quotes only commands the shell
  policy allows (a test checks it). *Superseded in part (2026-12-07, #89):* this allowed a bare
  `git pull --ff-only` too, which follows main's upstream config wherever an agent points it. The
  pull now names the base (`git pull --ff-only origin <base>`), and where main may be is decided by
  the forge, not by any command check: see
  [What main fast-forwards from stays put](2026-12-07-what-main-fast-forwards-from-stays-put.md).

Limits, stated plainly: an agent runs as the owner's user. It can leave the process tree (double
fork) and the service (`systemd-run --user`), and it can rewrite or delete the ledger rows and
events the watch reads, so a careful forger can leave no trace. These checks close the easy paths
and catch forgery by ordinary means; separating agents from the owner's user is the OS sandbox,
#80.

## Extending it

A new owner-only power: add an entry to `OWNER_ONLY` and call `requireOwner` where the power is
used; from a terminal while agents run it becomes a Discord confirm, and the watch checks it, with
no further work (add an undo line to `UNDO` in watch.ts if its effect cannot be put back). A new
owner-only ledger setting: add it to `isOwnerSetting` (src/authority/applied.ts) so the watch
guards it. A new Orchid question tag: give it a `:` and it is reserved. A new protected file: add it to
`src/authority/paths.ts`.
