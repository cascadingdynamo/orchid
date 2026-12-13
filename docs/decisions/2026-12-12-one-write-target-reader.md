---
description: Every check reads a write's target through one reader that follows variables the line sets once, on a steady line only (an allowlist), and judges a write after a cd that may have failed from every folder it may land in; a refusal never rejects its own advice (#634).
topic: refusal write target redirect cp mv variable TMPDIR mktemp literal path cd may fail advice resolver steady line allowlist trap function IFS CDPATH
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
  - `set` only with options that change no word, variable or assignment (`-e`, `-u`, `-x`, `-v`,
    `-o pipefail|errexit|nounset|xtrace|verbose`): the everyday `set -euo pipefail` header. This is the
    one widening of the review's starting list, made so round 1's `set -e` lines keep running.
  Anything else makes the line unsteady, and then every variable it sets is unknown, as before #634: a
  function (any form), trap (any, EXIT included, for now), alias, unalias, enable, hash, source, eval,
  coproc, other `set` options, `shopt`, `wait -p`, `exec` with a redirect or `{var}`, a lasting IFS
  (bare, or set by read, declare, export, for...), CDPATH named anywhere, or a command name bash works
  out when it runs. `$TMPDIR`, which the line doesn't set, needs less: nothing unseen may run before a
  later command (a trap other than EXIT, alias, eval, source...), and no lasting IFS where it is used
  unquoted. A `cd` to a relative reading is unknown wherever CDPATH may apply, named on the line or set
  in the environment the check runs in.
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
