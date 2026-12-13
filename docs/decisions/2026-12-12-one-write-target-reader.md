---
description: Every check reads a write's target through one reader that follows variables the line sets once, on a steady line only (a positive grammar over what the shell itself does), and judges a write after a cd that may have failed from every folder it may land in; a refusal never rejects its own advice (#634).
topic: refusal write target redirect cp mv variable TMPDIR mktemp literal path cd may fail advice resolver steady line allowlist positive grammar builtin trap function IFS CDPATH arithmetic BASH_CMDS PS4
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
- **Steady lines only** (#648 review 2): two security rounds found holes with one root cause: the
  reader assumed a variable holds the value the line set it to, and bash breaks that in many ways
  (a trap that runs code between commands, a function body read as if it ran, a `{ }` group whose
  redirect fails and skips its body, CDPATH, an empty unquoted word that drops out of the command,
  `coproc`, `wait -p`, `exec {fd}>`). Patching constructs one by one is a denylist and kept missing
  some, so the reader now follows a line-set variable (and a `cd` to one) only on a STEADY line, an
  allowlist written once, in `steadyLine` (write-target.ts):
  - simple commands (words, assignments, redirects) joined by `&&`, `||`, `;`, newlines and `|`;
  - a bare `NAME=value` only as a top-level command of its own with no redirect: not in a loop, if,
    `{ }`, `( )`, case, `$(...)`, a pipeline of several commands or a background job;
  - compound commands only with no bare assignment inside and no redirect on them (`[[ ]]` is a
    simple command);
  - an assignment before a command (`IFS= read -r l`, `while IFS= read -r l`) lasts for that command
    only and is allowed, except before a POSIX special builtin, where POSIX mode keeps it;
  - `set` only with options that change no word, variable or assignment: the everyday `set -euo pipefail`
    header, made so round 1's `set -e` lines keep running. Round 2 listed `-x`, `-v` and xtrace here too;
    round 3 took `-x`/xtrace out of the steady set (PS4 runs code before every traced command), and the
    steady set is now `-e`, `-u`, `-o pipefail|errexit|nounset`.
  Anything else makes the line unsteady, and then every variable it sets is unknown, as before #634: a
  function (any form), trap (any, EXIT included, for now), alias, unalias, enable, hash, source, eval,
  coproc, other `set` options, `shopt`, `wait -p`, `exec` with a redirect or `{var}`, a lasting IFS
  (bare, or set by read, declare, export, for...), CDPATH named anywhere, or a command name bash works
  out when it runs. `$TMPDIR`, which the line doesn't set, needs less: nothing unseen may run before a
  later command (a trap other than EXIT, alias, eval, source...), and no lasting IFS where it is used
  unquoted. A `cd` to a relative reading is unknown wherever CDPATH may apply, named on the line or set
  in the environment the check runs in.
- **A positive grammar** (#648 review 3). Round 2's allowlist still let any simple command take any
  arguments and any word expansion, and the third security review found five more ways a line changes
  a variable unseen: a wrapper's options (`time -p`, `command -p`, `builtin --`) hiding the command;
  `${!n:=...}` indirection; PS4 run by `set -x`; arithmetic evaluating a variable's VALUE (`(( x ))`
  with x='f=10', `[[ x -eq 0 ]]`, `${e[x]}`, `${e:x}`); a `{var}>` redirect on any command;
  BASH_CMDS/BASH_ALIASES remapping a name. The principle that closes these as a class: **only the
  shell itself can change shell variables, the current folder, or what a command name runs; an
  external program can't.** So the steady line (still `steadyLine`, replacing the round-2 allowlist
  above) names what the shell does, and `BASH_COMMANDS` classifies every bash 5 builtin and reserved
  word once (guarded against `compgen -b`/`compgen -k`):
  - command names: a literal word that is a program (any name not in BASH_COMMANDS), or one of a small
    steady set with argument rules: `cd`, `echo`, `printf`, `true`, `false`, `:`, `pwd`, `exit`
    (nothing after it runs), `test`/`[` without `-v` (bash's test compares integers, it doesn't
    evaluate arithmetic: checked in bash 5.3 with a harmless value, as are printf, shift, exit and
    `read -t`; only `[[ ]]` evaluates), `[[ ]]` without `-eq`...`-ge` or `-v`, `set` with only `-e`, `-u`,
    `-o pipefail|errexit|nounset`, and the builtins that assign only the plain names they are given
    (read, export, declare, local, readonly, unset, getopts, `printf -v`): never a subscript, `-i`,
    `-n`, `-a`, or a name bash reads itself; the walk counts each such name, so it is never followed
    after. `-x`/xtrace left the list: PS4 runs code before every traced command. Every other builtin
    or keyword (`time`, `command`, `builtin`, `let`, `wait`, `mapfile`, a trap...) makes the line unsteady;
  - words: literal text, `$NAME`, `${NAME}`, special parameters (`$?`, `$1`), and `$(...)` whose line
    is itself steady and assigns nothing. Every expansion the parser meets is checked, heredoc bodies
    included (shell.ts now keeps each expansion's whole text). No `${...}` operator, `$((...))`,
    `$[...]`, subscript or `{name}` word;
  - a bare `NAME=word` as before (top level, no redirect, certain to have run), never to a name bash
    reads itself (its specials, PATH, HOME, IFS, PS1-4, ENV, POSIXLY_CORRECT...): PATH changes what a
    name runs, so a PATH assignment makes the line unsteady; an assignment before a command lasts for
    it only (not before a POSIX special builtin);
  - joiners as before, `!` allowed; compound commands (if, while, until, for with a plain loop name,
    case, `{ }`, `( )`) only with no bare assignment inside and no redirect on them, so every command
    inside is judged by the same grammar and none changes a variable; not `(( ))`, `select`, `time`.
  Deviation from the controller's brief, which listed `read`, `export` and compound commands as
  unsteady: main already followed a variable set to `$TMPDIR/...` or `$(mktemp -d)` on such lines
  (`export FOO=1; d=$(mktemp -d); printf x > "$d/a"`, `D=$TMPDIR/a; if [ -d src ]; then printf x >
  "$D/f"; fi`, `IFS= read -r l < a.ts; d=$(mktemp -d); ...`), so refusing them would refuse everyday
  lines main runs. Under the principle they are safe: a command inside a compound is held to the
  same grammar, and a builtin that assigns only literal plain names changes only names the walk
  counts. Following a variable assigned inside a loop is still #654.
  `$TMPDIR` keeps its lighter gate, also positive: every command on the line, inside loops and
  substitutions too, is one that can't assign TMPDIR, change what a name runs or run unseen code
  (BASH_COMMANDS `tmpdir`): programs, the steady set plus `set -x`/`-v`, builtins that assign only the
  plain names they are given (read, export, declare, local, unset, getopts, `printf -v`: never TMPDIR,
  PATH or a subscript; no `-i`, `-n`, `-a`), an EXIT trap, pushd/popd and harmless ones (wait without
  `-p`, kill, jobs); `time`, `command` and `builtin` are read through to the command after their
  options; `for` with a plain loop name; and no word that may assign TMPDIR (`${TMPDIR:=}`), read a
  name indirectly (`${!x}`), evaluate arithmetic on a name (`$((x))`, `(( x ))`, `${a[x]}`, `${x:n}`)
  or be a `{TMPDIR}` redirect. This shape keeps every everyday `$TMPDIR` line of the correctness
  harnesses running (loops, `IFS= read`, `export`, `time`, `set -euxo pipefail`), which a steady-only
  rule would refuse, while each security-review-3 line fails it.
  The walk (walk.ts) now reads past `time -p`/`time --` and `command`'s or `builtin`'s options, so it
  sees `time -p cd x` move the shell and `time -p trap ...` redefine later commands. What changes what a
  name runs where the walk can't follow is refused as unreadable (`Unsure` "remaps"): `hash -p`,
  `alias x=...`, `enable` with words, and BASH_CMDS, BASH_ALIASES or PS4 named anywhere on the line.
  CDPATH set in the environment the check runs in now applies to every relative cd, literal ones too.
  Found on the way: on a line that isn't steady, lineTargets still read a word holding a line-set
  variable as a path and then, since that variable isn't followed, dropped `$TMPDIR` too; it now
  relies only on what it follows (write-target.test.ts guards it).
  The one everyday line this refuses that round 2 followed is `set -euxo pipefail; d=$(mktemp -d);
  cd "$d"; printf x > a` (`set -x`); main refused it too. A line-set variable on a line with `wait`,
  `time` or `command` is no longer followed either. The refusal names the construct and advises the path written out or the line as
  a script. A refusal on a line with a trap and no variable says so: "Orchid can't place the files this
  line writes on a line with a trap (`trap`)".
- **One option reader, names after quote removal** (#648 review 4). Security review 4 found that the
  steady rules and `assignedVariables` each read a builtin's options from the word's text, and bash reads
  them otherwise: `printf "$(echo -v)" d x` assigns d (an option word bash works out when it runs);
  `export -p d=x` and `readonly -p d=x` still assign (only declare, typeset and local -p print, bash's
  setattr.def); `getopts -- b d` skips the `--` and assigns d. And PS4, BASH_CMDS, BASH_ALIASES and
  CDPATH were matched in the raw line, so `P"S4"`, `P\S4`, `BASH_"CMDS[cat]"` and `C"DPATH"` slipped by.
  - `builtinArgs` (walk.ts) is the one reader of an assigning builtin's leading options (declare,
    typeset, local, export, readonly, unset, read, printf, mapfile, getopts, each with bash 5.3's option
    letters); `assignedVariables` and `steadyLine` both ask it, so what is counted as assigned is what
    the grammar judges.
  - `namesText` (walk.ts) is a line after quote removal: line continuations dropped, `$'...'` decoded,
    quotes and backslashes removed. The walk refuses PS4, BASH_CMDS and BASH_ALIASES there ("remaps"),
    and CDPATH there makes relative cds unknown and the line unsteady. It only over-matches.
  - On a steady line an assigning builtin needs literal option words and literal plain names
    (steadyName: no special, SHELL_READS, BASH*, PS*), options from bash's own set minus those that
    change what is assigned (`-n`, `-i`, `-a`/`-A`, `-I`); a value may expand (`export FOO="$PWD"`).
    printf's first word must be literal (it may otherwise be `-v`); `printf -v NAME` and getopts count
    NAME through the shared reader.
  - `$TMPDIR` under `set -x`: the gate stays open only where PS4 can't be assigned on the line. PS4
    named anywhere after quote removal stops the walk; every assigning builtin's names are read
    literally; and a printf whose first word expands shuts the gate when the line traces.
  Departure from the controller's round-4 decision as written, by the owner's decision: the decision
  allowed an assigning builtin on a steady line only with every word literal and options from a short
  list (read: -r; the others none; no `--`), and made `printf -v` and getopts unsteady. Checked against
  main (e93637ed), that refuses lines main runs: main follows a `$(mktemp -d)` or `$TMPDIR/...`
  variable for the "holds no work" check on any line, so `export FOO="$PWD"; d=$(mktemp -d); printf x >
  "$d/a"`, `read -p x a; d=$(mktemp -d); ...`, `declare -r X=1; ...`, `local -r x=1; ...`, `unset -v
  FOO; ...` and `printf -v x %s 1; d=$(mktemp -d); ...` ran there and would be refused. Literal option
  words and names close every hole of the review just as well, since bash assigns only the names it
  reads, after quote removal.
  Two lines main runs are refused, each for a reason:
  - `d=$(mktemp -d); printf "$fmt" a > "$d/x"`: a printf whose first word expands may be `-vd` (or
    `-v` before d), the shape of review 4's first hole; main has that hole in sandboxed mode. Writing
    the format literally (`printf '%s' "$fmt"`) runs.
  - `declare -i n=1; echo x > "$TMPDIR/x"` (from round 3): every later assignment to an `-i` name is
    evaluated as arithmetic, which may assign TMPDIR from a value the line reads (`read n`).
  Also from correctness review 4: a variable holding a value the reader doesn't follow (`v=$(node -v)`)
  no longer costs the line its `$TMPDIR`; `time` and `command -v` are read through to the command they
  run; a glob in `test`/`[` counts only where it may become `-v` or `-R`; a PATH prefix on one command
  no longer makes `$TMPDIR` unknown (a bare or exported PATH still does, and a `$(mktemp)` folder after
  it); a redirect on a `{ }`, loop, if or case matters only where its body has a `cd` (a `( )` body runs
  in a child shell); the `set -x` refusal names `set -x`. The sandboxed line's check now reads a program's
  word through the variables the line makes known (`knownWord`), so `f=ROOT/a.ts; sed -i s/a/b/ "$f"` gets
  the answer of `sed -i s/a/b/ ROOT/a.ts`.
- **An empty unquoted word** (#648 review 2): a mktemp folder that may be empty, used as a whole
  unquoted word outside a cd (`cp x.py a.ts $d`), drops out and shifts the words after it, so it is
  never followed there (unless surely filled, `d=$(mktemp -d) && ...`). Quoted, `"$d"` stays a word.
- **Honest refusals** (#648 review 2): where a refusal's real cause is a construct Orchid doesn't
  follow, it names it (`notFollowed`): "Orchid doesn't follow `$f`: a loop (`for`) sets it", or "on a
  line with a trap", and advises what passes there: the path written out, or the line run as a
  script in the temp folder (`ADVICE.script`). It never repeats advice the line already follows. A
  hard link that only an expanded word may ask for (`cp a.ts "$d/"`, `$d/` may become -l) names that
  word and advises `--`, instead of "Copy its content instead".
- The hook's destructive check (handlers.ts), which can't tell whether an OS sandbox runs, judges an
  empty reading outside the worktree; only a sandboxed worker's check leaves it to the sandbox.
- It follows `$TMPDIR` and a variable the line sets exactly once, by a bare `NAME=value` certain to
  have run before the word, to `$TMPDIR/...`, `$(mktemp)`/`$(mktemp -d)`, or a plain literal path. A
  literal path is judged as if written out, so protected paths and writes outside the worktree stay
  refused. Any other variable (set later, twice, by `read`, `+=`, a loop, holding `$HOME`, a bash
  special such as `_`, `PWD` or `RANDOM`, or on a line that sets IFS) stays unknown and the checks
  fail closed, as before. A `..` after a variable is not followed.
- **Certain to have run** (#648 review) is the cd rule (walk.ts PlaceRule), one rule for both: an
  assignment on some paths only (after `||`, `!`, in an if, while or until condition or body, in a
  loop) may not have run; after `;` or a newline only what the `&&` chain's first pipeline assigned
  surely ran, so `false && D=x; ... $D` is unknown, while `false && D=x && ... $D` is known. An
  assignment, unlike a cd, always takes effect where it runs, so the chain's first pipeline counts.
- **Every reading** (#648 review): a word has one reading per value it may have, and every check
  judges all of them. A value from a command substitution may be empty: `D=$(mktemp -d)` where mktemp
  fails, so `$D/x` also reads as `/x`. Only `&&` after the assignment rules that out
  (`d=$(mktemp -d) && ...`: a bare assignment's status is its substitution's). "Fresh" means nothing
  was there before, for the set reading only; it never skips a check. The empty reading is judged
  where it lands: inside the worktree or on a protected path as any write is; outside the worktree,
  where the OS sandbox stops it, the sandboxed line's own check and the destructive check leave it to
  the sandbox (so the advised `d=$(mktemp -d); cp a "$d/x"` still runs). A cd to such a word may
  land in the fresh folder, stay put (`cd ""`) or, unquoted, go home; a write after it is judged
  from each.
- **Links on the line** (#648 review): a link, copy or move on the line no longer makes `$TMPDIR`
  unknown for the whole line. Only a path at or under a name such a command may put a link at, in
  or above the temp folder, is unknown for every other command of the line; a copy or move puts a
  link under its target only where its source holds one, and at it only where the source is a link,
  missing or unplaceable. Without the worker's folder (the hook), any link still makes `$TMPDIR`
  unknown, as before.
- A dynamic sed script whose only expansion is `$TMPDIR` is read with the worker's folder put in, so it
  no longer counts as a command that may make links.
- Where a `cd` that may have failed leaves the shell in one of a few known folders (a `&&` chain broken
  by `;` or a newline), a write is judged from each of them. This does not assume `cd "$TMPDIR"` works:
  the start folder is one of them. The list is carried across later breaks and extended by later
  cds (relative ones from each folder), up to 8 folders.
- Restoring a backup over a tracked file (`cp "$TMPDIR/p.py" src/x.py`) runs when the file holds no
  uncommitted work. Over uncommitted work it asks the owner (recommending Allow), the ordinary rule for
  losing work, rather than refusing.
- The write places a refusal may advise are a table (`ADVICE`) the refusal texts are built from. The
  restricted-mode refusal no longer advises `"$TMPDIR/<name>"`, which restricted mode refuses.

## Guards

- #648 review 4: refusal-advice.test.ts "one option reader and names after quote removal" puts every
  security-review-4 line (printf's option word, `export -p`/`readonly -p`, `getopts --`, PS4, BASH_CMDS,
  BASH_ALIASES and CDPATH spelled with quotes, backslashes, `$'...'` or a line continuation) beside its
  legitimate counterpart through the unsandboxed hook, the sandboxed supervisor and restricted mode, and
  checks that the correctness-review-4 lines run; write-target.test.ts checks that `assignedVariables`
  and the reader agree on what each builtin assigns, and what `namesText` and the walk make of each
  spelling. The advice property test judges each distinct line once and states its time budget.

- #648 review 3: every security-review-3 line (the five classes and the pre-existing ones) is a
  must-refuse line beside its legitimate counterpart (refusal-advice.test.ts, "only the shell changes its
  variables..."), through the hook (sandboxed where the line names the protected path, and unsandboxed),
  the sandboxed supervisor and restricted mode, checked by feeding the text to the checkers, never
  running it; "a refusal never rejects its own advice" has seeds for a wrapper's options, indirection,
  arithmetic, a `{name}` redirect and `set -x`; write-target.test.ts checks the grammar table, the
  `$TMPDIR` gate both ways, and that BASH_COMMANDS classifies exactly bash 5's builtins and reserved
  words, with the steady set the grammar names.

- #648 review 2: every security repro of both reviews is a must-refuse line beside its legitimate
  counterpart (refusal-advice.test.ts), through the hook (sandboxed and not), the sandboxed supervisor
  and restricted mode; the steady-line table and "only lineTargets asks steadyLine"
  (write-target.test.ts); "a refusal never rejects its own advice" with seeds for an IFS prefix, a
  bare IFS, DEBUG and EXIT traps, a function, a group with a redirect, a loop, `||` and if
  assignments and CDPATH, plus a check that no refused line already follows the advice it is given;
  the advice texts outside ADVICE are listed there, each with its reason.

- `test/authority/refusal-advice.test.ts`: the run-2 lines and each #634 case beside the same shape
  that must still be refused; "a refusal never rejects its own advice", a generated table over
  refused lines, writers (redirect, heredoc, cp, cp -r, cp -a, mv, tee, ln, mixed quotes) and names,
  in sandboxed and restricted mode, with and without an unrelated `mv` on the line, plus combined
  forms (`d=$(mktemp -d) && cd "$d" && ...`, cd chains across several breaks). ln's and tee's own
  refusals name no write place and are listed there as out of scope; the security repros of the
  #648 review each sit beside their legitimate counterpart; and "every checker judges a write target
  through writeTarget" checks that `f=X; <write> "$f"` gets the same answer as `<write> X` from the
  hook and the supervisor, for redirect, cp, mv, tee, rm and sed -i.
- `test/shell/write-target.test.ts`: what the reader follows and leaves unknown, and source guards that
  no other module reads a `$NAME/...` word, `$TMPDIR` or a mktemp folder, and that every module judging
  a write redirect calls `writeTarget`.
