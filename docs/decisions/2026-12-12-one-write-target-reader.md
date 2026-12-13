---
description: Every check reads a write's target through one reader that follows exactly what main followed ($TMPDIR, and for "holds no work" a variable set once to $TMPDIR/... or a plain mktemp folder), reads mixed quoting as bash does, lets a backup be restored from the temp folder, and shows only advice the same checker runs; following more of a line was cut to #665 after five review rounds (#634, #648).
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
  `tmpdirPlace`); the hook's git and script-in-temp checks ask `inSessionTmp`. The hook's protected-path
  check (bash.ts `readOut`) and the line's disk view (line-disk.ts `redirectEffect`) ask `writeTarget` too
  for a word holding a variable, and judge the one path it gives; a literal name they still read
  glob-aware (every name a glob may match). Controller's decision (cut review 1): once #665 widens
  following, a check outside the shared reader would silently not follow, a hole only that reader sees,
  so the source guard holds every redirect check to `writeTarget` with no named exemption. No other
  module reads a `$NAME/...` word, `$TMPDIR` or a mktemp folder.
- **Text without its source**: a caller holding only a word's text reads it through `textSource` (glob.ts),
  which keeps a U+0001 in it a letter, never the glob mark; the parser marks one in an unquoted word too.
  Before (cut review 1), `rm -f "n^A.md"` was judged as `n.md`. A text-only word read for the temp
  folder (`inSessionTmp`, a script a shell runs) holding a glob or `~` is not read as one name.
- **What it follows: main's rule, unchanged.** `$TMPDIR`, where nothing on the line sets TMPDIR or PATH,
  may make or move a link, may change what a command runs (alias, hash, enable, source, eval) or can't
  be read; and, for "holds no work" only (a redirect or delete there loses nothing), a variable the line
  sets exactly once by a bare assignment to `$TMPDIR/...` or a plain `$(mktemp)` / `$(mktemp -d)`. Every
  other variable is unknown. A path under `$TMPDIR` may now be any literal name (`"$TMPDIR/my file.md"`,
  which the advice names), never with `..`.
- **An in-place edit's backup moves a link** (cut review 1, and #672 P4): sed `-i SUFFIX`, `-iSUFFIX`,
  `-i'SUFFIX'`, `--in-place=SUFFIX`, with `-e` or `-f`, and perl's switches read as perlrun reads them
  (`-0777pi`, `-l0pi`, `-0777pi'sub/*'`; a bundle with a switch Orchid doesn't know and a later `i` is read
  as in place), rename the file edited to its backup, so a link edited becomes a link at the backup's name.
  The table (writes.ts `backups`) marks each backup. A backup counts as moving a link (like mv: the line no
  longer trusts `$TMPDIR`, and line-disk refuses a later command beside it) only where the file edited is a
  link now or can't be placed, the backup's own place can't be read, or it lands in the temp folder from
  outside it (cut review 2, item 4). So `sed -i.bak s/a/a/ al; echo x > al.bak`, the exact #672 line
  `sed -i'sub/*' s/a/a/ hk; cp x.py sub/hk`, and `perl -0777pi -e … hk` are refused, while
  `sed -i.bak 's/a/b/' x.py; npm test > "$TMPDIR/t.log"` and `perl -pi.bak -e … x.py && …` run, as on main.
- **`~`** (cut review 2): bash expands `~` only at a word's start (and after `:` or `=`), so `a.ts~` and
  `src/~tmp` are plain names. A quoted or escaped leading `~` (`"~/w.md"`, `\~/w.md`) is a folder named
  `~`, read so by every checker: the destructive check passes the word's source at every call
  (`resolvePath` requires it), so emptying a file with work there asks; the hook reads it as `./~/…`, so a
  link the agent made at `src/~` is followed (the hook's P4).
- **Mixed quoting**: a word is read from its glob source. The parser marks a quoted letter right after
  `$NAME`, so `"$TMP"'DIR/a.ts'` is `$TMP` then `DIR/a.ts`, not the temp folder (main read it as
  `$TMPDIR/a.ts` and let `rm` delete it unasked). A sed script whose only expansion is `$TMPDIR` is read
  with a path put in, so it no longer makes `$TMPDIR` unknown: the advised `sed '…'"$TMPDIR"'…' -- x.py >
  "$TMPDIR/t_old.py"` runs. A quoted `"~/a"` is the relative path `~/a`, as bash writes it.
- **Restoring a backup**: `cp "$TMPDIR/p.py" src/pkg/parse.py` runs when the target holds no
  uncommitted work; over uncommitted work the owner is asked (the ordinary rule for losing work), not refused.
- **Advice checked before it is shown** (controller's decision, cut review 2; src/shell/advice.ts): a
  refusal of a write Orchid can't place, or won't allow, names every unknown part of the line (each
  expansion in the target, `..`, a cd that may fail or whose folder expands, and every command that stops
  Orchid trusting `$TMPDIR`, all of them: `lineTargets` records each). It then builds the lines its advice
  would mean, the whole line kept: the target as `"$TMPDIR/<name>"` and as a worktree name, `;` and line
  breaks joined with `&&`, each distrusting command or prefix dropped and all of them, and a move written
  as `cp … && rm -f …`. Each runs through the same decision in the same mode (`check`: decidePermission
  with the session's context, hook checks included), and only those it allows are shown, as "This runs:".
  If none passes, it offers `bash "$TMPDIR/run.sh"` (a script written with the Write tool) when that
  passes. The command that writes is never dropped. The check runs with `advising` set, which gives no
  advice, so it never recurses. Cost: at most 8 candidates and the fallback per refusal, only on a
  refusal; measured about 2 ms more per refusal (3.9 ms without advice, 5.9 ms with, on the probe's lines).
  This replaced the ADVICE table, `unknownTarget`, `CdBefore.viaTmp`, `writesIntoTmp` and the drop rules.
  A caller with no checker (the hook handler's destructive check) shows only the unknown parts.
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
  run; the cut review's holes (a U+0001 name beside its plain counterpart, every in-place backup
  spelling, a glob in a temp script's name); and **"a refusal never rejects its own advice"**: refused
  lines × writers × names (seeds include rows 1 and 3, row 1 as the issue writes it, `declare -i`,
  arithmetic, `ulimit`, `export PATH`, a move and an unreadable sed script beside the write, eval, source,
  `.`, alias and enable, `export`/`declare TMPDIR`, `PATH=` and `TMPDIR=` prefixes, a bare `TMPDIR=X`,
  loop variables, a substitution, `..`, a link out of the temp folder, two causes on one line, `source`,
  `hash -r`, a cd into a name under `$TMPDIR`); each form a refusal shows must pass every checker of that
  mode and differ from the refused line. Cut review 2's holes beside the everyday lines main runs
  (quoted `~` over work asks, perl's bundles, sed's quoted suffix, plain-file backups, `a.ts~`) and the
  hook's P4.
- test/shell/write-target.test.ts: what the reader follows and leaves unknown, mixed quoting, the named
  causes (all of them, in order), and the source guards: only write-target.ts reads a `$NAME/...` word, `$TMPDIR`
  or a mktemp folder; every module judging where a redirect lands calls writeTarget, with no exemption;
  every fallback from a word's text to its source goes through `textSource`.
- Acceptance, checker-only against main's dist (hook, sandboxed clean and dirty, restricted): the table
  of every corpus line whose verdict differs from main is in PR #648's comments.
