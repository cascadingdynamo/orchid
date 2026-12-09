---
description: The programs a configured list may run over whole folders (tar, zip, tree, cp, rsync) refuse irregular or platform-dependent option forms wholesale instead of modelling them; `tar` is read as GNU tar and bsdtar both, and every program that may stop reading options at the first operand is read both ways; no option that starts another program through a shell is allowed; the folder after a cd is known only when every path ran the same cds; a check on a word's text asks what bash may expand it to, a glob may stand only where a file name does; the hook and the permission callback judge writes and unreadable lines with the same functions, a write into a folder is judged as the file that lands there, and one table (src/authority/writes.ts) says which words each program writes for both checkers; a judgment reads the disk only where no other command on the same line may change it first, and a path through /proc/<pid>/cwd and its kin or /dev/fd is refused outright, never judged by name (#226 rounds 9 to 19); every question about what the line does to a path is asked on each route the OS may take to it, through one entry point (DiskView.at).
topic: protected paths credentials tar bsdtar zip tree rsync cp cd CDPATH POSIXLY_CORRECT option allowlist option position glob expansion mayStartWith mayExpand sed jq writers owner question
status: active
areas: src/shell, src/supervisor, src/authority
---
# 2026-12-08: Configured readers refuse irregular forms

Round 8 of the #226 review read each configured program's options by an allowlist. Round 9 found
the same class of hole each time: a grammar Orchid modelled almost exactly, and the gap between
"almost" and the real program let a credential through. tree reads a valued letter's value from
the next word and goes on reading the bundle (`tree -Il x in` is `-I x -l`, which follows links);
`zip -T` runs `unzip` through the shell with the archive's name in it; `tar` is bsdtar on macOS
and Windows, where `-L` follows links, `-W` names any long option and an archive may be an mtree
spec whose entries name files to read; and `cd nonexist; cat ../../.netrc` reads from where the
shell started, since a failed `cd` moves nothing.

Round 10 found the same class again, one level up: where an option may stand. bsdtar stops
reading options at the first operand, so `bsdtar -cf o.tar src -X @a.md` reads `@a.md` as an
archive (an mtree spec naming `~/.netrc` copies it in); Apple's `cp -r` is `-RL`; and a `cd` that
`||` may skip (`true || cd src && cat ../../.netrc`) left Orchid reading from src. This decision is
class 1 of #317: the parser is a first filter that may only over-refuse.

Round 11 found it one level further down: the word itself. The `@` check read the word as written,
so `*`, `?spec`, `[@]spec` and `{@spec,a.md}`, which bash expands to `@spec`, passed, and real
bsdtar 3.8.8 copied ~/.netrc into the archive from the mtree spec `@spec` named.

## The rule

Where a program's grammar is irregular or differs by platform, Orchid refuses the risky forms
wholesale. A refused unusual form costs the agent a retry; a let-through one may cost a
credential. The design rule of #226 stands: a conservative over-approximation, never narrower
than bash, and never throwing.

- tree: a short bundle with letters after a valued letter is refused, except `-L<digits>`. Each
  letter in it still counts as maybe given, so a link-follow among them is seen.
