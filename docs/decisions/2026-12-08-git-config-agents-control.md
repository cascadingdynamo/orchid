---
description: Git config an agent controls never reaches git Orchid runs - overrides come last as -c, scratch worktrees live in the state folder pinned to their repository, probes of agents' commands carry only location - and agents may not name a repository that is not a .git folder (#228, #239, #240).
topic: git config agent control daemon overrides cwd process.cwd work tree snapshot failure alert nested repository submodule gitlink IN_PLACE pushInsteadOf protocol.allow agentRepoGit gc maintenance recentObjectsHook -c GIT_CONFIG scratch worktree pin insteadOf fsmonitor gpg filter git-dir bare separate-git-dir gitfile promisor lazy fetch
status: active
areas: src/git, src/streams, src/release, src/authority, src/measure
---
# 2026-12-08: Git config an agent controls

Three reviews (#228, #239, #240) found one class: config an agent controls reaches git that Orchid
runs, or that an agent runs through the check, and then runs a program or rewrites a remote. The
config came from `-c` options, `GIT_*` variables, a git folder the agent made, or a git folder it
pointed one of Orchid's worktrees at.

## Decided

### 1. Overrides come last (#240)

Git reads `-c` after `GIT_CONFIG_*`, and the last value wins:
`git -c core.fsmonitor=x status` ran x although the environment said `false`. Every git Orchid
starts now gets the overrides as `-c` right before the subcommand (`hardened` in
src/git/daemon-git.ts), after any other `-c`; the environment keeps them too, for the
programs git starts. The list (src/git/safe.ts) is every config key that is one value and runs a
program or turns one on: `core.hooksPath`, `core.fsmonitor`, `protocol.ext.allow`,
`core.sshCommand`, `core.pager`, `core.editor`, `sequence.editor`, `core.askPass`,
`core.alternateRefsCommand`, `commit/tag/push.gpgSign`, `log.showSignature`,
`merge.verifySignatures`, `gpg.program`, `gpg.<format>.program`, `gpg.ssh.defaultKeyCommand`.
The keys an owner sets for themselves (ssh, signing) keep the owner's global value, read as
data; without one, ssh is `GIT_SSH` or `ssh`, and signing is off.

### 2. Keys with a name are kept out at their source

`filter.<driver>.*`, `diff.<driver>.*`,
`remote.<name>.uploadpack|receivepack`, `url.<base>.insteadOf`, `alias.*`,
`credential.<url>.helper`, `include.path` and `includeIf.*` cannot be overridden by a value, and
`diff.external` has no value meaning "none". Nor can `gc.recentObjectsHook`, a list: an empty
value adds a program that fails (gc stops) and the repository's hook still runs. The shell
check's refusal to set it is not the control: an agent can write its clone's config with any
program the check does not read. The PR #283 review showed why it matters: `restoreRef` pushed
a saved branch back into a clone, and the clone's receive-pack ran `maintenance run --auto`,
then `gc --auto`, which ran the clone's `gc.recentObjectsHook` as the daemon. The control is
one hardened entry point (Part of #317, class 2: Orchid's own git running with config or hooks
an agent can write): every git Orchid runs on, fetches from or pushes into a repository an agent
could have written goes through `agentRepoGit` (src/git/daemon-git.ts). It reads no system and
no global config, runs no hook, overrides every program-valued key, turns `receive.autogc`,
`gc.auto` and `maintenance.auto` off, and sets `GIT_NO_LAZY_FETCH`; a fetch or push gets an
upload-pack or receive-pack that runs with the same, on its own command line and environment,
since git clears command-line config for the other side. Its alternate-refs command is the
shell's own `exit 0 #` (it runs no program and lists nothing): receive-pack's connectivity check
reads the clone's objects as an alternate. Git started any other way that would reach a
repository in an agents' area is refused, and test/git/one-git.test.ts checks both. The landing
check's probes go through it too, and read the owner's global config separately, as data. The
restricted tier (no OS sandbox) also asks before git in a repository whose config names
`gc.recentObjectsHook`. A promisor remote is one of these too: git that meets a
missing object fetches it from the remote, running its `uploadpack`. So:
- Git Orchid runs to read an agent's command (the landing check) takes only where it works:
  `-C`, `--git-dir`, `--work-tree`, `--bare`, and `GIT_DIR`/`GIT_WORK_TREE` as those options
  (src/git/agent-git.ts). Its `-c` values are read as data for the check, never passed on.
  `--config-env`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL` and the other variables that
  change which config or repository git reads make the probe answer nothing.
- Diffs, logs, shows and blames run with `--no-ext-diff --no-textconv` (`NO_PROGRAMS`).
- Git never reads a git folder an agent can write: the mirrors (#184), and now the scratch pins.
  `measure`'s rework reads a measured arm's repository (which its agent wrote) through a copy:
  a bare repository in the scratch folder, pinned, filled by the mirrors' hardened fetch
  (`historyCopy`, PR #283 review).
- `GIT_NO_LAZY_FETCH=1` on every git Orchid aims at a repository an agent could have written:
  the mirrors, the other side of every fetch from or push into a clone (`UPLOAD_PACK`,
  `RECEIVE_PACK`), the probes of agents' commands, and the measure copies. Not on the owner's
  main repository, which may really be a partial clone. Git honours it from 2.45.1; `orchid doctor`
  warns on an older git (no hard minimum).

### 3. Scratch worktrees (#239)

A revert's branch and a release tree were made in the OS temp
folder, where an agent on native Windows (no sandbox) could find `orchid-revert-*` and point
`wt/.git` at its own git folder. They are now made in the state folder (`scratch/`, owner-only,
src/git/scratch.ts), and pinned right after `git worktree add`: the admin folder comes from the
main repository's records, and every git Orchid runs in the worktree gets `GIT_DIR`,
`GIT_COMMON_DIR` and `GIT_WORK_TREE` from the pin, whatever the `.git` file says. Git in a scratch
folder that is not pinned does not run. The pin is what holds on Windows; the folder is defence in
depth where a sandbox denies the state folder. The ledger copies for `issues sync --dry-run` and
`measure` moved there too. The graded tree of `measure grade` stays in the temp folder: it runs
the graded agent's code unsandboxed by design and no Orchid git there.

### 4. Agents name no repository that is not a `.git` folder (#228)

This decides what
[Planted repositories](2026-12-07-planted-repositories.md) left to the sandbox: `git
--git-dir=<dir>` and `--bare` are refused unless the folder is a `.git` folder or inside one,
which agents cannot write; `init` and `clone` with `--separate-git-dir` are refused, since they
make a checkout whose git folder is an ordinary one. With real git, a bare repository's
`url./.insteadOf=https://x/` sent a push into `.orchid/backup.git`, and its `core.fsmonitor` and
`remote.o.uploadpack` ran programs. Plain advice: run git in your own checkout, or name its
`.git` folder. `--work-tree` names no config and stays judged as a write target only.
The PR #283 review found the same through git's own discovery: a `.git` file (`gitdir: ../fake`)
or link, written by a program the check cannot read, sent `git -C gf push` and `git status` to a
planted folder. So the check finds the repository as git would (src/authority/git-repo.ts): it
walks up from where git runs to the first `.git`, follows a file or link, and refuses unless it
leads to a `.git` folder or inside one; a linked worktree's `.git/worktrees/<name>` counts only
for the checkout that record names. `--git-dir` naming a `.git` file is followed the same way.
File reads only, one walk per git command, no git process; what cannot be read is refused.
The round-2 review found the walk and the `.git` file read looser than git's, and both now
follow git's code: a `.git` folder ends the walk only when git accepts it (`is_git_directory`:
a valid HEAD, and objects and refs, in it or in the folder its `commondir` names), so an empty
`mkdir gf/inner/.git` is passed by as git passes it and `gf/.git` above is judged; a `commondir`
is followed and judged like a named folder; and a `.git` file is read as `read_gitfile_gently`
reads it, the exact prefix `gitdir: ` and only trailing `\n`/`\r` stripped, so `gitdir: ../.git `
names the folder `.git ` (a bare repository an agent made), not the checkout's `.git`. Writes
to a `.git` segment, `mkdir` included, and to `.git ` or `.git.` on every OS, are writes into
`.git`. Known limit: any program the check doesn't read (python, node, tar, unzip...), at any
time, can plant a repository, `.git` folder and all; the check reads only the commands it sees.
The OS sandbox is what confines the agent's own git.

