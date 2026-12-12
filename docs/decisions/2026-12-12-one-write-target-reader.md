---
description: Every check reads a write's target through one reader that follows variables the line sets once and judges a write after a cd that may have failed from every folder it may land in; a refusal never rejects its own advice (#634).
topic: refusal write target redirect cp mv variable TMPDIR mktemp literal path cd may fail advice resolver
status: active
areas: src/shell, src/authority, src/supervisor
---
# 2026-12-12: One write-target reader

## Why

Gate run 2 (#605) had 8 refusals from the command reader, 6 unjustified. The checks that read a
redirect's, cp's or mv's target each read it their own way, none followed a variable set earlier on
the same line, and two refused a line written exactly as their own advice said.

## Decision

- `src/shell/write-target.ts` is the only reader of where a write lands. The destructive check, the
  supervisor's sandboxed and strict checks, the hook's protected-path check, restricted mode's tier,
  the line's disk view (line-disk.ts) and the walk's `cd` all ask it.
- It reads a word from its glob source, so mixed quoting reads as bash reads it. The parser now marks
  a quoted letter right after `$NAME` (`"$TMPDIR"'b'`), so the name ends where bash ends it.
- It follows `$TMPDIR` and a variable the line sets exactly once, by a bare `NAME=value` before the
  word, to `$TMPDIR/...`, `$(mktemp)`/`$(mktemp -d)`, or a plain literal path. A literal path is
  judged as if written out, so protected paths and writes outside the worktree stay refused. Any other
  variable (set later, twice, by `read`, `+=`, a loop, or holding `$HOME`) stays unknown and the checks
  fail closed, as before. A `..` after a variable is not followed.
- A dynamic sed script whose only expansion is `$TMPDIR` is read with the worker's folder put in, so it
  no longer counts as a command that may make links.
- Where a `cd` that may have failed leaves the shell in one of a few known folders (a `&&` chain broken
  by `;` or a newline), a write is judged from each of them. This does not assume `cd "$TMPDIR"` works:
  the start folder is one of them.
- Restoring a backup over a tracked file (`cp "$TMPDIR/p.py" src/x.py`) runs when the file holds no
  uncommitted work. Over uncommitted work it asks the owner (recommending Allow), the ordinary rule for
  losing work, rather than refusing.
- The write places a refusal may advise are a table (`ADVICE`) the refusal texts are built from. The
  restricted-mode refusal no longer advises `"$TMPDIR/<name>"`, which restricted mode refuses.

## Guards

- `test/authority/refusal-advice.test.ts`: the run-2 lines and each #634 case beside the same shape
  that must still be refused; "a refusal never rejects its own advice", a generated table over
  refused lines, writers and names, in sandboxed and restricted mode.
- `test/shell/write-target.test.ts`: what the reader follows and leaves unknown, and source guards that
  no other module reads a `$NAME/...` word, `$TMPDIR` or a mktemp folder, and that every module judging
  a write redirect calls `writeTarget`.
