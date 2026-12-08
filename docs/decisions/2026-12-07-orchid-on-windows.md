---
description: On Windows a folder has one spelling (the OS's own, through real()), project commands and agents' command lines are POSIX shell run by Git for Windows' bash, repository paths use /, Orchid's git takes core.autocrlf and a few other settings from the system config as data and line endings change no protected setting; tests close their databases before removing a folder.
topic: windows paths shell line endings
status: active
areas: src/authority, src/shell, src/jobs, src/git, src/supervisor, src/maintenance, src/release, test
---
# 2026-12-07: Orchid on Windows

Issue #16. The first CI run on windows-latest failed 368 of 1140 tests, by a few causes, each
fixed once in shared code (the class table is on the issue).

## Decision

1. **One spelling per folder.** Windows names one folder several ways: an 8.3 short name (TEMP
   is often `C:\Users\RUNNER~1`), the long name git reports, any case, `/` or `\`. `real()`
   (src/authority/real-path.ts), the one resolver for where a path leads, ends with the OS's
   own spelling of the part that exists (`realpathSync.native`, which also maps a subst drive to
   its folder). The part not made yet keeps the case it was given, so every rule compares paths
   through one key, `pathKey()` (lower case on macOS and Windows, and on Windows without trailing
   dots and spaces); a name not made yet that ends in a dot or space is refused. Every other realpath in src is
   the native one, and "same place" is one function, `samePlace`. git's own path output
   (`--show-toplevel`) goes through the resolver before it is compared or shown.
2. **Command lines are POSIX shell on every OS.** `orchid run` joins its words with sh quoting,
   and agents write commands in Claude Code's Bash tool, which on Windows is Git for Windows'
   bash. So project commands (`orchid run`, health metric commands, release checks) run in
   `posixShell()` (src/shell/posix.ts): /bin/sh, or Git's bash.exe, found where Claude Code
   looks (`CLAUDE_CODE_GIT_BASH_PATH`), beside git.exe on PATH, or in Git's install folders
   (Program Files\Git, %LOCALAPPDATA%\Programs\Git); never a bare `bash`, which on Windows
   can be WSL's. All are read from Orchid's own environment only, never the command's env (which
   an agent can set), so an agent never picks the bash Orchid runs (#180). cmd.exe (what `shell: true` picks) reads quotes and `&&` differently. The
   `.orchid/bin/orchid` shim is written on Windows too, since that bash runs it by its `#!` line.
3. **The shell checks read paths as Git Bash writes them.** bash reads an unquoted `\` as an
   escape, so the checks keep doing so; on Windows `/c/Users/x` is `C:\Users\x` (what bash's
   `pwd` prints) and `/` separates like `\` (`windowsPath`). Tests write Windows paths into
   command lines as `C:/Users/...` (`bashPath` in test/helpers.ts), as an agent must.
4. **Repository paths use `/`.** A path inside a repository (adopt's drafts, init's report,
   protected writes in the ledger, a task's area) is `repoRelative()`: git pathspecs, globs,
   doc-map entries and PR bodies all use `/`.
5. **Line endings.** Git for Windows installs with `core.autocrlf=true` in its system config.
   Orchid's git skipped the system config everywhere, so on Windows every CRLF file in the
   owner's checkout read as modified (a clean main looked dirty to `orchid update` and the
   post-merge sync). Orchid's git still skips the system config on every OS: a per-user install
   (scoop, the user-only installer) keeps it where agents can write, and it could name filters,
   aliases or credential helpers (#180). On Windows the settings it was needed for are read from
   it once, as data, and passed on: the line-ending keys, `core.longpaths`, `http.sslBackend`, and
   the install's own credential helper by name (`manager`, `wincred`); a key the owner's global
   config sets is left to it. The protected-file watch reads `.claude/settings*.json` with LF, as
   git stores them. Orchid's own repository checks out LF everywhere (.gitattributes).
6. **Tests.** Windows will not delete an open file: every database a test opens is tracked
   (test/setup-env.ts, test/open-databases.ts) and closed before its temp folder is removed.
   Tests start the CLI through node and tsx's entry (`node_modules/.bin/tsx` is a .cmd file).
   The test budget is 60 s on Windows (15 s elsewhere): process starts are several times
   slower there, and a hang still times out. The agent-socket test checks the named pipe on
   Windows, where a socket file and its folder mode do not exist.

## Not decided here

Making the Windows CI jobs blocking (phase F), and running Orchid's sandbox on Windows (it needs
WSL2; docs/guide/sandbox.md#platforms).
