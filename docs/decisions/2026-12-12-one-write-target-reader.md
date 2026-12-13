---
description: Every check reads a write's target through one reader that follows exactly what main followed ($TMPDIR, and for "holds no work" a variable set once to $TMPDIR/... or a plain mktemp folder), reads mixed quoting as bash does, lets a backup be restored from the temp folder, and names each unknown part of a refused line with a fixed instruction; following more of a line was cut to #665 after five review rounds (#634, #648).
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
- **An in-place edit's backup moves a link** (cut review 1; narrows #672 P4, does not close it): sed `-i SUFFIX`, `-iSUFFIX`,
  `-i'SUFFIX'`, `--in-place=SUFFIX`, with `-e` or `-f`, and perl's switches read as perlrun reads them
  (`-0777pi`, `-l0pi`, `-0777pi'sub/*'`; `-F` takes its pattern only from its own word, so `perl -F -i …`
  is in place; only -e, -E, -I, -M and -m take the next word), rename the file edited to its backup, so a link edited becomes a link at the backup's name.
  The table (writes.ts `backups`) marks each backup. A backup counts as moving a link (like mv: the line no
  longer trusts `$TMPDIR`, and line-disk refuses a later command beside it) only where the file edited is a
  link now or can't be placed, the backup's own place can't be read, or it lands in the temp folder from
  outside it (cut review 2, item 4). So `sed -i.bak s/a/a/ al; echo x > al.bak`, the exact #672 line
  `sed -i'sub/*' s/a/a/ hk; cp x.py sub/hk`, and `perl -0777pi -e … hk` are refused, while
  `sed -i.bak 's/a/b/' x.py; npm test > "$TMPDIR/t.log"` and `perl -pi.bak -e … x.py && …` run, as on main.
  **perl is read as not in place only where Orchid can be sure** (cut review 4, the controller's class
  fix, tightened in cut review 5): every word up to the script is literal, double-quoted with a literal
  `-` head (read up to its first expansion), or one bash works out that can't start with `-` and can't
  vanish. A brace counts only if no choice is empty (`{,}` vanishes); a glob only where the word after it
  would end the switches too (nullglob); a leading `~`, `~+`, `~-` or `~user` only as the value right after a bare
  `-e`, `-E` or `-I` (perl takes it whatever it holds; with a `/` after it, it never vanishes:
  `perl -I ~/perl5/lib/perl5 script.pl` runs) or as the last word on perl's command (nothing after it is
  a file to edit: `perl -ne 'print' ~/.bashrc` runs). Anywhere else the line may have set HOME, PWD or
  OLDPWD to anything, even nothing, in more ways than a checker can follow (a `$( )` after an assignment,
  a prefix on a nested shell or eval, `BASH_ENV`, a function body, a loop condition, a `case` arm: cut
  review 6, hole 1), so the owner's decision is to read no line state at all here. Newly refused vs
  main, a listed shape: a `~` script or file with files after it (`perl ~/bin/tool.pl a.ts`, `cd sub &&
  perl ~/bin/t.pl a.ts`, `perl -ne 'print' ~/notes.txt a.ts`; in short, a `~` script or file followed by any
  word). Its refusal names that cause and says to write the path out (cut review 7); a value word's tilde
  prefix may hold no glob (`~*/x` may vanish under nullglob), so only `~/…`, `~+/…`, `~-/…` and `~name/…`
  count. A last `~` word counts only without braces (`~{,+/hk}` is two words), a tilde
  prefix holding a quote stays a pattern when it holds a brace too (bash expands the braces first), and a word
  with an unquoted `$` or backtick never ends perl's switches: its fields split, and a glob before them may
  vanish (`X=" -pi hk"; shopt -s nullglob; perl -e1 zz*$X`; cut review 8). Its refusal says so and says to put
  the word in double quotes (`"src/$f"`, `~/"notes/$f.txt"`) or, for a file, to put -- before it. A brace
  alternative that starts with `~` counts as a `~` word (`{~,hk}`), and a tilde word whose `$` is inside double
  quotes (`~/"$f"`) is one word (cut review 9). Every letter of every bundle is one whose rest-of-word reading was checked
  against perl's source (perl.c `moreswitches`): `-V` and `-d` go on to the next letter unless `:` (or
  `t:`, `=`) follows, so `-Vpi`, `-dpi` and `-dtpi` edit in place (the reviewer ran them on a scratch
  file); `-F`, `-C` and `-D` take their word only up to whitespace, so only a literal rest without any is
  read (`perl -F' -pi' -e1 hk` edits in place; this closes a pre-existing hole too). The word after a bare
  `-e`, `-E` or `-I` is perl's value whatever it is, so a literal or double-quoted one is read as the
  value: `perl -pe "s/VERSION/$VERSION/" a.ts > "$TMPDIR/v.ts"` runs as on main. The parser's
  `Word.single` is carried to the walk's visitors and `Arg.single` for this; a word holding `${!` is
  never single (`a=@; "${!a}"` expands like `"$@"`: cut review 6, hole 2). An unquoted value (`perl -pe
  1 $X -i hk`) may split or vanish and stays unsure. The reader was checked against real perl on scratch
  files with the security reviewer's oracle (an import hook that reports `$^I` and `@ARGV` and exits
  before any file is read): over 3,371 perl lines, no line perl edits in place is read as not. Anything else is read
  as an in-place edit whose backup's place can't be read: `perl $X -i'sub/*' …`, `"$X"`, `$(echo -e1)`,
  `-$X -i…`, `perl -e -i{,} hk`, `perl -I -i{,} …`, `perl -pe 1 "$X" al`, an unknown letter. Every
  everyday one-liner still runs: `-lane`, `-F,`, `-0777 -ne`, `-Mstrict -e`, `-pi.bak`, `-V:version`,
  `-d:Foo`, `-pi.bak -e … src/pkg/*.py`.
  Still open in #672 (cut review 3, P2): an edited file Orchid can't place (`sed -i.bak s/a/a/ $X; echo x >
  al.bak`, a glob, braces, a loop variable, `find -exec`, `xargs`), and one an earlier readable command turns
  into a link (`git checkout HEAD -- sl; sed -i'sub/*' …`). In the unsandboxed hook, `npm test; sed -i.bak
  's/a/b/' a.ts; rm -f a.ts.bak` goes from run to refused: the rm removes the link itself, so that form
  closes no hole (the `echo x > a.ts.bak` forms do); it is the price of the P4 class. perl's own code (`perl -e 'rename …'`) reaches the
  same, and main accepts it.
- **`~`** (cut reviews 2, 3 and 4): bash expands `~` only at a word's start, and after the `=` or a `:`
  of a word shaped like an assignment (`foo=~/x`, `PATH=a:~/bin`; not `sub/x=~y` or `a:~/x`), and only
  when its whole prefix up to the first `/` is unquoted. bash drops a `\⏎` while it reads the line, before
  that test, so `~\⏎/.bashrc` is home (cut review 4, security 1). So `a.ts~` and `src/~tmp` are plain names, and a
  quoted or escaped `~` (`"~/w.md"`, `\~/w.md`, `~""/w.md`, `~"/w.md"`, `~\/w.md`) is a folder named
  `~`; the parser marks it a letter, and every checker reads it so: the destructive check passes the word's source at every call
  (`resolvePath` requires it), so emptying a file with work there asks; the hook reads it as `./~/…`, so a
  link the agent made at `src/~` is followed (the hook's P4).
- **Mixed quoting**: a word is read from its glob source. The parser marks a quoted letter right after
  `$NAME`, so `"$TMP"'DIR/a.ts'` is `$TMP` then `DIR/a.ts`, not the temp folder (main read it as
  `$TMPDIR/a.ts` and let `rm` delete it unasked). A sed script whose only expansion is `$TMPDIR` is read
  with a path put in, so it no longer makes `$TMPDIR` unknown: the advised `sed '…'"$TMPDIR"'…' -- x.py >
  "$TMPDIR/t_old.py"` runs. A quoted `"~/a"` is the relative path `~/a`, as bash writes it.
- **Restoring a backup**: `cp "$TMPDIR/p.py" src/pkg/parse.py` runs when the target holds no
  uncommitted work; over uncommitted work the owner is asked (the ordinary rule for losing work), not refused.
- **Causes named, never a rewritten command** (the owner's decision after cut review 3; src/shell/advice.ts):
  a refusal of a write Orchid can't place names every unknown part of that write (in the sandboxed checks
  the first refused write on the line, as main reports one; restricted mode names every one), each with a short fixed
  instruction: an expansion in the target, `~+`/`~-` and an assignment's `~` among them ("write the name
  out, under "$TMPDIR/" or in your worktree"; in restricted mode only the worktree), a quoted `$` (a folder
  named `$TMPDIR`: "write "$TMPDIR/…" in double quotes"), `..` ("name the file without `..`"), a cd that
  may fail ("join the cd to the write with &&" only where the cd's folder is a literal path inside the
  worktree; a cd into `$TMPDIR` is #675, so there "name the file by its full path in your worktree, or as
  "$TMPDIR/<name>", not through the cd"), an expansion in a cd's folder, an unknown folder ("give the
  file's full path in your worktree, or drop the redirect and read the output": after source or alias a
  name from the worktree's top is still refused), and every command that stops Orchid trusting `$TMPDIR`
  (`lineTargets` records each with its kind). Its instruction follows the kind (cut review 4): state a
  separate command wouldn't keep (source, `.`, alias, enable, eval, PATH or TMPDIR set by prefix, export or
  assignment): for a redirect, "drop the redirect and read the output, or write the file into your
  worktree by its full path"; for rm, cp or mv, which need none of that state, "run the command that
  writes as its own command, apart from the rest of the line" (cut review 5); an mv out of the temp folder: "copy it with cp, then delete the temp file with rm"; a link maker
  (ln, `cp -s`, `cp -l`): "copy the file instead of making a link"; a command that changes files (mv, `cp
  -r`, hash -r): "run it as its own command first, then the write"; the writer itself, or an mv into the
  temp folder (not trusted even alone): "copy it into the temp folder with cp, then delete the original
  with rm"; the writer itself otherwise: "write into your worktree instead, as a command of its own",
  unless the target already names an expansion. Causes are grouped by instruction first, so every
  instruction that fits is shown, and each instruction is said once; at most five causes are listed
  under one, then "and N more like them"; a shown word is cut at 80 characters. Restricted mode, which
  refuses `"$TMPDIR/…"`, is never pointed there (a quoted `$` gets "write the name out, in your
  worktree"; the text names the part of the name the quoted `$` is in, and only a leading `$TMPDIR` part
  outside restricted mode gets "write "$TMPDIR/…" in double quotes"). A `pushd +N` is no folder by name, so
  it is never joined to. A target with a quote that matters is shown with its quoted part
  in single quotes (`$TMP'D'IR/a.ts`), an equivalent spelling (the parser keeps no raw text). The test
  follows each instruction on the line it is given for, where that is mechanical. Round 3's generated "This runs: …" forms were
  removed: they could empty or delete files (`rm -f "$TMPDIR/a.ts"` → `rm -f "a.ts"`), drop commands the
  rest needed, steer around the owner's ask with a temp script, show #675's open hole as "This runs", and
  took 21 s on a 150-redirect line while the supervisor waited. No decision is made to build advice, so
  a refusal costs what its judgment costs.
  The lines of correctness review 5 MUST 2 that main runs (`declare -i`, `$((x+1))` assignments,
  `ulimit` beside a `"$TMPDIR/…"` write) run.

## Pre-existing holes this does not close

Main has them, and the cut changes none: PS4 with `set -x`, `BASH_CMDS`/`BASH_ALIASES`/`hash -p` remaps
(quoted or not); `export -p NAME=v`, `getopts --`, `jobs -x declare TMPDIR=…` and DEBUG traps changing a
followed name (#669); `D=$(mktemp -d); rm -rf $D/` (#670). The remaps are #668. Each is to close refuse-only
beside its legitimate counterpart.

## Guards

- test/authority/refusal-advice.test.ts: rows 2 and 4 beside the same shape that must still be refused
  or asked; rows 1 and 3 refused as main refuses them, naming what is unknown; the MUST 2
  lines; security review 5's quoted-name declarations refused in every mode beside counterparts that
  run; the cut review's holes (a U+0001 name beside its plain counterpart, every in-place backup
  spelling, a glob in a temp script's name); and **each refusal names causes that are on the line, each
  with an instruction whose example runs in every mode**: refused
  lines × writers × names (seeds include rows 1 and 3, row 1 as the issue writes it, `declare -i`,
  arithmetic, `ulimit`, `export PATH`, a move and an unreadable sed script beside the write, eval, source,
  `.`, alias and enable, `export`/`declare TMPDIR`, `PATH=` and `TMPDIR=` prefixes, a bare `TMPDIR=X`,
  loop variables, a substitution, `..`, a link out of the temp folder, two causes on one line, `source`,
  `hash -r`, a cd into a name under `$TMPDIR`); every word a refusal quotes must be on the refused line,
  every cause must carry an instruction, and every instruction's example must run sandboxed (clean and
  dirty) and, for the worktree-only ones, in restricted mode. A 150-redirect refusal costs about what
  judging the line costs. Cut review 2's holes beside the everyday lines main runs
  (quoted `~` over work asks, perl's bundles, sed's quoted suffix, plain-file backups, `a.ts~`) and the
  hook's P4.
- test/shell/write-target.test.ts: what the reader follows and leaves unknown, mixed quoting, the named
  causes (all of them, in order), and the source guards: only write-target.ts reads a `$NAME/...` word, `$TMPDIR`
  or a mktemp folder; every module judging where a redirect lands calls writeTarget, with no exemption;
  every fallback from a word's text to its source goes through `textSource`.
- Acceptance, checker-only against main's dist (hook, sandboxed clean and dirty, restricted): the table
  of every corpus line whose verdict differs from main is in PR #648's comments.