### 5. Round 3 of the PR #283 review (Part of #317, class 2)

Three gaps in "Orchid's git never reads config an agent wrote", each closed by class rather
than by case:

- The owner's global config was read from `/` without `--includes`, so an alias, `push.default`,
  `core.sshCommand` or `commit.gpgSign` in an included file was lost and the landing check let
  `git ship` through. It is now read with `--includes`, `GIT_DIR` pinned to the git folder the
  command works in (an agent's place rather than Orchid's mirror of it), so `gitdir:`,
  `onbranch:` and `hasconfig:` conditions match as for the owner's git. Data only.
- Git that looks into a submodule starts a child git there with the submodule's own git folder
  (`.git/modules/<name>`, agent-writable), whose named keys no value overrides. Every git
  Orchid runs now has `submodule.recurse=false`, `fetch.recurseSubmodules=false`,
  `push.recurseSubmodules=no`, `diff.ignoreSubmodules=all`, `diff.submodule=short` and
  `status.submoduleSummary=false`; status, the diffs, log and show get `--ignore-submodules=all`;
  `git submodule` is refused, and a guard keeps `--recurse-submodules` out of Orchid's source.
  This did not keep every git out (round 4, below): `add`, `stash`, `describe --dirty` and the
  plumbing diffs read none of those settings.
