---
description: Read before changing where Orchid's private files live, how they are made private, or how an environment variable picks their folder.
topic: private files folder XDG_CONFIG_HOME ORCHID_ENV_FILE running-dir icacls whoami explorer SystemRoot dashboard link secrets denyWrite dedicated folder
status: active
areas: setup, authority, dashboard
---
# 2026-12-08: Private files: one folder for both sides, private before written

Issue #188 collected seven gaps from the review of the dashboard's one-time link. Each one let a
private file land, even briefly, somewhere the agents' sandbox did not deny, or left a folder in a
bad state.

**Decisions.**

- **The running Orchid records its folder.** `orchid supervise` writes the private folder it uses
  (and its sandbox denies) to `~/.config/orchid/running-dir` before it starts anything. That path
  does not depend on the environment, and every deny list holds `~/.config/orchid` whatever the
  environment says. The owner's `orchid dashboard` commands (`--open`, `on`, `off`, `key`, the
  status line) and the doctor's dashboard line use the recorded folder (`ownerUserDir`). So a shell
  with another `XDG_CONFIG_HOME` reaches the link the dashboard wrote, and its request file and
  forwarding page go where the sandbox denies. `orchid doctor` warns when this shell's folder
  differs from the recorded one, because `orchid setup` there would save secrets the running Orchid
  neither reads nor denies. Other options: the deny side could read a list of every folder ever
  written. We rejected that because it changes the deny side for every caller and does nothing for
  a session that is already running.
- **Relative folders from the environment are ignored** (`XDG_CONFIG_HOME`, `XDG_STATE_HOME`,
  `XDG_DATA_HOME`, `APPDATA`, `LOCALAPPDATA` and `ORCHID_ENV_FILE`). The XDG spec says to ignore
  them. A relative path also resolves against each process's own working folder, so the writer and
  the deny side would pick different places. One helper (`envDir`) applies the rule everywhere.
- **The record is trusted only when it is yours alone** (amended after the #303 review). An agent
  that could write `running-dir` would point the owner's `orchid dashboard key` at a folder it
  reads. So Orchid's private folders (every `orchidPrivateDirs` entry, the recorded folder and the
  secrets file) are in `writeDeniedPaths`: the sandbox's denyWrite, which wins over the owner's
  `extraWrite` (`~/.config` included), and the Write/Edit and Bash name checks. And the reader
  (`readRunningRecord`) uses the record only when it is not a symlink, is owned by you and has
  `mode & 0o077 === 0`, and names an absolute folder called `orchid` that passes the same checks
  (owner and mode are skipped on Windows, where ACLs do that job). The record is JSON with the
  folder, the pid and its start token, as `.orchid/supervisor.json` has (src/authority/supervised.ts):
  a record whose Orchid is gone is ignored, a clean stop removes it (only the Orchid that wrote it
  does), and `orchid doctor` says when it is stale or not trusted. Anything else falls back to the
  shell's own folder.
- **The folder of `ORCHID_ENV_FILE` is denied only when it is the file's own** (amended after the
  #303 review; first it was always denied). `ORCHID_ENV_FILE=~/orchid.env` denied all of home, the
  project with it. A folder is the file's own (`dedicatedFolder`) when it is not `/`, not home or
  a folder above it, holds neither the project, its worktrees and checks, the temp folder nor any
  allowWrite entry, and, when it exists, is a real folder of yours (so not `/etc`). Then the
  folder is denied and made 0700 as before. In any other folder only the file and its temp copy
  are denied, the folder is never chmodded, and `orchid doctor` warns. The temp copy there has
  one fixed name, `.<name>.orchid-tmp`, rather than a random one: the sandbox cannot deny a
  pattern. Claude Code's sandbox on Linux expands a glob once, at the session's start, and skips
  one in denyWrite (checked in the bundled Claude Code's messages, 2026-12-08), so a random name
  made later would be open. A leftover copy is removed (a link itself, never its target) and the
  exclusive open still refuses anything planted since. `orchidEnvFile` returns the path normalised
  (`path.resolve`) so the writer and the deny side spell it the same. Restricting the variable to
  inside Orchid's folder was the alternative, but tests and owners use it to point at a separate
  folder.
- **Windows: private before written.** The temp file is created empty, restricted with `icacls`,
  and only then written. `icacls` grants the owner first and removes inheritance second, as two
  calls: if the second fails, the owner still has access. A folder this call made is removed on any
  failure, so the next write makes it and restricts it again; before, a half-restricted folder was
  never retried. Without a SID from `whoami /user` the write fails: `%USERNAME%` without its domain
  can name another account.
- **Windows: the browser opens through `explorer.exe`**, not `cmd /c start`, which reads a `&`
  in the path (a profile folder such as `A&B`) as a second command.
- **Windows' own programs by absolute path** (#303 review): `whoami`, `icacls` and `explorer.exe`
  run from `%SystemRoot%` (Orchid's own environment, absolute drive paths only, else
  `C:\Windows`) through one helper, `windowsProgram` in src/shell/system-program.ts. A bare name
  is looked for in the working folder first (#237). `explorer.exe` sits in the Windows folder
  itself, not System32. #237's general resolver for git, gh and claude is still open; this helper
  covers only programs that ship with Windows.

**Not changed.** `ORCHID_ACCOUNT_DB` and `ORCHID_JOBS_DB` are still read as given. The deny side
resolves them with `path.resolve` in the process that both opens them and makes the sandbox plan.
