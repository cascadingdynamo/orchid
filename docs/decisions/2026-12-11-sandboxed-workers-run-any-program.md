---
description: In the OS sandbox a worker runs any program and any shell form Orchid can read (#598, #599); no documented guarantee depended on its program list there. Protected files named on the line, git steered by variables or config, deletes, forge tools and writes outside the worktree are still refused, and one refusal names every problem. Restricted mode, Windows and an unknown mode stay as strict as before. A workerBash the owner narrowed is enforced in every mode.
topic: sandboxed worker program list workerBash judgeBash refusal loops variables mkdir heredoc orchestrator version query one refusal names all strict mode narrowed
status: active
areas: src/authority, src/supervisor, src/hooks
---
# 2026-12-11: Sandboxed workers run any program

## Why

In a real run a worker couldn't `mkdir`, use a loop, or list files beside `git status`. The two
checks kept separate program lists that disagreed, and each refusal named one problem, so a line
was refused several times over. [The OS sandbox is the control](2026-12-09-os-isolation-is-the-control.md);
a command check there is only a first filter.

## What each guarantee rests on, in sandboxed mode

| Row of [the guarantees](../guide/guarantees.md) | Rests on | Uses the program list? |
| --- | --- | --- |
| C, credentials | kernel | No. `node` and `python3` were always listed and can read what any program can. |
| P and S, protected files and Orchid's state | kernel; the landing hold for tracked files in the worker's own worktree | No |
| K and N, sockets and network | kernel | No |
| T, the file tools | the file-tool checks, unchanged | No |
| Destructive commands | the destructive check, unchanged, and snapshots | No |
| A and L | restricted mode only | Yes, there, unchanged |

## What changed

- A sandboxed worker in its own worktree has no program list, and may use loops, variables,
  `$( )`, heredocs and background jobs.
- The orchestrator keeps its list, and may use the same shell forms and ask tools their version.
- A write whose file Orchid can't tell (`patch`, `sed -f`, `> "$f"`) is left to the sandbox when the
  line names no protected file. A credential Orchid can't rule out is left to it too; one it finds is refused.
- A delete of files named by a variable is refused with advice, where it asked the owner a
  question only the agent could answer.

## What stays refused

Git with words, variables or settings Orchid can't read; a named protected file; a write outside
the worktree; `gh`, `glab`, `sudo` and their kin; a program named only when the line runs.

`workerBash` with a default program removed is the owner's narrowing, so it is enforced in every
mode. The hook treats a session as sandboxed only when the supervisor started it with
`agentSandbox.required` on, off Windows. Anything else is strict.

Known limit, not new: a worker can write its own worktree's `.claude/settings.json` through a
program it runs ([#186](https://github.com/cascadingdynamo/orchid/issues/186)).
