---
description: A sandboxed worker's scratch work in its own temp folder runs unasked, an unused Allow reaches the worker that replaces the asker after a restart as the exact line, and a refused line is recorded whole (#617). Discarding changes in an Orchid-made worktree still asks.
topic: approval restart carry-over replacement worker temp folder TMPDIR mktemp unplaced cd redirect timeout time subshell PIPESTATUS refusal record discard own worktree
status: active
areas: src/authority, src/shell, src/supervisor, src/hooks
---
# 2026-12-11: Scratch work, and approvals across a restart

## Why

A short real run (#617) lost an Allow when Orchid restarted, and refused ordinary scratch work.

## Approvals across a restart

Without Discord the owner answers by stopping Orchid ([In the terminal](../guide/questions.md#in-the-terminal)):
a terminal can't prove it is the owner while agents run as the same user. The docs say so and the
code enforces it, so the docs stay. The stop ends the worker that asked. #615's carry-over gives an
unused answer to the replacement only for the exact line, folder and circumstances, and the
replacement wrote its own line (`git checkout` for `git restore`), so every replacement asked again.

Now the replacement's brief names each unused Allow of an ended worker of its task and folder
(`carriedApprovals`, src/authority/approval.ts), and says to run it exactly as written. The rule is
unchanged: the exact line, the same folder and what it would lose, used once. Nothing broader is allowed.

## Discarding changes in an Orchid-made worktree still asks

Orchid made the worktree, but no record shows who changed a file in it: agents and the owner write
as the same user, and the owner may edit a stream's worktree. Telling them apart needs ownership
tracking, which the owner ruled out. A snapshot alone isn't authorization (owner, 2026-12-11).
The question recommends Allow, and the carry-over above means one answer is enough.

## Scratch work a sandboxed worker does

Guarantee served: destructive commands lose no owner work. In the OS sandbox, a worker writes only
its worktree, its temp folder and its cache, and only the worktree holds work.

- `"$TMPDIR/<path>"` at any depth, and paths under a `d=$(mktemp -d)` the line sets once, are its own temp folder.
- A plain name from a folder Orchid can't place runs when no changed file, `.env`, git's files or
  the worktree itself ends with it. Not with `extraWrite`, which may hold the owner's work.
- A wrapper's words after the command it runs (`timeout 60 node "$f"`) are that command's, and
  `time ( ... )` reads as the subshell. Neither hides git any more than the plain command.
- `${PIPESTATUS[0]}` beside `$(date)` hides no command.
- Its file tools may write its own temp folder (`isWorkerTmpOf` holds the hook's TMPDIR to that agent's).

Restricted mode is unchanged: its grammar refuses all of these as before.

## The refusal record

The ledger cut a refused line at 300 characters, so a reason could quote an `rm` past the cut.
Lines are now kept whole up to 2000 characters, with the cut marked, and the hook records its reason.
