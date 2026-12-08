---
description: The programs a configured list may run over whole folders (tar, zip, tree, cp, rsync) refuse irregular or platform-dependent option forms wholesale instead of modelling them; `tar` is read as GNU tar and bsdtar both, and every program that may stop reading options at the first operand is read both ways; no option that starts another program through a shell is allowed; the folder after a cd is known only when every path ran the same cds (#226 rounds 9 and 10).
topic: protected paths credentials tar bsdtar zip tree rsync cp cd CDPATH option allowlist option position
status: active
areas: src/shell, src/supervisor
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
  folder is unknown.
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

## Wording

A refusal for a folder a program follows the links in, or a list of names Orchid cannot see, says
it "may reach anything, including the owner's credentials", never that a credential was found.

A refusal for a relative word read from a folder Orchid cannot follow names the command, not the
word, which may be no path at all (round 10: `cd src; git status` was refused as naming
`status`). It says Orchid cannot tell which folder the command runs in, and suggests joining the cd
with `&&`. A guard test checks the refusal texts of the everyday cd forms.
