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
(`carriedDecisions`, src/authority/approval.ts; Denies too since [#708](2026-12-22-a-decision-the-owner-can-see-keep-and-finish.md)), and says to run it exactly as written. The rule is
unchanged: the exact line, the same folder and what it would lose, used once. Nothing broader is allowed.

## Discarding changes in an Orchid-made worktree still asks

Orchid made the worktree, but no record shows who changed a file in it: agents and the owner write
as the same user, and the owner may edit a stream's worktree. Telling them apart needs ownership
tracking, which the owner ruled out. A snapshot alone isn't authorization (owner, 2026-12-11).
The question recommends Allow, and the carry-over above means one answer is enough.

## Scratch work a sandboxed worker does

Guarantee served: destructive commands lose no owner work. In the OS sandbox, a worker writes only
its worktree, its temp folder and its cache, and only the worktree holds work.

- Its temp folder holds no work: `"$TMPDIR/<path>"` at any depth, a folder `cd "$TMPDIR" &&` lands
  in (the supervisor knows the folder), and a variable the line sets once to `$TMPDIR/...` or to
  `$(mktemp)` / `$(mktemp -d)`. Trusted only when the parsed line sets neither TMPDIR nor PATH
  (`read`, `export`, prefixes and quoting included) and nothing on it may define mktemp another way
  (a function, alias, hash, source or eval). Never from the raw text (review of the first version).
- A folder Orchid can't know (`cd "$(...)"`, a `cd` that may have failed) keeps main's answer:
  refused, with advice that works when followed (a test runs each advice form). A first version
  let plain names there run; review showed `cd "$(echo sub)" && rm -rf deep` deleting an ignored
  `.env.local`, and names reaching the worktree from above, so it was dropped.
- A wrapper's words after the command it runs (`timeout 60 node "$f"`) are that command's, and
  `time ( ... )` reads as the subshell. `${PIPESTATUS[0]}` beside `$(date)` hides no command.
- For a sandboxed worker, git's rules apply only where git may run on a parsed line: a word that
  is git, a command name the shell works out, `eval`, or a shell given a script by a variable
  (a script in the temp folder aside, which runs as `bash ./run.sh` does).
- Its file tools may write its own temp folder (`isWorkerTmpOf` holds the hook's TMPDIR to that agent's).

Not done: arrays, functions and `for ((...))` still don't parse, so their lines are refused as
before. Reading them is a parser change, larger than this fix.

Restricted mode is unchanged: its grammar refuses all of these as before.

## The refusal record

The ledger cut a refused line at 300 characters, so a reason could quote an `rm` past the cut.
Lines are now kept whole up to 2000 characters, with the cut marked, and the hook records its reason.