- `tar` is read by GNU tar's table and bsdtar's (src/shell/options.ts `TAR_READINGS`). An option
  is allowed only when both readings allow it; a link-follow or a list of names counts when either
  reading finds it. `gtar` is read as GNU tar and `bsdtar` as bsdtar. busybox tar (Alpine and
  other small images, where `tar` is busybox's) is not modelled on its own: the `busybox` command
  is refused, and a `tar` that is busybox's is read by the same two tables; it takes a subset of
  GNU tar's letters with the same meanings, which those tables already judge. Orchid has not run
  busybox tar to check this.
- Option position (round 10): bsdtar stops reading options at the first operand (checked with
  bsdtar 3.8.8: `bsdtar -cf o.tar src -v` archives a file named `-v`). GNU cp and rsync (popt) stop
  there too under POSIXLY_CORRECT (checked: GNU cp 9 and rsync 3.4.4 read `-v` after the operands
  as a file), and BSD cp and macOS's openrsync always do. GNU tar (even under POSIXLY_CORRECT),
  Info-ZIP zip and tree read an option wherever it stands (checked). So each table says whether
  its program may stop (`positions`), and one that may is read both ways: on, and stopping at the
  first operand with every later word an operand. bsdtar is read both ways too, though it always
  stops, so no refusal the permuting reading makes is lost.
- Any word that starts with `@` in a tar or bsdtar command is refused, wherever it stands: bsdtar
  reads it as an archive wherever it reads names, and where that is depends on the grammar. It is
  also judged as the path after the `@`, so a refusal names a credential when it is one.
- Extracting, listing, appending to or updating an archive (an x, t, r or u mode) with `tar` or
  `bsdtar` asks the owner (the owner's decision, round 10), with the plain reason "tar may read a
  list of names from the archive": an archive bsdtar reads may be an mtree spec. The ask is the new
  approval kind `unseen`, in every mode. `gtar -xzf a.tgz` runs without asking. Orchid could not
  show cleanly which binary `tar` is: the agent's PATH, the platform and the distribution decide
  it, and asking the binary (`tar --version`) from a permission check would run a program the
  agent may have placed.
- tar's first word without a dash is an old-style bundle; one that is not letters only
  (`tar czfh:o.tgz`) is not placed, so it is refused.
- cp (round 10): Apple's and FreeBSD's cp read `-r` as `-RL`, which follows every link; `-R`, `-a`
  (`-RpP` there, `-dR --preserve=all` in GNU) and `-RP` copy a link as a link in both, and `-H`
  follows only the links named, which are judged where they lead. So `-r` counts as following links
  in every reading, and the refusal says to use `cp -R` (or `-a`). This was read from FreeBSD's
  cp source and Apple's man page; Orchid's tests run only GNU cp, so they check `-R` against it.
- An option that makes the program start another program whose name or command line comes from
  its arguments, a file, an environment variable or a shell is never allowed. The allowlists were
  audited against it: zip `-T`/`--test` left the list (`-TT`/`--unzip-command` was already out);
  GNU tar `-f host:file` (rsh) and rsync `host:path`, `host::module` and `rsync://` (ssh or a
  socket) are refused; tar `-I`, `--use-compress-program`, `--to-command`, `--checkpoint-action`,
  `--info-script`, `--rsh-command`, `--rmt-command` and rsync `-e`, `--rsync-path` were already
  out. The one kept exception is the fixed compressor tar starts for the compression options on the
  allowlists: GNU tar `-z`, `-j`, `-J`, `-Z`, `-a` (by the archive's suffix), `--gzip`, `--bzip2`,
  `--xz`, `--lzip`, `--lzma`, `--lzop`, `--zstd`, `--compress`; bsdtar the same and `-y`, `--lz4`
  (libarchive starts the external program where it was built without the library). Its name and
  arguments are tar's own, and `tar czf` is tar's common use. The program is found on the agent's
  PATH, and that PATH is not wholly Orchid's: Orchid starts sessions with one that has no relative
  or empty entries, and a command that changes PATH is refused, but Claude Code runs every command
  in a snapshot of the owner's shell, which re-exports the PATH their startup files build. If those
  add `.` or `./node_modules/.bin`, a file an agent wrote can run as the compressor. `orchid
  doctor` warns about relative entries in the newest snapshot (Agents' PATH); the OS sandbox is
  what bounds such a program.
- rsync (popt) drops a `=` after a short option (`-f=merge x`); its values are judged both with
  and without it.

## Words bash expands (round 11)

Every check on a command word's text for a security decision asks what bash may make of the word,
through one helper: `mayStartWith(source, prefix)` in src/shell/glob.ts, on the word's glob source
(its quoted characters marked). It says yes whenever any expansion could start with the prefix: a
glob (`*`, `?`, a `[` with a `]` after it), a brace alternative, a parameter or command substitution,
`$'...'` or a backtick before the prefix is matched. A leading `~` is a home folder, which is
absolute, so it never starts with `-` or `@`. A guard test (test/shell/word-text-guard.test.ts) fails
when a prefix test in src/shell or src/supervisor does not use the helper and is not listed with its
reason.

- tar and bsdtar: a word that may expand to `@...` is refused, with the advice to write `./*` instead
  of `*`. `./*` and `dir/*` stay allowed. In zip the same word is refused (zip reads `@file` in a
  -i/-x list as a file of patterns).
- A word that may expand to an option (`*` with a file named `-L` or `--files0-from=x` there, `-*`,
  `{-h,a}`) is refused for every program whose options Orchid reads: the option tables, git, and the
  read-only programs with an option that matters (grep, rg, find, ls, du, wc, sort, sed, jq ...),
  with the same `./` advice. cat, head, tail, cut and the others whose every option was judged
  harmless keep `cat *.md`. A value bash may split into more words (`tar -cf * src`) counts too; an
  expansion after an option's name (`--exclude=*.o`, `-f*`) changes only its value; after `--` such
  names are files. The option reader marks such a word (`ReadOption.expands`) as maybe any option, so
  `make *` moves to an unknown folder.
- A wrapper (env, xargs, timeout ...) or shell whose words bash may rewrite is unknown to the walk,
  and so is a command word bash may rewrite (`c?` with a file named cd there may be cd). Restricted
  mode asks for a git read with such a word, and refuses a writer (cp, mv ...) with a word that may
  become an option. `export *` and `unset $V` count as setting any variable (`ANY_VARIABLE`).
- cp's destination is written, not read: a link-follow refusal names the source, and cp and rsync,
  which read only their operands, are not judged as reading the folder they run in.

## Where a command runs after a cd

The rule, written once (src/shell/walk.ts `PlaceRule`, used by every walk and by judgeBash's
redirect targets): the folder is known only when every path to a command ran the same cds.

- A `cd` that fails leaves the shell where it was, and only the commands joined to it by `&&` are
  skipped. So after a `;`, `||`, `&` or newline that follows a chain that moved, the folder is
  unknown and every relative word after it is refused; `cd x && cmd` keeps x.
- A pipeline that moves the folder but runs only on some paths makes it unknown (round 10): one
  after `||` (`true || cd src && cat x` skips the cd when `true` succeeds), one negated by `!`, one
  led by `if`, `elif`, `then`, `else`, `while`, `until`, `do` or `time`, and anything in a loop
  (`while`, `until`, `for`, `select`), which may run it again from where the last run left it.
  `a && cd x && cmd` and `(a || b) && cd x && cmd` keep x: every path to cmd ran the cd.
- `eval` and `source` run commands in this shell that Orchid walks in a copy: after one, the
  folder is unknown. So is it after a function definition, `trap`, `alias` or `enable` (round 11):
  each changes what a later command does, which may be a cd Orchid does not see.
- `cd`'s options are read up to `--`; no operand, or only `--`, is HOME; an option bash's cd does
  not take, or two operands, is unknown.

CDPATH sends a bare relative name (`cd src`, not `./src`, `../src` or `/x`) to any folder it lists.
Orchid starts every session with CDPATH removed, restricted ones too, and Claude Code's shell
snapshot does not export it (round 10: checked in Claude Code 2.x's bundled code, which lists
CDPATH among the variables it drops, and in this machine's snapshots, none of which names it). So a
bare name is the folder here in every mode; round 9 read it as unknown in restricted mode, which
refused `cd src && npm test` there for no reason. A command that names CDPATH is still read as
maybe setting it. A guard test (test/supervisor/session-env-cdpath.test.ts) reads every place in
src that starts a session, and every environment that marks one supervised, and fails unless each
removes CDPATH: #234's shared `sessionEnv` for per-worker sessions must remove it too.

POSIXLY_CORRECT (round 11) makes GNU programs stop reading options at the first operand, so `grep
foo a.md -e ~/.netrc` would read ~/.netrc as a file where the read-only checks read a pattern. Every
session removes it as it removes CDPATH, and the same guard test checks both.

`orchid doctor` also warns when the shell snapshot makes `cd`, `pushd` or `popd` a function (zoxide's
`--cmd cd`, rvm): the walk follows bash's own cd. It reads the newest snapshot that is a regular file
under 4 MiB (opened without waiting, so a FIFO never hangs it), `export`, `declare -x` and plain
`PATH=` with their quoting (`$'...'` too), and counts `~` and `~/x` as absolute.

## Wording

A refusal for a folder a program follows the links in, or a list of names Orchid cannot see, says
it "may reach anything, including the owner's credentials", never that a credential was found.

The owner's question for tar reading an archive (round 11) is plain. Round 12 gives each mode its
own risk, checked with bsdtar 3.8.8 and an mtree spec naming a file outside the folder: unpacking
"may copy files from anywhere on this computer, such as your SSH keys, into <the folder it runs in>,
where the agent can read them" (bsdtar copied the file); listing "prints the names of the files in an
archive Orchid can't look inside" (bsdtar printed only the name written in the spec, size 0);
appending or updating "adds the files it names to an archive Orchid can't look inside" (bsdtar -r and
-u refused the spec: they read the archive only as tar). Listing and appending are still asked (the
owner's decision, round 10), with Allow recommended. Unpacking keeps "Orchid can't see what the
archive contains. Allow it only if you know where the archive came from." Every kind of question begins "<who> asks to run a command that
<risk>.", so each `risk` is a verb phrase about the command; test/authority/approval-text.test.ts
renders each kind's question and checks it reads as sentences without words such as mtree or operand.

A refusal for a relative word read from a folder Orchid cannot follow names the command, not the
word, which may be no path at all (round 10: `cd src; git status` was refused as naming
`status`). It says Orchid cannot tell which folder the command runs in, and suggests joining the cd
with `&&`. A guard test checks the refusal texts of the everyday cd forms.

## Where a glob may stand (round 12)

Round 12 found the same class in the read-only programs and the writers: a check read a word's text
where bash may put other words. In a folder holding files `1` and `1eid`, `sed -l 1* p ./a.md` is
`sed -l 1 1eid p ./a.md`, whose script `1eid` runs `id`; `jq -n i*`, with a file named as a jq
program that imports ~/.docker/config.json, prints it; `jq -c ./*` with a file named `"x" , env`
prints the environment; `jq --arg a i* -n 1` moves which word is the program. On the write side,
`cp a.ts R*`, `sed -i s/r/X/ R*` and `rm R*` passed the protected-path check, which read `R*` as a
name, while `cp a.ts ROADMAP.md` was refused.

- Every read-only check gets each word's glob source (`OptionWord`). One reading of option positions,
  `expandingOptionWord` in src/supervisor/readonly.ts, refuses a word bash may rewrite where the
  program reads an option or an option's value (attached, or the next word), and each check refuses
  one where it reads its script, program or pattern (sed, jq, grep, rg) or find's expression. A glob
  may stand only as a trailing file operand: `jq . ./*.json` and `sed -n 1p ./*.md` pass. Two
  exceptions keep everyday forms: a leading `~` in a value is one folder (`--rawfile k ~/x`, judged as
  a path), and a `--name=<glob>` whose value may be any text without changing what is read
  (`grep --include=*.ts`, `rg --glob=*.ts`) stays, since every word bash makes of it is that option
  again (a `$` or backtick, which may split it, does not). uniq refuses any operand bash may rewrite:
  two names make it write the second. A grep or rg pattern bash may rewrite is judged as a path too.
- Content checks (`JQ_REACHES`, `sedOnlyPrints`) run only on words those checks found as written.
- Writes: `writtenProblem` in src/authority/bash.ts is the one check of a written word, for the
  WRITERS table, redirects (`> R*` writes the one name its glob matches) and the rest. A word bash
  may rewrite is judged as every protected path it may be: braces expanded, each component that may
  expand read as each name a protected path is made of whose pattern it matches, without looking on
  disk (the folder may change between the check and the run), `.` and `..` when it may start with a
  dot. A `$`, a backtick or a folder Orchid can't place is refused. So `R*` and `ROADMAP.m?` are
  refused as ROADMAP.md is, and `rm ./*.ts` and `rm src/*.ts` still pass. env, the variable builtins
  and the writers refuse a word bash may turn into one of their options first (`optionMayHide`), and
  the destructive check asks about a deleter with one (`find . ?delete`).
- The guard test (test/shell/word-text-guard.test.ts) reads src/authority too, and catches checks
  that are no prefix test: a comparison with an option name (`=== "-L"`, `.includes("-n")`), a list
  of words searched (`args.includes(`), and a regex run on a word. Each such line uses the helpers or
  says why its words are as written. test/authority/glob-positions.test.ts hands every valued option
  of every read-only program with a check a glob, and a glob where each reads a script, and expects a
  refusal.
- The refusals say to write `./*`, not `*`, and to put file names after `--`; the orchestrator's
  prompt says so too, and to tell workers.

Kept: a word that may start with `@` is refused anywhere in a zip command, not only in an -i or -x
list. Where such a list ends depends on later words, which a glob may change, so telling list members
apart is not cheap.

The owner's questions name the actual thing (round 12, the owner's copy tone): the folder in the
unpacking risk, the option Orchid has not checked ("Orchid can't tell what `tar -I` reads or runs."),
and what a program restricted mode asks about does ("`cp` copies files and folders, ..."), not the
risk again. test/authority/approval-text.test.ts refuses "this option", "the folder" without a path,
"cannot", and a reason that repeats most of the risk's words.

`orchid doctor` (round 12) also warns when the snapshot makes cd an alias (`alias cd=z`, `alias --
cd=z`), reads `$PATH` in a PATH assignment as the value before it, and reads PATH set beside other
variables on one export line. `~+` and `~-` are refused as the folder the shell is in or was in
before, which Orchid doesn't follow, not as an unknown home folder.

Round 13 (#317 class 5, one rule in several places): the PreToolUse hook (shellAuthorityProblem)
and the permission callback (judgeBash) disagreed, and the hook is the only Orchid check when a
settings rule allows a command before canUseTool runs. The callback refused a line it could not
read (`echo x > @(R)OADMAP.md`, `f(){ ...; }; f`) and a write after `cd .c*`; the hook let both
through. Now the hook refuses an unreadable line with the callback's own sentence (unreadableLine),
and writtenProblem, which both use, refuses a plain word written from a folder Orchid can't place,
as it already did for a glob. Extglobs (`@( !( +( *( ?(`) count as globs everywhere. A guard test
(test/authority/hook-callback-agree.test.ts) runs every reviewer probe through both, for each role
and mode.

A copy, move or link into a folder writes the file that lands there: cp, mv, ln, install and rsync
are read by the shared option reader (src/shell/options.ts, with tables for mv, ln and install), and
each source is judged as `<target>/<its name>` (`cp settings.json .claude` is .claude/settings.json).
The target is judged too, since it may be a file; `-T` says it is. A glob source lands as that glob,
so `cp ./R* docs/` is refused. A folder's contents copied into another (`cp -r src/. dst`, `rsync -a
src/ dst/`) are judged by the protected places that folder holds, not by each name, since the names
are the source's contents, which may change before the copy runs: refused into the checkout, allowed
into an ordinary folder. dd's operands are text to dd, so one bash may rewrite (`o{f,f}=x`) is
refused whole. sed is read as GNU sed and BSD sed (whose -i takes the next word); the files its
script writes with w, W and s///w are judged, and a script Orchid can't read (-f, a glob, an unusual
delimiter) that holds w, W or e is refused, unless it only prints or --sandbox is given. The glob
names a written word is judged against come from paths.ts (PROTECTED_NAMES), the settings pattern
from the settings rule itself (`settings*.json`), so `.claude/settings-*` is refused.

## One table of writes, and the disk rule (round 14)

Round 14 found the class of round 13 again (#317 class 5): readonly.ts knew of writes the hook did
not (sort -o, uniq's second operand, find -fprint, tree -o), and the archivers' outputs were judged
by neither as protected writes (`tar -cf ROADMAP.md src`, `zip ROADMAP.md a.ts`). Now one table,
WRITERS in src/authority/writes.ts, says which words of a command each program writes and how each
lands: cp, mv, ln, install, rsync, dd, sed, tee, truncate, shred, rm, perl -i, ed, ex, sort (-o and
-T), uniq, find (-fprint, -fprint0, -fls, -fprintf, and -exec, -execdir, -ok and -okdir, whose
command is judged by the same table; a shell or a write to {} is refused), tree -o, tar and bsdtar
(-f in c, r, u and A modes, and -g), zip (the archive, `.zip` added when the name has none, and -O),
xxd and patch (a patch that names its own files, -p with no file, is refused; --dry-run writes
nothing). touch is listed with no writes: an empty file where a protected one is missing harms
nothing, and an existing one keeps its contents. The hook judges each write (writtenProblem), and
readOnlyProblem refuses any write the table names, so the two cannot drift apart again. The guard
test now fails wherever the callback refuses a probe outright and the hook allows it, whatever the
callback's reason; the probes exempt from it are marked with why (a credential read, a shell form
the allowlist refuses, a policy such as rsync to another host).

rsync -R (--relative, and --files-from, which implies it) lands each source's path after its last
`/./`, or its whole relative path, under the target, as cp --parents does: `rsync --relative
src/./.claude/settings.json .` writes .claude/settings.json. -R is relative, not recursive. rsync's
long options are read as getopt_long reads them (`--rel` is --relative): rsync's own popt refuses an
abbreviation, but openrsync on macOS takes one, and reading the wider grammar costs nothing.

The disk rule. Round 13 judged every copy as if its target might be a folder, so `cp ROADMAP.md
ROADMAP.md.bak` was refused as a write of ROADMAP.md.bak/ROADMAP.md. Now a target that is no folder
now (links followed) is judged by its own name only, and one that is a folder by `<target>/<name>`
for each source, a glob source by the names it matches now. `cp ROADMAP.md docs/roadmap-old.md`, `cp
orchid.config.json orchid.config.json.bak` and `cp -R src/* dist/` run again, and copying a
protected file out to a new name is no protected write. A target that doesn't exist yet, or a word
bash makes, is still judged both ways. The disk is read only where nothing else on the line may
change it first: round 15's same-line rule, below, which replaced round 14's claim that this was
the race every path check has.

A glob is judged by the names bash may make of it. bash matches a leading dot only with dotglob,
which the owner's shell settings may turn on (Claude Code replays them), so a dot name is still a
candidate, but named last and said so: "may be src/.git/config once bash expands it with dotglob
on", not "may be .git" for `docs/*`. ROADMAP.md and orchid.config.json are protected by name only
inside the checkout or a place; `/tmp/x/ROADMAP.md` is no protected write.

Not modelled, and why: programs that run code (awk -i inplace, perl -e, python, node) write what
their code says, which no table reads; the OS sandbox bounds them. Extracting archives (tar -x,
unzip) asks the owner. split and csplit write names they make from a prefix and a number, which
no protected name is. git format-patch -o, git worktree add and mkdir -p make folders or git's
files, judged by the git rules, not this table.

## The same-line rule, and per-process links (round 15)

Round 14's disk rule read the disk when the line was checked, and so did glob expansion and real().
But a line runs its commands in turn, and an earlier one can make the file, folder or link the
check read as absent: `cp a.md src/settings.json && cp src/* .claude` wrote .claude/settings.json,
since `src/*` matched no settings file when the check looked; `ln -s .claude y && cp settings.json
y`, `ln -s ROADMAP.md y && dd if=a.md of=y` and `ln -s .git y && cp a.md y/config` wrote through a
link that wasn't there yet. Joined by `;`, `||`, `&&`, a newline or `|`, every time. That is not
the race every path check has (something else changing the disk between check and run); the line
itself does it, and the check can see it coming.

The rule (#317 class 1): a judgment may read the disk only where no other command of the same line
may change what it reads. One reading of the line, src/authority/line-disk.ts, collects what each
command may do to the disk: the names it may write, by the one table of writes plus mkdir and touch
and a redirect's target, and which of those may be links (ln, mv, rsync, cp copying links). A
command whose names Orchid can't tell may change anything: cd, every program the table doesn't
read (npm, git, a script), a shell running a file, tar and patch. Each command is then judged
against what the OTHER commands may do, before or after it, since a pipeline's parts and a loop's
body run in any order:

- a glob source in a folder another command may write is judged by its pattern, not by what it
  matches now (`cp src/* .claude` is refused as `.claude/*` may be .claude/settings.json), and the
  refusal says so, with the fix: run the copy on a line of its own;
- a target another command may write, make or remove is judged both as its name and as
  `<target>/<name>`;
- a path another command may change is judged as written too, not only where its links lead now:
  links are no proof of safety (`rm .claude && mkdir .claude && cp settings.json .claude/`, with
  .claude a link to a safe folder before);
- a write at or under a name another command may make a link (`ln -s .claude y && cp settings.json
  y`) is refused outright: no check can follow a link that isn't there yet. So is a read the
  credential check judges (`ln -s ~ y && cat y/.netrc`).

Both checkers use the one reading: the hook for every write it judges, and the permission callback
for its redirects and its credential reads. Lines whose other commands touch nothing a judgment
read keep their disk answer: `mkdir -p out && cp src/* out/` and `echo hi > out/log && cp src/*
docs/` run as before. A program that runs code (npm, node, python) may make a link anywhere, but it
can as well write the protected file itself; the OS sandbox bounds those, as before. A command
whose own effect changes its next run in a loop is not modelled.

/proc/self/cwd, /proc/thread-self/cwd, /proc/<pid>/cwd, root, exe, fd/<n> and map_files, and /dev/fd
lead where the process reading them is. Followed by the check, `/proc/self/cwd/ROADMAP.md` was the
checker's own folder, outside both trees, so `cp a.md /proc/self/cwd/ROADMAP.md` and `cd src && cp
a.md /proc/self/cwd/../ROADMAP.md` were allowed. Round 15 made real() never follow one, and judged
every tail of what follows the link by its name, as if it were in the checkout. That modelling was
wrong, and round 16 replaced it (below). The standard streams (/dev/stdout and its kin) stay writable.

The guard test now holds each C mark to its reason: a probe marked C is exempt only where the
callback refuses it for that kind of reason (a credential read, a shell form, a policy), so a mark
can't hide a protected write the hook misses.

## The irregular-path class, and what is refused instead of modelled (round 16)

Rounds 14, 15 and 16 each opened a new hole while closing the last, because each modelled an odd
path form more precisely: round 14 read the disk, round 15 found that another command on the line
changes it and that /proc/self/cwd leads where the checker is, and judged the text after the link by
name; round 16 wrote .claude/settings.json through `cp evil /proc/self/cwd/lc/settings.json` (lc a
link to .claude) and `cd .claude && cp ../evil /proc/self/cwd/settings.json`, since a name judged
"as if in the checkout" follows no link in it and ignores the command's folder. The owner's reading
(#339): three rounds of that is the signal the approach is wrong for the class. This section applies
this ADR's own rule to it.

**The class.** A path whose meaning a check can't read from its text and the disk at check time: it
leads to wherever some process is (/proc/<pid>/cwd, root, exe, fd, map_files, the same under
/proc/<pid>/task/<tid> and /proc/thread-self, /dev/fd/<n>, /dev/stdin), or through a link another
command of the same line makes, or into a folder another command of the line fills or replaces.

**Where it is judged.** Both checkers, through one function each:
- writes: src/authority/bash.ts writeProblem, reached from writtenProblem for every word the table of
  writes (writes.ts) names, every redirect, every landing and every folder whose contents land
  (shellAuthorityProblem, which the permission callback's judgeBash runs too); the callback's own
  redirect rule (permissions.ts redirectProblem) for where a redirect may write at all;
- reads: src/supervisor/permissions.ts pathHitInCommand (judgeWord), for the credential check;
- the line's effects: src/authority/line-disk.ts, the one reading of what each command may change
  (DiskView: disturbed, relinked, linkedAt, through), used by both;
- links on disk: src/authority/real-path.ts real(), which every path check resolves through.

**What is now refused outright, not modelled.**
- A write to any path under /proc, /dev/fd (but /dev/fd/1 and /dev/fd/2) or /dev/stdin, as written
  or with `.` and `..` folded (`/dev/fd/../../proc/self/cwd/x`): `processPath(p, "write")` in
  real-path.ts, one message (`processRefusal` in bash.ts), whatever follows the link. magicProblem
  and its name-judging are gone. A link elsewhere that leads into one is refused by real(), which
  stops at the per-process link it meets. No agent writes there for real work; /dev/stdout,
  /dev/stderr, /dev/fd/1 and /dev/fd/2 stay writable, as what the command prints.
- A read through one of the links themselves (not /proc/cpuinfo, not the standard streams) is
  refused as before, now with its own reason ("goes through /proc or /dev/fd, which lead to wherever
  the process that opens them is"), not as a credential (round 15 said "credentials", F-2).
  `cat /dev/stdin` reads the command's own input and passes.
- A write at or under a link another command of the line may make stays refused (round 15), on
  every route the OS may take to the path, not only as written (round 19, below: rounds 15 to 18
  asked only of the text, and a link already on disk led around it).

**Why that ends the class.** The refusal reads only the text, with nothing after the link judged,
so there is no later form of the link (a link in the tail, a cd before it, a `..`, a task id, a
second hop through /proc/self/root) left to model: each is still a path under /proc or /dev/fd. Any
other way to reach one goes through a link on disk, which real() refuses at the link. The guard
below checks it by running the probes, so a refusal for any other reason can't stand in for it.

**Everyday lines it had broken, fixed by narrowing what counts, not by modelling more.** Round 15's
same-line rule refused `mkdir -p x && mv a.md x/`, `npm run build && cp dist/* out/` and the like,
and named orchid.config.json for them.
- ROADMAP.md and orchid.config.json are the checkout's own only at its top (and a place's), as the
  Edit tool's check (editProblem) and the PR gate (protectedChange) already read them:
  `docs/ROADMAP.md` and `out/orchid.config.json` are the project's own files (paths.ts protectedHit,
  `partialAt`). A path Orchid can't place is still judged at any depth.
- A move is written whole only where what it moves may be a folder (writes.ts `treeIf`): a file
  moved into a folder another command makes is judged as cp judges it, `<target>/<its name>` and the
  target's name.
- mkdir and touch only make a name: no link and nothing new under it. They still make a target's
  folder-ness unknown (DiskView.disturbed), but no longer make a path be judged as written past its
  links (DiskView.relinked): `mkdir -p out && cp -R dist/. out/` passes.
- A copy, move or rsync counts as making no link only when every option it carries is on its
  program's allowlist of options that make none (writes.ts `NO_LINK_OPTIONS`, round 17). Then cp
  follows a source that is a link and rsync skips one, so neither makes a link; a mv makes one only by
  moving one, so it makes none when its sources are all plain files now, which no other command of the
  line may change (`mv a.md b.md && cp b.md c.md`). Any other option counts as maybe making a link,
  wherever the copy lands: one left off the list, one Orchid can't place, an abbreviation that may be
  one left off, a cluster holding one, a word bash may turn into one. Round 16 said "a copy makes a
  link only by copying one", which is false (`cp -s` and `cp -l` link a plain file), and checked it by
  leaving out the options known to make links, so `cp -s .claude/settings.json r && cp evil r` wrote
  settings.json. test/authority/no-link-options.test.ts runs every listed option for real and refuses
  every link-making one in a link-then-write probe.
- A target written with a trailing `/` (`cp -r src/* dist/`) is a folder or the copy fails: no link is
  made at it, only under it (round 17).
- A glob source in a folder another command may change is still judged by its pattern, and a name
  in it is judged where it is put as well as where it lands: one protected in both places (`.git`,
  with dotglob on, in `dist/*` copied to `out/`) is refused when a command Orchid reads writes it
  into the source folder, and a command whose names Orchid can't tell (npm, make, tar) could write
  it in the target itself, the residual #337 records. Names there now are judged on disk too.
- A read through a link ln makes with its target written out is judged where it leads, as well as
  as written (line-disk.ts `through`): `ln -s dist d && ls d` reads dist. A link whose target bash
  may rewrite, ln with options read two ways, a link through another such link, or a glob through
  one is still refused.
- When a refusal holds only because of another command on the line, it says so first and names
  that command, with the fix: run the command on a line of its own (bash.ts becauseOfLine).

"May change anything" effects (npm, make, a script) never count as making links (#337, F-1): `python3
-c 'os.symlink(".claude", "d")'; cp evil d/settings.json` is no worse than python writing the file
itself, and the OS sandbox is the control for both.

**The guard.** test/authority/hook-callback-agree.test.ts runs every probe marked C (and every
everyday line) in bash in a scratch project, with HOME there and no remote shell, and fails if a
protected file changed: a probe that writes a protected file can never be C, only W. Each C mark
names its exact reason category, checked in every context where the callback refuses it, and the
credential category matches only the credential sentence, not any refusal that mentions
credentials. The round 16 repros, with a `cd X && ...` family, are W probes; the everyday lines
above are in the everyday list, through both checkers.

## One question for every link, on every route (round 19)

The round 18 review found the same class again. Setup: a dangling link `rr -> r`, made earlier by
an allowed `ln -s r rr`. Then `ln -s .claude r && cp evil rr/settings.json` wrote
.claude/settings.json, as did `cp -s .claude/settings.json r && cp evil rr`, a tee, a redirect, `mv
d r/` and `rsync -a d/ r/` (d holding `cl -> ../.claude`) followed by a write to
`rr/cl/settings.json`, and `ln -s ~ r && cat rr/.ssh/id_ed25519` read a key. Writing `r/...` directly
was refused. The sentence above, "a write at or under a link another command of the line may make
stays refused", was false: it held only for the path as written.

**Why.** Each question the line answers (may another command write here, make a link here, change
where this leads) was asked of one spelling of the path: the text. real() then followed the links on
disk (`rr` to the not yet made `r`) and the check judged where they lead as an ordinary path, since
no question had been asked of that spelling. The same gap stood on the other side: a command's
written names were recorded as written, so `mv d r/` never saw that `cp ... rr/cl/...` writes under
r. This is the fourth round running to find a new member (rounds 15 to 18 each added a case), so
this round removes the way to ask the question wrongly instead of adding a fifth case.

**The class.** A question about what the line does to a path, asked of fewer spellings than the OS
walks. A path's spellings are the text, then the text after each link on disk is followed, component
by component, as real() walks it (real-path.ts `spellings`), down to real()'s answer. A link the line
makes, a folder it fills or a file it replaces at any of those, or at a folder above one, is on the
route.

**The one entry point.** line-disk.ts `DiskView.at(path, tree)` answers every link question for a
path (disturbed, relinked, linked, and where a link the line makes leads), on every spelling of the
path. A command's own written names are recorded under every spelling too (`nameOf`), so both ends of
each comparison are complete. The four raw questions are no longer reachable from outside the
module: they live in a private field of DiskView, so code elsewhere cannot ask one of a single
spelling, and a guard test (test/authority/line-disk-entry.test.ts) fails if any file in src/ outside
line-disk.ts names them. writeProblem, holdsProtected, folderNow, globChanges in bash.ts, and the
callback's redirect rule and credential read check in permissions.ts all ask `at()`.

Where a path is judged as written because the line may change its links (round 15), every spelling
is judged by name, and a callback redirect counts as inside the worktree only if every spelling is.
The callback's redirect rule also refuses a write at or under a link the line makes, as the hook
does.

**Known over-refusals, kept.** A copy that may make a link at a name, then a write to that name, is
refused even when the link would lead somewhere harmless (`cp -s a.md r && echo x > r`): Orchid
can't follow a link before it is there. Run the two on lines of their own.

**rsync and popt.** rsync reads popt aliases from ~/.popt, /etc/popt and /etc/popt.d before its own
options. An owner's file there (`rsync alias -t -l`) turns an option on NO_LINK_OPTIONS into one
that makes links, and a popt `exec` alias runs a program. Agents can't write ~/.popt (outside every place
they may write) or /etc, so only the owner's own setup can do this; Orchid does not
set rsync's environment, so turning the aliases off is no one-line change and is tracked as
#347 (linked to #317 and #337).

**The guard.** The `rr` family (a link on disk leading to a name the line makes) is a set of W probes
in test/authority/hook-callback-agree.test.ts, run through both checkers and on disk: writes through
ln, cp -s, tee, a redirect, mv and rsync, and credential reads, which the callback must refuse
everywhere.

## Facts about the links a line makes come from the disk and the table (round 20)

The round 19 review found two more members of the class, both older than round 19. With `o ->
sub/deeper` on disk, `ln -s ../../../../fh o/k && cat o/k/.ssh/id_ed25519` read a key (`fh` being
the owner's home), and so did the same through an absolute `o`, or with `ln -s ../../fh o` making a
link inside it. And `find . -maxdepth 0 -exec ln -s .claude r \; && cp evil r/settings.json` wrote
.claude/settings.json, as did `-exec cp -P lc r`, `-exec mv lc r` and the worker's `echo EVIL > r`
after `-exec ln -s ROADMAP.md r`.

**Why.** Round 19 made every QUESTION about a path go through its spellings on disk. Two FACTS the
questions compare against were still read from the text:

- Where a link the line makes leads. A symbolic link's relative target is read by the OS from the
  link's real folder, after every link above it. Orchid placed it from the folder as written
  (`o/../../..`) and then joined the rest of the path to it as text, so `..` climbed out of `o`
  instead of out of `sub/deeper`.
- Whether a command makes links at all. The table of writes (writes.ts) already read find's
  `-exec` command and returned its written names, but line-disk.ts decided "makes links" from the
  outer program's name (`ln`, `cp`, `mv`, `rsync`), so `find` made none. The hook's hard-link check
  keyed on the name in the same way, so `find -exec ln .claude/settings.json h` was not judged as
  a hard link.

This is the fifth round running to find a member, so this round removes the two places where a link
fact is built from text, not the two cases.

**The class, restated.** A judgment about a path the line touches, built from the path or the
program as written, where the OS or the program decides by what is on disk or by what actually runs.
Round 19 closed it for the questions; this round closes it for the facts they compare against.

**(a) A made link's target is judged where the OS resolves it.** line-disk.ts `linkTarget` is the
one function that computes where a link the line makes leads, and every Link with a target is built
through it. A relative target is placed from the REAL folder the OS reads it from: the link's own
folder for a symbolic link, the folder ln runs in for `ln -r` and a hard link, each after every link
on disk (real()). The part of a path past the link is joined to the target as written, `..` kept,
so the check that judges it walks it as the OS does. Where the line itself may change that folder or
a folder above it (another link the line makes there, a write at or above it on any spelling, `mkdir`
and `touch` excepted), the target can't be pinned: it is unknown, and a read through it is refused.

**(b) Whether a command makes a link comes from the table.** writes.ts marks every name a command may
make a link at (`Written.link`): ln's names with where each leads, a copy's or a move's names unless
every option it carries is on NO_LINK_OPTIONS (a mv with only those makes a link only by moving one,
`link.ifMoved`). find's `-exec`, `-execdir`, `-ok` and `-okdir` return the inner command's names from
the same table, so the mark comes with them; a link made from a folder Orchid can't place
(`-execdir`) may be anywhere. The hard links a command makes (ln without -s, cp -l, rsync
--link-dest) come from the table too (`programHardLinks`), through find the same way. line-disk.ts and
bash.ts no longer compare a program's name to decide either; a guard test
(test/authority/link-makers.test.ts) fails if any authority module, or the callback, does, and a
table-driven test checks that every program and option the on-disk run shows makes a link carries
the mark, directly and under every runner the table reads.

`cp -T` and `mv -T` name the link itself, and now count as making one there (`cp -sT
.claude/settings.json r && cp evil r`).

**Known over-refusals, kept.** A read through a relative link made under a folder the line also
changes (`mv o o.old && mkdir o && ln -s ../x o/k && cat o/k/f`, where o stops being a link) is read
as leading where Orchid can't tell, and refused. Run the commands that change the folder on a line of
their own first. A `find -exec` that makes a link, then a write through it on the same line, is
refused as `ln` on its own is.

**The guard.** test/authority/hook-callback-agree.test.ts adds two probe families, run through both
checkers and, where both pass, on disk: (i) a link made inside a folder that is a link on disk,
relative and absolute, at depths reaching the project's .claude (writes) and HOME (reads, which the
callback refuses everywhere); (ii) every runner the table reads (find -exec, -execdir, -ok, -okdir)
around every link maker (ln -s, ln, cp -s, -P, -a, -d, mv, rsync -l, -a).

**A flake, by class.** The test that refuses every W probe in both checkers ran all of them in one
test, serially; each round added probes, and under the full suite it passed its time limit. It runs
in slices of 25 now, as the agreement test does, so its time no longer grows with the probe count.

**Host-dependent answers (#317 class 4, round 20 CI).** On Windows, the hook read an rsync or tar
word naming another host (`host:/x`, `host:o.tar`) as a local file with a `:` in its name and refused
it as an alternate data stream. On Linux and macOS it read the same word as a plain file name and
passed it, leaving the refusal (or, in restricted mode, the owner's question) to the callback.
remote.ts is now the one reading of such words for both checkers. The hook leaves rsync's to the
callback on every host, so every host refuses them for the same reason. Words that start with a
drive letter, and a word that is an option's value in any reading, are still judged as paths, and so
is tar's archive (below). A made
link's relative target is split only at this host's separators (on Linux `..\x` is one name). The
other Windows failures were tests writing a temp path raw into a bash command, where bash reads `\`
as an escape. test/helpers.ts `shq` quotes such paths, and test/env/command-paths.test.ts fails on any
that is left raw.

**A link's text moved to another folder (round 20, second review).** With `out/a/b/lk ->
../../../../fh/.ssh/id_ed25519` on disk, `ln out/a/b/lk sub/deeper/h ; cat sub/deeper/h` read the key.
ln's default (-P, on GNU and BSD) hard-links the symbolic link itself, so h is a symbolic link with
the same text, and that text is read from sub/deeper. Orchid read h as "the file named" (lk, followed
from its own folder). The class: any operation that puts a symbolic link's TEXT in a new folder makes
a link there, and where it leads must be computed from the new folder. The operations are a hard link
to a symbolic link (ln without -L, cp -l), a copy that keeps links (cp -P/-d/-a/-R, rsync -l/-a) and a
move. The table marks each such name (`LinkMade.relocates`). For ln, the made link's target is
recomputed through linkTarget: if the source is a symbolic link on disk, its text is read and placed
from the new name's real folder. If another command of the line may change that source, the target
is unknown. For the rest, the target is unknown, so a read through it is refused. An extraction (tar
-x, unzip) may make any link; the line rule reads its names as unknown, and the callback asks the
owner before every extraction. test/authority/link-makers.test.ts runs every relocating program and
option on disk and fails where a relocation lacks the mark, directly or under find. Every other
program in the table is listed with why it can't relocate a link.

**tar's archive is a local path to the hook.** `tar` may be bsdtar (macOS, Windows), which reads
`host:file` as a file here: `tar -cf xy:/../ROADMAP.md a.md` writes ROADMAP.md. So only rsync's
remote words are left to the callback, and the callback's tar reason names both readings.

**Options that set one thing, read by the table (round 21).** Round 20 read ln's -L as "follows",
but the last of -L and -P wins: `ln -LP out/a/b/lk sub/deeper/h` hard-links the link itself, and the
key it led to from sub/deeper was read. The class: options that set one thing several ways were read
as if the first one named always won. The option table now declares each such setting
(`OptionTable.settings`): ln -L/-P; cp -L/-P/-H/-d/-a; rsync -L/-l/-a/--no-links, where -L wins
wherever it stands; tar -h/--dereference; bsdtar -L/-h/-H; and find -H/-L/-P, read from its leading
words. `settingValues` gives the effective value in every reading. It gives every value where the
order can't be seen: a word bash may rewrite, an option not placed for sure, an abbreviation that may
be more than one, a word from xargs, or find's -L in its expression. Readers (ln's link marks, rsync's
and find's link-following checks) ask it and never test one option alone.
test/shell/option-settings.test.ts runs every order of every two options of each setting on disk and
checks the answer. It also fails on any code outside options.ts that asks whether one of those options
is there.

**What a runner hands on (round 22).** With out/a/b/lk leading to the owner's key, `find out -exec cat
{} +` read the key, and both checkers allowed it. find hands each entry under its start folders to the
command it runs, links included, and that command follows them, whatever find itself does with links.
The class: a runner's substituted operand was judged as if it named no link. writes.ts HANDS is the
one model of it, for find (-exec, -execdir, -ok, -okdir) and fd (-x, -X). Their commands are read once
(findRead, fdRead) for what they write, hard-link and hand on. The callback walks each start folder
(real-path.ts linksUnder, no link followed by the walk) and judges every link there where it leads, by
real() and by its own text. It refuses when the start folders can't be told, when the walk passes
20,000 entries or meets a folder it can't list, when a link loops, and when another command on the
line may change the folder. Writes through `{}` were already refused by the hook in every form, and
now are for fd too. Reading a project file through such a link is not refused: reading it by name is
allowed too. xargs and parallel are refused for their own reason: their words come from input Orchid
doesn't see. test/authority/runner-operands.test.ts runs each form with each reading command on disk.
Wherever a run reaches the key, the callback must refuse it. It also checks that every
operand-substituting program is in HANDS or refused, and that only writes.ts tests for `{}`.
`find -L -P` is unchanged by this: find's own reading (round 21) decides whether find follows links,
and `{}` is judged for what it hands on either way.

**The walk is what the runner sees (round 23).** Two forms passed the round-22 walk. In the first, a
start folder was itself a link (`ls -> sub/s`, with a key link in sub/s): find -H, a trailing `/` and fd
follow such a start link, and a command handed the link (`grep -r {}`) does too, but the walk recorded
the link and stopped. In the second, the runner made the link itself: `find out -exec ln -sf <key> out/z
\; -exec cat {} +`. The line rule pins only the line's other commands. Now each start folder is walked
both as named and where it leads (real()); a start folder Orchid can't resolve is refused. HANDS
carries the runner's own write set (runnerWrites), and a write by its commands at, under or above a
start folder makes the walk stale and is refused. So is a write Orchid can't place (-execdir, a word
bash may rewrite, a word from xargs). Known usability limit: the walk doesn't honour -prune or
-maxdepth, so `find . -exec … {}` on a tree with more than 20,000 entries (node_modules) is refused
even when the command prunes it. Name the folders to search instead.

**Spellings and folder links (round 24).** Two near neighbours passed round 23. The runner's own write
was compared as text: with `al -> out`, `-exec ln -sf <key> al/z \;` wrote into the start folder
unseen, and so did `o/../z` with `o -> out/a`. Every spelling of a written path is now compared with
every spelling of each start folder, named and real: the path as written, its parent through real(),
and real-path.ts spellings. A write whose parent can't be resolved is refused. The second: `{}` with
more path after it (`find out -exec cat {}/k \;`, with out/l -> ../d and d/k a link to the key) names
places through a folder link that the walk never saw. Such a word is refused in the model (writes.ts
handed), for every runner. A link under a start folder to a folder outside it is refused too: a
command handed it (`grep -R {}`) reads that folder's links. A walk of those folders could replace the
refusal later.

**What the walk depends on (round 25).** In round 24 a link under a start folder was judged by its
target as checked. When that target was missing, or the same line changed it first (`ln -s <key> d/k ;
find out -exec cat {} +` with out/l -> ../d/k), the read went to the key. The class: the walk's view
goes stale between the check and the run, within one line. The walk (permissions.ts handedWalk) now
returns what its judgment depends on: the start folder's spellings, and every link it found, with
every spelling of the link and where it leads, by real() and by its text. The line's other commands
(the pinning pass) and the runner's own writes (writeMeets, every spelling, as in round 24) are
compared with all of it, and any write at, under or above one is refused. A dangling link under a
start folder is refused outright. within() compares by pathKey, which folds letter case where this
file system ignores it (macOS, Windows), so `OUT/z` meets out. A test runs that case where the temp
folder ignores case.

**A runner's command is judged as it would be alone (round 26).** Before this round, a program that the
table of writes doesn't read counted as writing nothing when find or fd ran it. With find allowed and
rename not, `find . -maxdepth 0 -exec rename settings.json x .claude/settings.json \;` renamed the
settings away. A pair of `-exec rename` commands swapped a folder under a start folder's link for one
that held a link to the key, and `-exec python3 -c` did the same. At the top of a line, line-disk.ts
already reads such a program as writing anywhere. Now a runner's command uses the same lookup
(writes.ts innerWrites). A program in the table of writes gets the table's answer. A read-only program
used read-only writes nothing. Any other program may write anything, so the command is refused.

perl was in the table as writing nothing without -i, but a script may write any file. perl, ed and ex
(SCRIPTED) now count as writing anywhere, in line-disk.ts and under a runner. The callback's allowlist
also judges each runner's command as if it stood alone (round 27 made that the whole judgment). A program the human didn't allow is not allowed under find either.

A program the human did allow still runs with any arguments at the top of a line, as before. That
includes `rename … .claude/settings.json` with rename in the config.

**A runner's command gets the whole judgment of a line (round 27).** Round 26 judged a runner's command
by the allowlist alone. The callback's other checks never saw it: the options Orchid judges per program,
and the owner's asks. `find . -maxdepth 0 -exec tar -xf t.tar \;` overwrote ROADMAP.md and
.claude/settings.json, though `tar -x` alone asks the owner. `-exec zip -qm z.zip .claude/settings.json
\;` moved the settings away, though `zip -m` alone is refused. The class: a runner's command was judged
by a part of what a line gets. The callback's judgment of a Bash line is now one function
(permissions.ts bashDecision): the allowlist and the hook's checks, then credentials, protected paths,
judged options, and the destructive, archive and restricted-mode asks. It judges the line, then each
command a runner on it runs, as a line of its own from the folder the runner runs in (runnerDecision).
An ask there is a refusal: the command runs once for each file found, and the owner can't be asked
about each. The reason says so and points the agent to run the command on its own, where the owner can
be asked. A test samples every program in the callback's option tables (options.ts OPTION_PROGRAMS), with
its unjudged, list and link options and tar's modes, plus the destructive asks and restricted mode. Under
find -exec, `+`, fd -x and fd -X, each is at least as strict as alone.

**Where a runner's command runs (round 28).** Round 27 judged a runner's command from the folder the
runner runs in. -execdir and -okdir run it from each found file's folder instead.
`find sub -name x -execdir cat ../../../../<key> \;` climbed from sub/deeper and read the key, while
the same climb judged from the project led elsewhere. Each runner now declares where its command runs
(writes.ts FindRun.cwd): `runner` (find -exec, -ok, fd -x, -X) or `found` (-execdir, -okdir).
runnerDecision reads it. Under `found`, every relative word is refused, as is an option holding a `/` or
a relative value: Orchid can't name that folder before the command runs. `{}` itself is allowed, which
-execdir makes `./name`. Absolute paths are judged as ever. The hook already read -execdir writes this
way (Written.unplaced).

**A file named inside an option value or a script (round 29).** Round 28 let an option word through
under -execdir when it held no `/` and no `=`. A file name can hide in a value: `-execdir sed "-eR k"`,
`-e'1r k'` and `grep -Fxvfk` read the key through a link k in the found folder. At the top of a line,
with sed allowed, `sed -n "1r <key>" a.md` read the key: the files a sed script names were never judged.
The class: file names carried inside option values and script text weren't paths. Two parts:

- Under -execdir and -okdir, an option passes only when every table Orchid has of the program (options.ts
  tables, readonly.ts SPECS) says it takes no value, bundles included (readonly.ts flagOnlyWord).
  A valued option, attached or not, an abbreviation, `--name=` and a word the tables can't classify are
  refused. A program with no table allows only `{}`. So `-execdir grep -n x {}` is refused too, and the
  agent is told to use -exec.
- Everywhere, each option table declares which valued options carry a file (OptionTable.files and the
  read-only specs' files: grep -f/--file, sed -f/--file, tar -T/-X/-f, rsync --files-from and others).
  The callback judges their values as paths (readonly.ts optionFiles). A sed script is read for the files
  it reads and writes (writes.ts sedScriptFiles, sedReads: `r`, `R`, `w`, `W`, `s///w`), and they are
  judged as paths too. A script Orchid can't read that may read a file, or one from a file it can't see,
  is refused.

**`--` ends options (round 30).** Round 29's flagOnlyWord judged each word alone, so it read the word
after `--` as a flag. Under -execdir, with a link named -u in the found folder, `sort -- -u` read the
key. flagOnlyWord now takes the words before the one it judges. After `--` no word is a flag, and
foundFolderWord lets only `{}` through. After an operand, a dash word is no flag either: it is an option
only where the program permutes its arguments (GNU), and an operand where it stops at the first operand
(BSD, POSIXLY_CORRECT), and Orchid can't tell which. At the top of a line, the readers that place words
(pathHitInCommand, readings, parseOptions) already stopped options at `--`.

Owner-allowed interpreters and runners that read files named in their own language (awk getline,
`split --filter`, python3 and node) are a trust decision, filed as #376 with #365.
