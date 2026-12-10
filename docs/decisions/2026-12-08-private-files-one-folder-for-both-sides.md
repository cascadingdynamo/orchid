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

## Where the files live

- **The running Orchid records its folder** (amended 2026-12-10, #495). `orchid supervise` writes
  the private folder it uses (and its sandbox denies) to `running-dir` in that same folder
  (`runningUserDirRecord`, from `orchidUserDir`) before it starts anything. At first the record
  was always `~/.config/orchid/running-dir`, built from the home folder whatever the environment
  said, so a shell with another `XDG_CONFIG_HOME` could find it. But then two Orchids on one
  machine wrote the same file even with every XDG variable set apart, each replacing the other's
  record, and a failed start left it behind. Now each Orchid keeps its record in its own folder,
  which its sandbox denies (`orchidPrivateDirs`). It never replaces a live Orchid's record: a
  trusted one names this same folder (below), so it already tells the owner's commands all they
  need and is kept as it is. A record whose Orchid is gone, or one not to be trusted (one naming
  another folder, as an older Orchid's could), is replaced. On every stop that reaches supervise's own exit (a clean one, a failed
  start, a signal once its stop handlers are set) supervise removes the record only while it
  still has its pid and start token; a record left by a crash, or by a signal in the first moments
  of a start, names a dead process, so readers ignore it and the next start replaces it. The
  owner's `orchid dashboard` commands (`--open`, `on`, `off`, `key`, the status line) and the
  doctor's dashboard line use the recorded folder (`ownerUserDir`), reading this shell's folder
  and the default `~/.config/orchid` (`runningRecordFiles`) and using the record whose Orchid
  runs; when both do, the default folder's, which is always denied to agents, and `orchid doctor`
  warns that two running Orchids use different private folders (re-review of #499). A record's
  Orchid "runs" when its pid is alive with the recorded start token and, on Linux, the process's
  arguments are `orchid supervise` (`runsSupervise`, from /proc/<pid>/cmdline), so a record
  naming pid 1 or any other live process is not trusted. Elsewhere only the pid and token can be
  checked. So a shell that sets `XDG_CONFIG_HOME` while the service does not (the usual
  mismatch: a shell profile is not a service's environment) still reaches the link the dashboard
  wrote. The other way round it does not, and the guide says to set the same variable in the
  shell; a different `%APPDATA%` has no fallback either. **A record names the folder it is in**
  (review of #499): this shell's folder may be one the running Orchid's sandbox does not deny, so
  a record planted there naming another folder would send the owner's commands to a folder an
  agent reads. Since every Orchid records itself in its own folder, a record never needs to point
  elsewhere, and one that does is not trusted, wherever it is (also in the default folder, which
  is always denied: one rule, and no record an older Orchid left there with another folder is
  followed). The sandbox no longer write-denies another Orchid's non-default folder; it did so
  before only when that Orchid happened to write the shared record last, so it never reliably did. `orchid doctor` warns when this shell's folder differs from
  the recorded one, because `orchid setup` there would save secrets the running Orchid neither
  reads nor denies. Other options: the deny side could read a list of every folder ever written.
  We rejected that because it changes the deny side for every caller and does nothing for a
  session that is already running. Keeping one fixed record file and refusing a second Orchid was
  rejected too: an Orchid isolated by its XDG folders would still write in the owner's home. A
  guard test (test/setup/user-paths-guard.test.ts) fails when a file in src builds
  `.config/orchid` from the home folder outside the resolver.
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
  a record whose Orchid is gone is ignored, every stop removes it (only the Orchid that wrote it
  does), and `orchid doctor` says when it is stale or not trusted. Anything else falls back to the
  shell's own folder.

## The secrets file's folder

- **The folder of `ORCHID_ENV_FILE` is denied only when it holds nothing but Orchid's files**
  (amended twice after the #303 review; first it was always denied). `ORCHID_ENV_FILE=~/orchid.env`
  denied all of home, the project with it. One function decides it, `secretsFolderIsOrchids` in
  src/setup/user-paths.ts, and the deny side (`envFileDenies`), `orchid doctor` (`envFileCheck`) and the
  supervise step that makes the file (below) all call it; before, each had its own version and they
  disagreed (a populated `~/.config` was denied whole by the sandbox but left open by the writer).
  The folder is Orchid's when it is one of Orchid's own folders, or when it holds the secrets file
  and nothing else (or is not there yet), is not `/`, not home or a folder above it, holds neither
  the project, its worktrees and checks, the temp folder nor any allowWrite entry, and is a real
  folder of yours (so not `/etc`). The places are the ones the sandbox plan keeps reachable
  (`agentReach` in src/authority/sandbox.ts), and the doctor and the tool checks pass the same
  list. Only such a folder is denied to agents whole; when Orchid writes the file there it also
  makes the folder 0700. Any other folder, a populated `~/.config` included, is shared: only the
  file is denied, by name, the folder is never chmodded, and `orchid doctor` warns.
  `orchid doctor` also warns when the file is inside an area agents write (the worktrees or checks
  area, the temp folder, an `extraWrite` entry): an agent may rename a folder above it, and on
  Linux the mask by name follows the old path, not the file. `orchidEnvFile` returns the path
  normalised (`path.resolve`) so the writer and the deny side spell it the same. Restricting the
  variable to inside Orchid's folder was the alternative, but tests and owners use it to point at
  a separate folder.
- **The writer chmods only Orchid's folders** (#303 review, round 3). `writeEnvFile` makes a
  folder 0700 only when it is one of `orchidPrivateDirs`, or when the writer itself makes it
  (`writePrivateFile`'s "as-is" folder: one that is there is left as it is). Asking
  `secretsFolderIsOrchids` without the project's places, as it did before, chmodded an owner's
  `extraWrite` folder that held only the file.

## Writing and reading

- **One writer, in place** (#303 review, B3; #317). On Linux the sandbox hides a single file by
  mounting /dev/null over it. The first writer made a temp file and renamed it onto the secrets
  file; a rename replaces the file's directory entry, and the kernel detaches every mount on the
  old entry, in every mount namespace. A background task in a sandbox that was already running
  then read the rotated token. Now every private file (the secrets file, `running-dir`, the
  dashboard's link, request, setting and forwarding page) is written by one function,
  `writePrivateFile` in src/setup/private-file.ts, which rewrites the file in place: it opens the
  file that is there with `O_NOFOLLOW` (Windows: lstat first) and `O_NONBLOCK` (a named pipe there
  is refused at once, not waited on), checks with `fstat` that it is a regular file of yours with
  one name (no hard link), makes it 0600 (icacls on Windows) before writing, writes, and syncs. A file that is not there is made with `O_EXCL`. There is no temp
  file any more, so the fixed `.<name>.orchid-tmp` name and its deny entry are gone. A guard test
  (test/setup/private-file-guard.test.ts) fails when src/ writes, renames, copies, truncates or (since
  round 3) reads a path from one of the helpers that name these files any other way; a real bubblewrap test
  (test/setup/private-file-sandbox.test.ts, skipped where bwrap cannot run) saves the file while
  a sandbox hides it and checks the sandbox still reads nothing.
- **Trade-off: a crash or a read mid-write.** A rename is atomic; an in-place rewrite is not. To
  keep the window small the new body is written over the old one padded with newlines to the old
  length, synced, and only then cut to its own length, so a crash between the two leaves the new
  body and blank lines, which every reader ignores. A crash inside the one write can still leave
  part of the new body over the old, and a reader during that write can see the same: the review
  saw `dashboard.json` read cut off 48 times in 158,000 reads. We accept the crash case: the
  secrets file is written by `orchid setup`, rarely, and the owner can run it again; a rename would
  unhide the file from every running sandbox each time. Readers handle the read case (below).
- **One reader** (#303 review, round 3). Every private file is read by `readPrivateFile` in
  src/setup/private-file.ts: opened with `O_NOFOLLOW` and `O_NONBLOCK` (a named pipe once made
  `readEnvFile` and the forge helper wait forever), checked with `fstat` to be a regular file, and
  read until two reads agree. The guard test covers reads too. A file that is there but still does
  not parse is never taken as "off" or "none": the running dashboard keeps the page it has and
  reads the setting again at its next look; the running-dir record is read again a few times
  before it counts as not Orchid's; `readEnvFile` says what to do when the file is not a regular
  file, rather than reading it as "no secrets", and `orchid doctor` shows that as a failed check.
- **The secrets file is there before any sandbox starts** (#303 review, rounds 3 and 4, B3's
  creation half). On Linux the sandbox runtime fixes its mounts when a sandbox starts. A read-deny
  path that is there is masked (a file by mounting an empty one over it). For a read-deny path
  that is not there, it mounts nothing, so a file made there later is readable in every sandbox
  already running. It makes an empty stand-in only for a write-deny path that is not there inside a
  write area, not for read denies. (Round 3 of the review described a stand-in for read denies
  too; round 4 ran the real runtime, 0.0.83, and found none.) So a secrets file first saved while
  a sandbox ran was readable there. Now `planSandbox` in src/supervisor/sandboxing.ts,
  the only caller of `sandboxPlan`, first calls `prepareSecretsFile` (src/setup/env.ts): when the
  file is not there it is made empty through `writePrivateFile` (with `ifAbsent`, so a file that
  is there is never touched), and its folder is made only when `secretsFolderIsOrchids`, given the
  project's places, says it is Orchid's. Every session start (`prepareSandbox`) and the plan made
  again before each command go through it. Workers run inside the orchestrator's Claude Code
  process and its sandbox, and hooks, `orchid run` and the Docker and SSH hosts start no OS
  sandbox, so this is the one place. A guard test keeps `sandboxPlan` to that one caller; a real
  bubblewrap test starts a sandbox as the runtime does (a mask only on a file that is there) and
  checks that a save after `prepareSecretsFile` stays hidden, and that one without it is read.
- **The rest of that class is #328.** The same mounts miss a denied file that is replaced by a
  rename, and a denied folder or single credential file (`~/.netrc`, `~/.git-credentials`, ...)
  first made after a sandbox started. Orchid's own folders are denied whole and exist before any
  sandbox starts, so the defaults are covered; #328 tracks the rest. Until then, never delete the
  secrets file while Orchid runs (the next one is a new file, unmasked in running sandboxes), and
  clear a value with `orchid setup --clear <name>`, which rewrites the file in place.

## Windows

- **Windows: private before written.** A new file is created empty, restricted with `icacls`,
  and only then written; a file that was there is restricted again before it is rewritten. `icacls` grants the owner first and removes inheritance second, as two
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

## Not changed

`ORCHID_ACCOUNT_DB` and `ORCHID_JOBS_DB` are still read as given. The deny side
resolves them with `path.resolve` in the process that both opens them and makes the sandbox plan.