- A remote named by name (`push evil`, `-c remote.zz.url=<clone> push zz`) reached a clone's
  receive-pack unhardened. Every transport from execGit now asks git (`remote get-url`,
  `ls-remote --get-url`, the raw values) for every URL it may reach, the implicit remote
  included: one in an agents' area is refused, and when every URL is local the other side runs
  hardened. (Not pushInsteadOf, which neither of those applies: round 4.) The shell check also refuses a `.git` file or link leading outside the agent's own
  checkout and git folder (the main repository's `.git`, another place's). Restricted mode asks
  git for a place's config keys (`git config --file --no-includes --name-only --list`) rather
  than parsing them. The claim in docs/guide/sandbox.md is narrowed to what holds: the other
  side of a hardened transport still reads a clone's config, and runs nothing from it.

### 6. Round 4 of the PR #283 review (Part of #317, class 2)

**No git Orchid runs with a place as its work tree starts a git in a nested repository.** A place
can hold a nested repository or a submodule (`git init sub`, `git submodule add`), whose git
folder the agent writes. Git that compares a gitlink the index records with the work tree starts
`git status` in it (`is_submodule_modified`), and that child reads the nested repository's own
config: a `filter.<x>.clean`, `diff.external`, a promisor's uploadpack. The snapshot before every
writing tool call ran `git add -A` with the place as its work tree, and its index held the gitlink
from the first snapshot, so the agent's clean filter ran as the daemon, outside the sandbox, on
every Edit. Main had this too.

Checked with git 2.55 against a nested repository and a submodule with a hostile filter, fsmonitor,
diff.external, textconv, hooks and promisor remote:

- `--ignore-submodules=all` stops the child where a subcommand takes it (status, diff, diff-files,
  diff-index, log, show).
- `diff.ignoreSubmodules=all` stops it only where the subcommand reads the diff UI config: status,
  diff, commit. `diff-files`, `diff-index`, `add`, `stash` and `describe --dirty`/`--broken`
  ignore it. `add` sets `override_submodule_config`, so `submodule.<name>.ignore` does not help
  either, and it would not cover an unregistered nested repository.
- No config stops the child's filters: they are named keys of the nested repository's own config.
- A pathspec exclusion does: git skips an excluded path before it compares it.

So, decided:

- **One gate** (`noNestedRepos` in src/git/daemon-git.ts). execGit, spawnGit, agentRepoGit and the
  snapshots' git (bgit runs execGit) all pass through `invocation`, and the gate applies wherever
  the folder git runs in, its `--work-tree` or its `GIT_WORK_TREE` is in an agents' area. There git
  runs only a subcommand of `IN_PLACE` (src/git/safe.ts), each checked; options that ask for a
  submodule's insides (`--recurse-submodules`, `--submodule=`, `--ignore-submodules` other than
  `all`) and `describe --dirty`/`--broken` are refused; and `GIT_NO_LAZY_FETCH=1` is set.
