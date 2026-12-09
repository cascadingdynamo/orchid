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
   - POSIX: git runs in its own process group (`detached`, which spawnSync honours), and the group
     is sent SIGKILL. Side effects, in a terminal only (the daemon has none): git has no
     controlling terminal, so ssh can't ask for a key's passphrase there (an ssh agent still
     works; Orchid's git already runs with `GIT_TERMINAL_PROMPT=0`), and Ctrl-C stops Orchid but
     not a git it is waiting on, which runs on to its end.
   - Windows has no process groups, and a dead parent's children keep its id as their parent. The
     runner lists processes through Windows PowerShell (CIM), takes the killed git's children started
     while it ran (a reused id never matches) and theirs, and stops them with `taskkill /T /F`. Both
     programs are run by their absolute paths under the system folder. This costs a PowerShell
     start (about a second), only on a stop.
   A git that exits by itself is not touched: a child it leaves on purpose (git's own background
   `gc`, which starts its own session) keeps running.

## Guards

- `test/git/git-failure-guard.test.ts`: only process.ts imports a process starter in the git
  layer, only daemon-git.ts imports process.ts's starters, and each start goes through `timed()`
  (own process group on POSIX) and answers through `settled()`, which stops what a stopped git left;
  no package outside a short list and no hidden loader (`process.binding`, `require`,
  `Module._load`) is imported; a Shell runs git only in shellGit, and any other program it runs
  from a variable is listed with why it isn't git; no checked result's failure becomes `""`, `[]`
  or an empty Set or Map except where listed with why; a spawn result whose non-zero status
  returns empty is a swallow. Each rule has mutation cases.
- `test/git/fifo-hang.test.ts`: with `.git/HEAD` a FIFO, and separately with a FIFO the global
  config includes, every entry point (execGit, spawnGit, runGit, agentRepoGit, the gate reads,
  shellGit, the versioning check, update's plan, the repository root, the worktree list, the owner
  config reads) fails or says it can't tell within its budget. A place whose HEAD is a FIFO is
  read as files without waiting. The probe runs in a child under `timeout`, and each FIFO is
  opened for writing afterwards so no git is left waiting.
