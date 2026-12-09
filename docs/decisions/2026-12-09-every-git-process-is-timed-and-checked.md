---
description: Every git process Orchid starts begins in src/git/process.ts, with a time budget and SIGKILL at its end, and every failure comes back typed (Checked, with a kind); git through a Shell goes through shellGit, so release, update and setup never read a failed run as "no tag" or "no commits" (#364, #375; #317 class 5).
topic: git timeout budget SIGKILL process group process tree taskkill orphan FIFO hang HEAD config include runner process gitProcess runGit shellGit Shell release describe update setup doctor helper read owner global config Checked FailureKind GitRefusal
status: active
areas: src/git, src/update, src/release, src/cli, src/setup, src/daemon.ts, src/fs, src/backup
---
# 2026-12-09: Every git process is timed and checked

## The class

#317 class 5: a rule written in one path only. #359 made gate reads checked and timed
(`src/git/gate-read.ts`), but other git paths were not:

- **Git through the Shell interface (#364)** returned raw exit codes. `release.ts` read a failed
  `describe` as "no tag", so the versioning check reported fewer problems; `orchid release` read a
  failed `log` as "every done task" for its notes; `update.ts`, setup and the doctor read failures
  the same way.
- **The git layer's helper reads (#375)** ran with no timeout: the owner's global config (`config
  --global --includes`), the remotes and URLs a transport reaches, and the work-tree lookup. A FIFO
  where git expects `HEAD` or a config file makes git block in `open()` forever, so those helpers
  hung before gate-read's timed call started. An agent can make that FIFO in its own place.

## Decided

1. **One place starts git processes.** `src/git/process.ts` is the only module that starts a git
   process (`gitProcess`, `gitProcessOut`), and only `src/git/daemon-git.ts` calls it, after
   hardening the invocation. Each process gets a budget: the caller's own (`timeout`), else the
   default (5 minutes; 1 minute for a helper read Orchid makes before the git it was asked for). A
   budget of 0 is never passed to node, which reads it as "wait forever". The stop is SIGKILL. A
   git started while this process holds a ledger write transaction is refused (#372's
   `inWriteTransaction`), so no git can hold the write lock while it hangs.
2. **Failures are typed.** `failureOf` names how a run failed (missing, timeout, signal, too-big,
   refused, no-repo, lock, error) with its own advice. `runGit` in daemon-git.ts is the checked
   form for any caller: `{ ok: true, out, status }`, or `{ ok: false, why, fix, kind }`, with
   answer exits named by the caller and taken only when git said nothing else. gate-read's reads
   go through it.
3. **A helper read that fails stops the git that needed it.** A failed read of the remotes a
   transport reaches, or of a remote's URL, throws a `GitRefusal` with the failure's kind, never
   "no remotes". The owner's global config, unreadable both where git works and with no location,
   stops Orchid's git with git's reason, never "the owner set nothing".
4. **Git through a Shell is checked.** `shellGit(shell, args, cwd, { answers, quiet })` is the one
   way a Shell runs git. The real shell hands each exit back as it is, plus a typed failure when
   git had none (a timeout, a refusal). Release (`describe`'s "No names found" is the only "no
   tag"), the release PR path, release trees, update, setup, the doctor and the daemon's
   idle trigger use it.
5. **Files git keeps in an agent's place are read without waiting.** HEAD and `.git` files of a
   place are read with O_NONBLOCK and only as regular files (`src/fs/regular-file.ts`), so a FIFO
   there can't block Orchid's own process either.
6. **A stopped git takes what it started with it.** node's timeout kills git alone. What git
   started (a shell for an alias, hook or filter, a remote helper, ssh, Git for Windows' launcher's
   real git) kept running, so an orphan kept working in a repository Orchid had given up on and
   held the folder as its cwd, which Windows then refused to remove (found by the Windows CI run
   of the timeout test). Now, when node stops a git (its budget, or too much output), the runner
   stops the rest too and answers only once it is gone, waiting at most 5 seconds
   (`src/shell/process-tree.ts`):
   - POSIX, when Orchid has no controlling terminal (the daemon under systemd, CI,
     anything started outside a terminal; piping Orchid's output doesn't change it):
     git runs in its own process group (`detached`, which spawnSync honours), and the group is
     sent SIGKILL. Whether there is a terminal is decided the way ssh decides it: whether
     `/dev/tty` opens. It is worked out once per process (`ownGroup` in process-tree.ts).
   - POSIX in a terminal (`orchid release`'s fetch and push, `orchid update`'s ls-remote and fetch,
     run by the owner): git stays in Orchid's own process group and session. node's `detached`
     calls setsid(), which takes the terminal away from git: ssh could then not ask for a key's
     passphrase or confirm an unknown host key (it fails closed), and Ctrl-C or a closed terminal
     would not reach git. spawnSync blocks Orchid's JavaScript, so its own signal handlers can't
     pass them on, and a git left hanging after Orchid died would have no budget at all. The trade
     is explicit: in a terminal, a git stopped at its budget may leave what it started running
     (the owner is there to see it and press Ctrl-C; the failure says "what it started may still be
     running (Orchid runs in a terminal, so it stops only git)"), and it is never sent a group kill, since
     there is no group of its own and `-pid` could name another's. Rejected: a plain setpgid (node
     doesn't offer it, and a background group can't read the terminal: SIGTTIN); walking /proc or
     `pgrep -P` after the kill (spawnSync has already reaped git, and its children are reparented);
     marking git's environment and scanning /proc for it (Linux only).
   - Windows has no process groups, and a dead parent's children keep its id as their parent. The
     runner lists processes through Windows PowerShell (CIM) and takes the killed git's children
     started while it ran, and theirs. A child must start after git did (with 100 ms of slack for
     the two clocks) and no later than git's end, with no slack there: one started after git died
     is a reused id's. They are stopped with `taskkill /F` by id only. `/T` is not used, since it
     walks children by parent id with no start-time check, so a reused id's children (another
     program's) would go too. The list is read once more after the kill, for any child started
     in between. Both programs are run by their absolute paths under the system folder. This
     costs a PowerShell start or two (about a second each), only on a stop.
   - What can't be stopped is said, never passed over. If something is still running after the
     5-second wait, or the Windows process list can't be read (an empty list counts as a failed
     one), the timeout's or too-big run's cause says so: "git took longer than 5 min and was
     stopped; 2 processes it started may still be running", or "...; Orchid could not list what
     it started, which may still be running".
   A git that exits by itself is not touched: a child it leaves on purpose (git's own background
   `gc`, which starts its own session) keeps running.

## Guards

- `test/git/git-failure-guard.test.ts`: only process.ts imports a process starter in the git
  layer, only daemon-git.ts imports process.ts's starters, and each start goes through `timed()`
  (its own process group on POSIX with no terminal: `ownGroup()`, decided once per start and used
  for both the start and the stop) and answers through `settled()`, which stops what a git stopped
  for either reason (ETIMEDOUT, ENOBUFS) left and puts what may remain in the cause; process-tree.ts
  decides the mode by `/dev/tty`, sends no group kill to a git in Orchid's group, and runs taskkill
  without `/T`;
  no package outside a short list and no hidden loader (`process.binding`, `require`,
  `Module._load`) is imported; a Shell runs git only in shellGit, and any other program it runs
  from a variable is listed with why it isn't git; no checked result's failure becomes `""`, `[]`
  or an empty Set or Map except where listed with why; a spawn result whose non-zero status
  returns empty is a swallow. Each rule has mutation cases.
- `test/git/checked-git.test.ts`: with the mode forced to "no terminal" (`setTerminalForTests`, so
  it holds when the suite itself runs in one), a git stopped at its budget, and one stopped for
  printing too much, leave no child alive. On Linux, a probe (`test/git/terminal-probe.ts`) run
  under util-linux `script` (a new pseudo-terminal) sees git's shell in its own process group,
  able to open the terminal; run under `setsid` (no terminal) it sees git in a group of its own.
  `test/shell/process-tree.test.ts` covers the Windows descendant search: reused ids before git
  started and after it ended, and the second look after the kill.
- `test/git/fifo-hang.test.ts`: with `.git/HEAD` a FIFO, and separately with a FIFO the global
  config includes, every entry point (execGit, spawnGit, runGit, agentRepoGit, the gate reads,
  shellGit, the versioning check, update's plan, the repository root, the worktree list, the owner
  config reads) fails or says it can't tell within its budget. A place whose HEAD is a FIFO is
  read as files without waiting. The probe runs in a child under `timeout`, and each FIFO is
  opened for writing afterwards so no git is left waiting.