- **`add` leaves out every gitlink.** The gate reads the index git would use (`ls-files --stage`,
  which compares nothing) and adds `:(exclude,literal)<path>` for each gitlink. `--patch`,
  `--interactive`, `--edit` and `--pathspec-from-file` are refused (the exclusions could not be added).
- **Snapshots skip nested repositories.** `ls-files --others` lists one as `dir/`; the snapshot
  leaves it out, so no new gitlink enters a snapshot index. A gitlink an older index already holds
  is kept as recorded and never compared again. Git stored only a gitlink before, never the files.
- **The guard** (test/git/nested-repos.test.ts) reads every subcommand Orchid's source puts first in
  an argument list. Each one in IN_PLACE runs in the hostile place in the forms Orchid uses, and
  every other is refused there; IN_PLACE must list a checked form for each of its entries. A new
  subcommand in the source is refused in a place until it is checked and listed.
- **pushInsteadOf.** `ls-remote --get-url` applies insteadOf but not pushInsteadOf, and `remote
  get-url` knows no remote set only by `-c`. Rather than model git's longest-prefix rewrite, a push
  whose effective config has any `url.<base>.pushInsteadOf` with a local `<base>` is refused. This
  over-refuses an owner who pushes through a local rewrite, which no remote of the owner's does.
- **Transports.** `protocol.allow=never` with https, http, ssh, git and file allowed by name, in
  the environment only, so HARDENED_FETCH (local only, now naming each transport `never`) keeps its
  stricter values. A remote helper for another scheme is a program a repository's URL could start.
- **Own git folder from records.** The shell check's "own" git folders for a linked worktree come
  from the main repository's worktree records (`adminOf`), no longer from the worktree's `.git`
  file, which the agent can rewrite to name the main `.git`.
- **The owner's cached global values** (#317, class 3) are used again only while the global config,
  every file it includes or names to include, and the place's HEAD (for `onbranch:`) are unchanged.
  #312's stamp-validated cache helper is not on main yet; the cache moves to it when it lands.

### 7. Round 5 of the PR #283 review (Part of #317, class 2)

**The gate judged the process's own folder.** `worksInArea` counted the folder git runs in, and a
call with no `cwd` ran in `process.cwd()`. A hook runs in the worker's place and the orchestrator
in its own, so every snapshot's git (backup.git by GIT_DIR, no work tree but the place it names),
`ensureBackup`'s and `historyCopy`'s init, `saveTips`' fetch, `pruneBackups`' gc and
`checkWorktree` were refused there: backups stopped for good, and the hook told no one. Decided:

- **Only the folder git works in is judged.** That is the named work tree (`--work-tree`,
  GIT_WORK_TREE); else, with a repository named (`--git-dir`, GIT_DIR, `--bare`), the work tree git
  says it has (`rev-parse --is-bare-repository --show-toplevel`, asked only when git runs from an
  area): none for a bare one, so it is not gated; else the folder holding the repository git finds
  from where it runs, which is in an area only if that folder is. (A repository outside the areas
  whose own `core.worktree` names a place is not judged: only the owner or Orchid writes those.)
- **Every git call names its folder.** `cwd` is required by GitOptions and execGit, spawnGit and
  agentRepoGit refuse a call with none or a relative one, so nothing Orchid runs depends on where
  its process is. Snapshots run from the project root; their pathspecs are explicit and
  top-relative (`:(top)`, `:(top,exclude,literal)`, `ls-files --full-name`), and so are the gate's
  gitlink exclusions, read from the whole index. test/git/one-git.test.ts fails on a git in
  daemon-git.ts that names no folder or reads `process.cwd()`.
