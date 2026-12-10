---
description: Read before changing where a worker's TMPDIR goes (src/authority/worker-tmp.ts), the per-user orchid-tmp-<uid> folders, or how a sandbox that did not start is noticed (sandboxFailureOf in src/supervisor/sdk.ts, the sandbox_failed event). A worker's TMPDIR always leaves room for the sockets Claude Code's sandbox makes in it.
topic: worker temp folder TMPDIR bridge sockets socket path length deep project spaces sandbox failed to initialize orchid-tmp
areas: src/authority/worker-tmp.ts, src/authority/sandbox.ts, src/supervisor/workers.ts, src/supervisor/sdk.ts, src/supervisor/sandboxing.ts
status: active
---
# 2026-12-10: A worker's temp folder always fits the sandbox's sockets

Issue #498. In the owner's run on Linux, every Bash call of both workers failed with "Sandbox is
required but failed to initialize: Failed to create bridge sockets after 5 attempts"; the
orchestrator's worked. The orchestrator guessed the project path was too long and asked the
owner to move the project. That was close, but the folder at fault was one Orchid chooses.

**Cause.** Claude Code's sandbox (sandbox-runtime 0.0.83, initializeLinuxNetworkBridge) makes its
network bridge sockets in its own TMPDIR, as `claude-http-<16 hex>.sock` and
`claude-socks-<16 hex>.sock`, then waits for them to exist. Orchid set a worker's TMPDIR to
`<project>-worktrees/.agent-cache/<agent>/tmp`: 97 bytes for the owner's project, so a bridge
socket path was 131 bytes. Linux's sun_path holds 108. socat bound a cut-short name (the owner's
worker temp folder still held a socket called `claude-htt`), the runtime never saw the socket it
waited for, and after five tries it gave up. Reproduced with the runtime's own function: it works
with a 74-byte TMPDIR and fails from 75, with or without spaces. Spaces play no part. The
orchestrator's TMPDIR was the daemon's (`/tmp`), so it worked.

**Class** (#317 class 4): a path Orchid chooses must fit every limit of what is put in it. #304
fixed the daemon's own sockets. The worker's TMPDIR, where Claude Code puts sockets, was left out.

**Decision.**
- `workerTmpDir` keeps the temp folder in the agent cache while `<tmp>/claude-socks-<16 hex>.sock`
  fits the host's limit, as before. Else it goes in `orchid-tmp-<uid>/<project hash>/<agent>` in
  the daemon's temp folder, then /tmp, with a hashed name for an agent whose id doesn't fit (the
  same order as #304's socket folders). Windows keeps the cache, since it has no bridge sockets.
- The per-user folder and the project's folder are 0700 and checked before each use with the check
  #304's socket folders use (`privateFolderProblem`). The worker's folder is made empty at each
  start, which replaces a link without following it, and removed when its session ends (its
  project's folder too, once empty), or when its start is refused after it was made.
- Isolation is unchanged or stronger. Every session's plan hides the per-user roots, and a worker
  gets back only its own folder. The orchestrator writes none of them (before, it could write
  workers' temp folders in the agent cache). A worker whose `extraWrite` covers the temp folder
  still writes no other worker's folder: a root that doesn't hold its own is denied whole, and in
  the one that does, each other worker's folder is denied as found when its plan is made (a deny on
  that root would make its own read-only too). On Linux the read deny also hides folders made
  later. On macOS, a folder another worker makes later in that root can be written by a worker
  whose `extraWrite` holds the root. Only that case is left open. The roots are made before any session's plan, so a deny
  never leaves a bubblewrap placeholder where a worker then starts (#392).
- Noticing it: the SDK adapter turns the first tool result that *is* Claude Code's "Sandbox is
  required but failed to initialize" error (anchored at its start; a command's output that quotes
  it starts "Exit code N") into one `sandbox_failed` event. A worker ends as failed, with
  `worker.sandbox_failed` recorded once (with its agent, session and task).
- Not a failed attempt: an end with that event (`endedByEnvironment`, src/streams/heal.ts) isn't
  counted by `failedAttempts`, and `healAfterFailure` starts no fresh agent for it, because
  another would hit the same cause. Its task waits paused. The orchestrator is told the cause
  directly (`WorkerEnd.cause`). #500 builds its hold and resume on this. The cause and the fix (`orchid doctor` for socat and
  bubblewrap, or a bug report when Orchid's own folder is too long) go to the orchestrator. Before,
  the worker went on and finished "done" while blocked. The orchestrator's own case is told to the
  owner as one alert. A preflight was not chosen: Orchid can't run a command in Claude Code's
  sandbox before the session starts, and the first tool result already says it all.

**Guards.** `test/authority/worker-tmp.test.ts` checks the limits on Linux, macOS and FreeBSD for
deep projects with spaces. It also reads sandbox-runtime's source, so a socket renamed or added in
TMPDIR fails it, and it checks the folder checks and the plan's hides. A real sandbox test in
`test/supervisor/workers-sandbox.test.ts` starts a worker of a deep project with spaces, starts
sandbox-runtime with the worker's TMPDIR, and runs `git status` in its place. It fails with the
old folder. `test/supervisor/sandbox-failed.test.ts` checks the event and the messages.

Tests use a root of their own run (`/tmp/orchid-wt-XXXXXX`, test/global-setup.ts,
`useWorkerTmpRootForTests` in src/authority/worker-tmp-root.ts), never the machine's `orchid-tmp-<uid>`.

Checked: sandbox-runtime 0.0.83 in node_modules (linux-sandbox-utils.js, mux-proxy.js,
linux-violation-monitor.js), and the names `claude-http-` and `claude-socks-` in the installed
Claude Code 2.1.341.
