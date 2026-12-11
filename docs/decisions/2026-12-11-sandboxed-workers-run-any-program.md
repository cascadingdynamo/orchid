---
description: In the OS sandbox a worker runs any program and any shell form Orchid can read (#598, #599); no documented guarantee depended on its program list there. Protected files named on the line, git steered by variables or config, deletes, forge tools and writes outside the worktree are still refused, and one refusal names every problem. Restricted mode, Windows and an unknown mode stay as strict as before. A workerBash the owner narrowed, or a settings file that changes the sandbox, keeps the strict checks.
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
| Destructive commands | the destructive check, and snapshots | No |
| A and L | restricted mode only | Yes, there, unchanged |

## What changed

- A sandboxed worker in its own worktree has no program list, and may use loops, variables,
  `$( )`, heredocs and background jobs.
- The orchestrator keeps its list and its shell grammar, so the list holds. It may ask tools their
  version and put reading commands beside git. `orchid run` starts project code in its sandbox, as before.
- A write whose file Orchid can't tell (`patch`, `sed -f`, `> "$f"`) is left to the sandbox when the
  line names no protected file. A credential Orchid can't rule out is left to it too; one it finds is refused.
- A sandboxed worker's delete doesn't ask the owner when the snapshot just taken holds every file:
  the sandbox keeps the delete in the worktree, and the snapshot undoes it. It still asks when the
  snapshot left a file out, when a `.env` file is at the worktree's top, and for history edits.

## What stays refused

Git with words, variables or settings Orchid can't read; a named protected file; a write outside
the worktree; `gh`, `glab`, `sudo` and their kin; a program named only when the line runs.

## When the checks are strict

One test decides (`sandboxIsControl`, src/supervisor/permissions.ts), before each command. All must hold:

- the session runs in the OS sandbox, off Windows;
- no Claude Code settings file says anything about the sandbox that may let a command out of it or
  widen it (`excludedCommands` runs commands outside it), and each one can be read;
- the owner took no program off the default `workerBash`. A narrowed list is the owner's choice.

Otherwise every check is as strict as before. When a later release adds a program to the default
list, a project whose config holds the older list counts as narrowed until it is added there.

Known limit, not new: a worker can write its own worktree's `.claude/settings.json` through a
program it runs ([#186](https://github.com/cascadingdynamo/orchid/issues/186)).
