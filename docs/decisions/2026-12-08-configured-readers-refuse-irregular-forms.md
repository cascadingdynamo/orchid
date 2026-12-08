---
description: The programs a configured list may run over whole folders (tar, zip, tree, cp, rsync) refuse irregular or platform-dependent option forms wholesale instead of modelling them; `tar` is read as GNU tar and bsdtar both; no option that starts another program through a shell is allowed; a cd that may fail or follow CDPATH leaves the folder unknown (#226 round 9).
topic: protected paths credentials tar bsdtar zip tree rsync cd CDPATH option allowlist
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

## The rule

Where a program's grammar is irregular or differs by platform, Orchid refuses the risky forms
wholesale. A refused unusual form costs the agent a retry; a let-through one may cost a
credential. The design rule of #226 stands: a conservative over-approximation, never narrower
than bash, and never throwing.

- tree: a short bundle with letters after a valued letter is refused, except `-L<digits>`. Each
  letter in it still counts as maybe given, so a link-follow among them is seen.
- `tar` is read by GNU tar's table and bsdtar's (src/shell/options.ts `TAR_READINGS`). An option
  is allowed only when both readings allow it; a link-follow or a list of names counts when either
  reading finds it. `gtar` is read as GNU tar and `bsdtar` as bsdtar.
- Any archive bsdtar reads is a list of names Orchid does not see: an x, t, r or u mode, or an
  `@archive` operand, which is also judged as the path after the `@`. So `tar -xzf a.tgz` and
  `tar -tvf a.tgz` are refused. `gtar -xzf a.tgz` passes. Orchid could not show cleanly which
  binary `tar` is: the agent's PATH, the platform and the distribution decide it, and asking the
  binary (`tar --version`) from a permission check would run a program the agent may have placed.
- An option that makes the program start another program whose name or command line comes from
  its arguments, a file, an environment variable or a shell is never allowed. The allowlists were
  audited against it: zip `-T`/`--test` left the list (`-TT`/`--unzip-command` was already out);
  GNU tar `-f host:file` (rsh) and rsync `host:path`, `host::module` and `rsync://` (ssh or a
  socket) are refused; tar `-I`, `--use-compress-program`, `--to-command`, `--checkpoint-action`,
  `--info-script`, `--rsh-command`, `--rmt-command` and rsync `-e`, `--rsync-path` were already
  out. The one kept exception is the fixed compressor tar starts for `-z`, `-j`, `-J`, `-Z` and
  `--zstd` (gzip, bzip2, xz ...): its name and arguments are tar's own, Orchid starts agents with a
  PATH that has no relative or empty entries, and a command that changes PATH is refused. `tar czf`
  is tar's common use.
- rsync (popt) drops a `=` after a short option (`-f=merge x`); its values are judged both with
  and without it.

## A cd that may fail, and CDPATH

A `cd` that fails leaves the shell where it was, and only the commands joined to it by `&&` are
skipped. So after a `;`, `||` or newline that follows a chain that moved, the folder is unknown and
every relative word after it is refused; `cd x && cmd` keeps x (src/shell/walk.ts walkList).
`cd`'s options are read up to `--`; no operand, or only `--`, is HOME; an option bash's cd does
not take, or two operands, is unknown.

CDPATH sends a bare relative name (`cd src`, not `./src`, `../src` or `/x`) to any folder it lists.
Orchid starts the orchestrator, and so its workers (subagents of that session), with CDPATH removed.
A bare name is still read as unknown where CDPATH may be set: in restricted mode, where the agent's
shell may carry the owner's own environment, and in any command that names CDPATH. #234 adds a
shared `sessionEnv`; the CDPATH removal moves there when it lands.

## Wording

A refusal for a folder a program follows the links in, or a list of names Orchid cannot see, says
it "may reach anything, including the owner's credentials", never that a credential was found.
