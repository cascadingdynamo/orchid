---
description: Read before changing where Orchid's private files live, how they are made private, or how an environment variable picks their folder.
topic: private files folder XDG_CONFIG_HOME ORCHID_ENV_FILE running-dir icacls dashboard link secrets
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
- **The folder of `ORCHID_ENV_FILE` is denied too**, not only the file. The file is written under
  a temporary name in that folder, and the folder is made 0700, so Orchid already treats it as
  private. Denying more costs nothing. Restricting the variable to inside Orchid's folder was the
  alternative, but tests and owners use it to point at a separate folder.
- **Windows: private before written.** The temp file is created empty, restricted with `icacls`,
  and only then written. `icacls` grants the owner first and removes inheritance second, as two
  calls: if the second fails, the owner still has access. A folder this call made is removed on any
  failure, so the next write makes it and restricts it again; before, a half-restricted folder was
  never retried. Without a SID from `whoami /user` the write fails: `%USERNAME%` without its domain
  can name another account.
- **Windows: the browser opens through `explorer.exe`**, not `cmd /c start`, which reads a `&`
  in the path (a profile folder such as `A&B`) as a second command.

**Not changed.** `ORCHID_ACCOUNT_DB` and `ORCHID_JOBS_DB` are still read as given. The deny side
resolves them with `path.resolve` in the process that both opens them and makes the sandbox plan.
