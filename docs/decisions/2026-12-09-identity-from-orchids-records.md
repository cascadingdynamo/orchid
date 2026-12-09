---
description: Who calls comes from Orchid's own records - the socket the daemon bound for a session, or the session record the supervisor wrote with a key only that session holds - never from ORCHID_ACTOR or other labels in an agent's environment or request; a stream's lane comes from its tasks, not the --lane flag (#318, #309, #315).
topic: actor identity caller ORCHID_ACTOR ORCHID_ROLE ORCHID_SESSION_ID ORCHID_SESSION_KEY session record bound socket agent.sock orchestrator worker reserved id declined label lane canOpen stream open fix-only pacing
status: active
areas: src/authority, src/daemon, src/supervisor, src/cli, src/hooks, src/streams
---
# 2026-12-09: Identity and lane come from Orchid's records

## The class

#317 class 5: authority taken from what the caller says instead of what Orchid knows. Reviews
found it in three shapes:

- **Who calls** (#318, #309). `ORCHID_ACTOR` became an event's actor, the checkpoint's asker and an
  agent's id. The shared `agent.sock` took the role and session a call named, so a worker that
  reached it could call as the orchestrator. Run locally, `actor()` took any folder that was not a
  worker's worktree, with a made-up session, for the orchestrator. A legacy agent row with a
  reserved id was filtered out before the session match, so its worker fell through to the
  orchestrator.
- **Which lane** (#315). `canOpen` paced the stream's lane, which `stream open --lane` sets freely,
  so `--lane fix` opened feature work while pacing allowed only fixes.

Each instance had been fixed one at a time before. They keep coming back because many call sites
read the environment themselves.

## Decided

1. **One function decides who calls:** `actor()` in src/authority/actor.ts. It answers from
   one of these sources:
   - **The socket the call arrived on.** The daemon binds each socket to one session: a worker's
     socket to the worker the pool started, and the shared `agent.sock` to the orchestrator
     session the supervisor runs now. The call's own labels are ignored. The CLI gets the bound
     identity in-process (`CliDeps.bound`), never through the environment.
   - **The session record the supervisor wrote** when it started the session: the session id,
     role and agent, plus a hash of a random key. The key goes only into that session's
     environment (`ORCHID_SESSION_KEY`). This covers what runs in the session's own process
     rather than through the socket, such as hooks. A session id without its key names no
     one. The ledger is readable to workers, so the id alone is not proof. A record counts only
     while its session runs (the orchestrator's session row has not ended; the worker's agent
     row still holds the session and is running). Every teardown forgets it, and the daemon
     forgets them all as it starts. The read tools (Read, Grep, Glob, LS) are refused anything
     under /proc's process folders, where another session's key sits in its `environ`.
   - **No agent variables:** the owner's terminal, or `unconfirmed` while a supervisor runs, as
     before.
   - **An agent process with no record while a supervisor runs, or where Orchid can't tell
     whether one runs** (no project to open, say a bogus `ORCHID_ROOT`): a worker with no name.
     The role variable never counts unless Orchid has checked that no supervisor runs.
   - **No supervisor at all** (a plain Claude Code session and its subagents): the ledger's rows
     by session, and the role variable, placed by folder as before. There is no OS boundary and
     no daemon to protect in that case.
2. **`ORCHID_ACTOR` in an agent's environment is ignored.** It labels only the owner's own
   commands (`owner (Discord)`). An agent's id is its ledger row's id, or the plain role. A row
   whose id is reserved, or not a plain `[A-Za-z0-9._-]{1,64}` name, is still matched (kind
   worker) and named `worker`. The refused id comes back as `declined`, and the CLI logs one
   `authority.reserved_id_declined` per command.
3. **Every authority check takes its actor from that function**, through the CLI's memoised
   `callerOf(deps)`. That covers event actors, `task.reviewed`, idle `by`, merge callers, hooks'
   roles, the checkpoint's asker and an agent's own task. A guard test fails if any other src/
   file reads an identity variable from an environment.
4. **The lane comes from the task** (`streamLane` in src/streams/lane.ts). With `--task`, the
   stream's lane is its tasks' lane. A `--lane` that differs is refused, and so are tasks in two
   lanes, a `--lane` with no task to take a lane from, and a task id not in the ledger. An
   agent's `orchid task add` takes its lane from the task (`taskLane`: its wording, or a bug it
   serves), and a `--lane` that differs is refused. The owner may choose any lane; the choice is
   logged as `stream.lane_chosen`. #319's T4 reuses the same function. An unknown `lane:<x>` issue label falls back to
   `laneFor`'s default, and the fallback is logged.

## Not done here, and why

- **Restricted mode** (no bubblewrap, native Windows). Nothing at the OS level stops a worker
  from opening `agent.sock` and calling as the orchestrator, or from reading another process's
  environment. This is unchanged and documented (docs/guide/sandbox.md).
- **`jobHeld`** is still the client's claim (#106 step 7).
- **The orchestrator's Explore and Plan subagents** share its session, so they act as the
  orchestrator. That is by design: they are read-only.
- **#294** lands with #276.
