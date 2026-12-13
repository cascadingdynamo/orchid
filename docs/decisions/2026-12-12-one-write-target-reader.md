---
description: Every check reads a write's target through one reader that follows exactly what main followed ($TMPDIR, and for "holds no work" a variable set once to $TMPDIR/... or a plain mktemp folder), reads mixed quoting as bash does, lets a backup be restored from the temp folder, and gives only advice that runs; following more of a line was cut to #665 after five review rounds (#634, #648).
topic: refusal write target redirect cp mv variable TMPDIR mktemp advice resolver mixed quoting backup restore scope cut
status: active
areas: src/shell, src/authority, src/supervisor
---
# 2026-12-12: One write-target reader (cut to main's following)

## Why

Gate run 2 (#605) had 8 refusals from the command reader, 6 unjustified. The checks that read a
redirect's, cp's or mv's target each read it their own way, and two refused a line written exactly
as their own advice said (#634).

## The scope cut (owner's decision, 2026-12-12)

PR #648 first followed variables the line sets (`R=$TMPDIR/fx`, `D=$(mktemp -d)`, literal paths) and
cds whose later writes land in the scratch folder (#634 rows 1 and 3). Five review rounds each found new
holes, or new refusals of lines main runs, as the reader followed variables through more shell forms:
an assignment that may not run, traps, functions, groups whose redirect fails, CDPATH, wrapper options,
`${!x}`, PS4, arithmetic, BASH_CMDS, then option words and quoted names (round 5: `export "x"=$(...)`
splits into a second assignment). Each round's fix was a larger grammar (`steadyLine`, `BASH_COMMANDS`,
`builtinArgs`, `knownWord`), and round 5 found it both too loose (a new hole) and too tight (`wait`,
`${X:-y}`, `ulimit` beside a mktemp variable refused). By the owner's final-round rule, #648 ships cut:

- **Ships**: the one reader; mixed quoting (#634 row 2); restoring a backup (row 4); honest advice.
- **Deferred to #665 (v0.7.0)**: following any variable beyond what main follows (row 1), cd-then-later
  writes in the scratch folder (row 3), and the steady-line machinery they need. That work stays in the
  branch history (c35aed59..64b7dfe6) with the five rounds' reports. The cut was re-applied on main's
  code (commit "revert: return the write-target checks to main's code"), not reduced from the round-4
  branch: main-equivalent following is then true by construction, and only the shipped parts are new.

## Decision

- `src/shell/write-target.ts` is the one reader of where a write lands. The destructive check (redirect,
  rm-family, cp/mv, tee, `sed -i`), the supervisor's sandboxed and strict checks, restricted mode's
  `outside` and the walk's `cd "$TMPDIR/..."` ask it (`writeTarget`, `lineTargets`, `holdsNoWork`,
  `tmpdirPlace`); the hook's git and script-in-temp checks ask `inSessionTmp`. No other module reads a
  `$NAME/...` word, `$TMPDIR` or a mktemp folder. The hook's protected-path check (`writtenProblem`) and
  the line's disk view (`nameOf`) keep reading a literal name glob-aware (every name a glob may match),
  which writeTarget doesn't; they follow no variable. Routing them through the reader comes with #665.
- **What it follows: main's rule, unchanged.** `$TMPDIR`, where nothing on the line sets TMPDIR or PATH,
  may make or move a link, may change what a command runs (alias, hash, enable, source, eval) or can't
  be read; and, for "holds no work" only (a redirect or delete there loses nothing), a variable the line
  sets exactly once by a bare assignment to `$TMPDIR/...` or a plain `$(mktemp)` / `$(mktemp -d)`. Every
  other variable is unknown. A path under `$TMPDIR` may now be any literal name (`"$TMPDIR/my file.md"`,
  which the advice names), never with `..`.
- **Mixed quoting**: a word is read from its glob source. The parser marks a quoted letter right after
  `$NAME`, so `"$TMP"'DIR/a.ts'` is `$TMP` then `DIR/a.ts`, not the temp folder (main read it as
  `$TMPDIR/a.ts` and let `rm` delete it unasked). A sed script whose only expansion is `$TMPDIR` is read
  with a path put in, so it no longer makes `$TMPDIR` unknown: the advised `sed '…'"$TMPDIR"'…' -- x.py >
  "$TMPDIR/t_old.py"` runs. A quoted `"~/a"` is the relative path `~/a`, as bash writes it.
- **Restoring a backup**: `cp "$TMPDIR/p.py" src/pkg/parse.py` runs when the target holds no
  uncommitted work; over uncommitted work the owner is asked (the ordinary rule for losing work), not refused.
- **Honest advice**: the write places a refusal may advise are data (`ADVICE`: `"$TMPDIR/<name>"`, under
  `"$TMPDIR/"`, a worktree name, a cd joined with &&, and moving a command to its own command), and the
  refusal texts are built from it. The `d=$(mktemp -d)` form is no longer advised: a copy into it isn't
  followed. Where something on the line stops Orchid trusting `$TMPDIR`, the refusal names that command
  and why (`export PATH=… sets PATH`, `mv … may make or move a link`) and advises running it as its own
  command, or, where it is the writing command itself, a name from the worktree (`distrustAdvice`). The
  temp folder is advised to a writer only where it can write there (`writesIntoTmp`: not mv, `cp -r`,
  ln). Restricted mode's refusal no longer advises `"$TMPDIR/<name>"`, which restricted mode refuses.
  The lines of correctness review 5 MUST 2 that main runs (`declare -i`, `$((x+1))` assignments,
  `ulimit` beside a `"$TMPDIR/…"` write) run.

## Pre-existing holes this does not close

Main has them, and the cut changes none: PS4 with `set -x`, `BASH_CMDS`/`BASH_ALIASES`/`hash -p` remaps
(quoted or not); `export -p NAME=v`, `getopts --`, `jobs -x declare TMPDIR=…` and DEBUG traps changing a
followed name (#669); `D=$(mktemp -d); rm -rf $D/` (#670). The remaps are #668. Each is to close refuse-only
beside its legitimate counterpart.

## Guards

- test/authority/refusal-advice.test.ts: rows 2 and 4 beside the same shape that must still be refused
  or asked; rows 1 and 3 refused as main refuses them, with advice that runs when followed; the MUST 2
  lines; security review 5's quoted-name declarations refused in every mode beside counterparts that
  run; and **"a refusal never rejects its own advice"**: refused lines × writers × names (seeds include
  rows 1 and 3, `declare -i`, arithmetic, `ulimit`, `export PATH`, a move and an unreadable sed script
  beside the write); each advised form is written as the advice says and must pass every checker of
  that mode, no refused line may already follow its advice, and every `ADVICE` entry must be reached.
- test/shell/write-target.test.ts: what the reader follows and leaves unknown, mixed quoting, the named
  cause, `writesIntoTmp`, and the source guards: only write-target.ts reads a `$NAME/...` word, `$TMPDIR`
  or a mktemp folder; every module judging where a redirect lands calls writeTarget (the two glob-aware
  readers listed with their reason).
- Acceptance, checker-only against main's dist (hook, sandboxed clean and dirty, restricted): the table
  of every corpus line whose verdict differs from main is in PR #648's comments.
