---
description: The daemon starts every program by an absolute path from one resolver, never runs the receive side or hooks of a repository an agent can write (unused transport subcommands refused, loopback hosts judged local, only the URLs an operation uses judged), and writes into places agents can write only through one helper that never follows a link (#341, #306, #237, #201, #333, #273; part of #317, class 2).
topic: program path PATH lookup working folder Windows git.exe planted resolver programPath receive-pack hooks send-pack fetch-pack archive remote update loopback localhost 127.0.0.1 pushurl url .git suffix credential token --repo --upload-pack symlink link write no-follow writeProtected owner files copy rename race TOCTOU lone CR fileLine gitlink blind review
status: active
areas: src/fs, src/git, src/authority, src/forge, src/update, src/supervisor, src/streams, src/text
---
# 2026-12-09: The daemon never acts through what agents control

## The class

Part of #317, class 2: the daemon runs programs or writes files in places an agent can write,
so content an agent controls steers the daemon. Six reports are one class seen from different
sides:

- **Programs found by name (#237).** Node starts a program named without a path by looking it
  up. On Windows libuv looks in the child's working folder before PATH, and Orchid starts `git`,
  `gh` and `claude` by name with an agent's worktree as the working folder. A `git.exe` an agent
  leaves there runs as the daemon. Windows has no agent sandbox, so nothing else stops it.
- **The receive side of an agent's repository (#306, #341 items 1 to 3).** A push into a local
  repository runs that repository's receive hooks and `receive.*` config as the daemon. #283
  hardened the other side of `fetch`, `pull`, `clone`, `ls-remote` and `push`, but `send-pack`,
  `fetch-pack`, `archive --remote` and `remote update` still ran it plain. A path that does not
  exist was skipped by the area check, though git also opens `<p>.git` and `<p>/.git`. A
  loopback host (`ssh://localhost/...`) was judged remote and run plain, though its other side
  runs on this machine.
- **The credential's remote (#201, #341 item 4).** The narrow token went to the first word that
  did not start with a dash, so `fetch --depth 1 origin` asked about `1` and
  `push --repo=x origin` about `origin`.
- **Writes through links (#333, #273).** The owner-started writes of protected files used
  `writeFileSync`, which writes through a link at the name. The owner-file copy into a place
  checked its folders, then wrote and renamed by path, so a folder swapped for a link in between
  sends the write outside the place.

Fixing each report on its own would leave the next variant open: one more program started by
name, one more transport subcommand, one more write. So the fix is three foundations, each with
a guard test that fails when new code goes around it.

## Decided

### 1. One program resolver

`programPath` (src/fs/program.ts) turns a program's name into an absolute path. It looks only
in PATH's absolute folders, read from Orchid's own environment, never a command's. It never
looks in the working folder, and it skips empty and relative PATH entries, since both mean the
working folder. On Windows it tries the name as given when it has an extension, then `.com`
and `.exe`, which are the forms libuv starts without a shell. An absolute name is kept as it
is. A name with a folder in it that is not absolute is refused, because it would be found from
the working folder. A program that is not found throws an `ENOENT` error, as spawning it would.
Lookups are cached per PATH, and a cached file is checked again before it is used.

Every program Orchid starts goes through it, or through one of the other absolute forms:
`windowsProgram` for Windows' own tools, `posixShell()` for the shell, `process.execPath` for
node, and literal absolute paths. That covers `spawnGit`, `execGit`, `agentRepoGit` and every
other git in daemon-git.ts, including the other side's command of a hardened transport, which
names git by its absolute path too. It also covers `realShell`, the forge CLI runner, the
browser opener, the claude CLI (version, login, `findClaude`, the SDK's executable) and the
measured arm. `taskkill` is now `windowsProgram`.

Guard: test/fs/program-guard.test.ts reads every child_process call in src. Its first argument
must be one of the absolute forms above, or a variable listed there with the reason it holds an
absolute path. A string literal that is not an absolute path fails.

### 2. The daemon never runs the other side of an agent-writable repository plainly

- `send-pack`, `fetch-pack`, `archive --remote` and `remote update` are refused outright.
  Orchid has no call site for them, and each runs the other side in a repository that a word
  or a remote names.
- The area check runs on every local path whether it exists or not, with git's suffix forms
  (`<p>`, `<p>/.git`, `<p>.git`, `<p>.git/.git`). A relative word is a path when it or its
  `.git` form exists.
- `judgeUrl` judges a host on this machine as local: `localhost` and `*.localhost`, this
  machine's own name, loopback and unspecified addresses (127/8 in every form `inet_aton`
  reads, `::1`, `::`, IPv4-mapped forms), and the addresses of this machine's interfaces. A
  local URL that uses a network transport is then refused, because the hardened other side is a
  program on this machine's command line, which a git daemon or web server would not run. A
  name that DNS or the hosts file maps to this machine is not caught: Orchid would need a lookup
  to see it. Only restricted mode lets an agent set such a URL.
- Only the URLs the operation uses are judged. A fetch is judged by the remote's `url` and its
  insteadOf rewrite. A push is judged by its `pushurl`, or by `url` when it has none, with its
  rewrite. Before this, a remote that fetches from a local mirror and pushes to GitHub was
  refused both ways.
- A push or fetch whose own arguments name `--receive-pack`, `--upload-pack` or `--exec` is
  refused: the hardened one must be the only one.

Tests plant `pre-receive`, `update`, `post-receive` and `post-update` hooks and `receive.*`
config in a bare repository that is not in an area, then push into it through execGit and
spawnGit. Nothing runs. The `.git` suffix lookup into an area is refused, and so are the four
subcommands and a loopback URL.

### 3. The forge token goes only to the remote git will use

`gitCredentialEnv` reads the subcommand's options as git does (src/authority/git-args.ts), so
an option's value is never taken for the remote. When the arguments name `--repo`,
`--upload-pack` or `--receive-pack`, git gets no token at all. `isGitHubHttps` refuses a `\` or
a `%` in the authority, which other URL readers take as github.com.

### 4. One write helper that never follows a link

`src/fs/daemon-write.ts` is the one way the daemon writes where an agent could have put a link:
an agent's place, the protected files, and a place's `.git/info/exclude`.

- `safeFolder(dir, root)` walks from `root` down with lstat. It makes a missing folder one level
  at a time and refuses a link or a file on the way.
- `replaceFile(file, write, root)` checks the folder, then writes a new temporary file beside
  the name with `O_CREAT | O_EXCL | O_NOFOLLOW`. It checks the folder again right before the
  rename, then renames over the name. A link at the name loses its name, and what it pointed at
  is never touched. It returns the link it replaced, so the caller can tell the owner.

`writeProtected` (the init, adopt, wizard, attribution and skills writes), `restoreFile`,
`removeProtected`, the owner-file copy, the exclude lines and the orchestrator place's empty
`CLAUDE.md` and `.mcp.json` all use it. When writeProtected replaces a link, it tells the owner
once, on stderr, which names the link and says its target was not touched. A refused
`removeProtected` now says "did not touch X".

**The race that stays (#333 item 2, #273).** Node has no `openat` or `renameat`, so a path is
looked up again at each call, and an agent could swap a folder for a link between the last
check and the rename. The helper narrows the window by checking the folder again (lstat, then
realpath inside `root`) right before the rename. The rename only moves the new file inside the
folder it was made in, and that file was created with `O_EXCL | O_NOFOLLOW`. So the worst a
won race does is put the owner's own file, or the place's exclude list, under its fixed name
in the folder the link leads to. Agents that run while the daemon writes are on Linux,
confined by bubblewrap, which ends a session's processes with it. On macOS a leftover
background process could still try. The test swaps the folder between the check and the rename
through the helper's test hook and shows nothing is written outside the place.

Guard: test/fs/daemon-write-guard.test.ts. In the modules that write where agents can (the
helper's users), no write uses an fs call that follows a link: `writeFileSync` to a path,
`appendFileSync`, `copyFileSync`, `cpSync`, `createWriteStream`, or `mkdirSync` with
`recursive`. Only the helper opens files to write, and it names `O_NOFOLLOW` on each open.
Every module that calls `writeProtected` is listed, so a new caller is seen.

### 5. Two readers made to agree (#341 item 5 and its comments)

- `fileLines` replaces `fileLine`: a `+` line of a diff is split as `LINE_BREAK` reads the file,
  so a lone CR (an old Mac file) breaks the line in `orchid check` as it does in the edit hook.
- The blind reviewer's file list uses `changedFiles` (diff-tree), so it shows a submodule link
  bump.
- The gate-read guard now finds porcelain `show` and `log -p` as well as `diff`, in all of src.
  A use outside the deciders is allowed only when it is listed with a reason.

## Not decided here

- Windows CI proof of #237 with a planted `git.exe`. The test plants an executable named `git`
  in the working folder and a relative PATH entry on every OS, and checks that the resolver
  never picks it. The guard is what keeps the class closed.
- Hosts that only DNS maps to this machine (above).