- **A snapshot that fails is told once.** The cause (git's own last line) is kept in the ledger per
  place (`backup.failing:<place>`), so the supervisor and every hook process share it: the owner
  gets one alert per place and cause (the supervisor's alert, or the hook's `backup.failed` event,
  which chat posts in #alerts), naming the cause and that every delete there asks until a
  snapshot works. One that works clears it. The fallback, every delete asks, stays. (Since
  2026-12-22 they are refused instead: [a decision the owner can see, keep and
  finish](2026-12-22-a-decision-the-owner-can-see-keep-and-finish.md).)
- **No gitlink in a snapshot index.** Before each snapshot, Orchid drops every gitlink from its own
  index of the place (`ls-files --stage`, `update-index --index-info` with mode 0, no work tree:
  nothing is compared). The exclusion of an ignored gitlink made `add` fail; and a gitlink kept
  from an earlier snapshot left a path out for good, even once plain files replaced the nested
  repository. A snapshot whose index names objects a prune removed is made again from the files
  (the index is only a stat cache), and a prune drops every snapshot index but a running restore's
  (after the merge with #312, which dropped them all).
- **Abbreviations.** Git takes any unambiguous prefix of a long option (`--ignore-sub=none`,
  `describe --dirt`), so in a place a word that is a shorter prefix of an option the checks name
  (the submodule options, `--dirty`, `--broken`, add's `--patch`, `--interactive`, `--edit`,
  `--pathspec-from-file`, `--all`, `--update`, `--no-ignore-removal`) is refused.
- **The owner's cache** reads values again every time, caching nothing, when an include names a
  file Orchid cannot place as git does (`~user/`, `%(prefix)/`).
- A second snapshot in one second (`<stamp>-<n>`) is now the latest; before, `latestSnapshot`
  skipped it.

### 8. Round 7 of the PR #283 review (Part of #317, class 2)

- **A snapshot index is made again only for a missing object** (`invalid object <mode> <id>`,
  `unable to read <id>`, `missing blob|tree <id>`). Any other failure, such as a file git cannot
  read, comes back the same, and rehashing the whole place on every command would not mend it.
- **Snapshot alerts have a cooldown of one hour per place and cause**
  (`SNAPSHOT_ALERT_COOLDOWN_MS`). The ledger keeps when each cause was told for a place
  (`backup.told:<place>`). A snapshot that works still clears the current cause, but the same
  cause failing again within the hour is not told again, so a failure that comes and goes alerts
  at most once an hour. A new cause is told at once, and every cause at least once per hour it
  keeps happening in.
- **On Windows a folder git runs in is a full path**: a drive and its root (`C:\`) or a UNC share
  (`\\server\share`). `\foo` (the current drive's) and `C:foo` (that drive's current folder) are
  refused, though `path.win32.isAbsolute` takes the first.
- **An include's `~\` is the home folder on Windows** (`includedFile`). Upstream git expands only
  `~/` and fails on `~\`; listing one file more for the owner's cache can only make Orchid read
  the values again sooner.
- **The gitlink read is cached** like the index's tree (`gitlinkFree`, against the index file's
  stamp), so after the merge with #312 an unchanged place is still one git (ls-files). The one
  judged command after a write-tree rewrote an index reads it once more.
- **`core.worktree` is not read** by the gate when git runs outside the areas, for a repository
  found or named there: those are repositories agents cannot write (the project's own, backup.git,
  the mirrors). The OS sandbox write-denies their config, and in restricted mode Orchid's checks
  refuse every write outside an agent's own place. Found from inside an area, git is judged as working there.

## Not decided here

A local push into a bare repository an agent made (`git push ./plant`) still runs that
repository's receive hooks, as the agent. That is the agent's own code under its own rights;
on native Windows nothing confines it until #106. Tracked in #306.

## Cost

The owner's global ssh and signing settings, includes and all, are read again when any of their
files, or the place's HEAD, changes: a few `stat` calls per git Orchid runs, and a second
`git config` read when they change. A file changed twice within the clock's resolution with the
same size can be missed until the next change. Orchid's status and diffs show a submodule only as its recorded
commit, never its work tree's changes. Snapshots leave nested repositories out. Git in a place
runs only the checked subcommands; `add` there costs one more `ls-files --stage`, and a snapshot
one more `ls-files --stage` of its own index. Git that names a repository and runs from a place
costs one `rev-parse`.
Textconv and external diffs never show in Orchid's diffs. The owner's global `core.askPass` is not
used (`GIT_ASKPASS` is).

An owner whose repository config (not global) turns on commit signing gets unsigned commits from
Orchid's git. An agent cannot run git inside a bare mirror beside the project (`--git-dir` to it is
refused, and git does not discover it); pushing to it and fetching from it still work.
