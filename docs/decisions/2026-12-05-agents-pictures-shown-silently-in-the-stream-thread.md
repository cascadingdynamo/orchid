---
description: The pictures agents open to check their work are posted silently in the stream's thread, grouped, deduplicated and capped; replies reach the agent through PreToolUse.
topic: agent pictures in Discord
status: active
areas: src/discord, src/hooks, src/ledger
---
# 2026-12-05: Agents' pictures are shown silently in the stream's thread

Issue #91: agents take and read screenshots to check their own work, and the owner never sees
them. The owner wants to, to see what the agent is working on and to step in with an opinion.

Decided:

- **A new PostToolUse hook** (`orchid hook post-tool-use`, matcher `Read`, in settings.json and the
  plugin) records a picture a stream agent opens with Read. It lives in src/hooks/post-tool-use.ts,
  apart from PreToolUse. The hook only writes the ledger (`image.seen`, a copy in
  `.orchid/images`); the daemon's bot posts it, as with `orchid image`. Agents never talk to
  Discord, and the hook process holds no Discord client.
- **What is shown**: PNG, JPEG, GIF or WebP up to 8 MB (the `orchid image` check), inside the
  agent's own places (its worktree, which for a reviewer or verifier is `<project>-checks/<name>`,
  and its stream's; its real path, so a symlink out is refused), not under a credential folder
  or named like a secret. The main checkout, `.orchid` and anywhere else are never shown.
- **Quiet by design**: Discord's suppress-notifications flag on every post (a new
  `ChatClient.postFilesInThread`, up to 10 files), one post per agent per minute, the same bytes
  once per stream (a sha256 kept in the ledger), at most 20 a stream an hour and then one line
  saying when more show. The rate window is in the ledger, so a restart does not reset it.
- **Replies**: before this, the owner's messages in a stream thread went nowhere. Now a reply to a
  picture goes to the agent that opened it, and any other message to the stream's running agent,
  as an `agent.owner_note` event. The agent's next tool call hands it over as `additionalContext` through
  PreToolUse, which already runs before every tool (handlers.ts only wraps it: `withOwnerNotes`)
  (one transaction, so parallel tool calls never deliver a note twice) and logs
  `agent.owner_note_delivered`, which turns the owner's 👀 into ✅. With no running agent the
  orchestrator gets the message, like the question-card notes. Subagents cannot be messaged
  mid-run any other way.
- **Notes are owner events**: logged under `owner (Discord)`, with the Discord message recorded as
  an applied owner decision, so the daemon's watch reports and drops a note an agent writes into
  the ledger itself, and the hook hands over only notes under that label. A note the agent never
  took (it finished, failed, stalled) goes to the orchestrator when the bot sees the agent stop,
  followed to its answer like any owner message. A thread message without a replied-to picture
  goes to the stream's editor, never to whichever agent happens to be newest.
- **One read**: the picture is opened once (non-blocking, so a named pipe cannot hang the hook),
  its real path taken from the open file (/proc on Linux; elsewhere resolved again and compared by
  device and inode), and the checked bytes are what is hashed and copied. Swapping the file or a
  link after the check changes nothing.
- **Only for pictures**: each picture ending is one PostToolUse handler with an `if` rule such as
  `Read(//**/*.png)`, so Claude Code does not start Node for other reads (`//**` matches any
  absolute path, worktrees beside the project and Windows drives included). Lower case only:
  Claude Code matches `if` without regard to case (checked on 2.1.337), so a `*.PNG` rule would
  start a second hook for the same Read. The seen mark is claimed in one transaction before the
  copy, so even two hooks at once post a picture once. A Claude Code too old
  for `if` runs the hook for every Read, which still works.
- **Retention**: seen-picture marks and post references are dropped after 30 days, daily.
- **`discord.showAgentImages`** (default true) turns it off per project. It is an owner key: an
  agent cannot hide what it looks at.

Checked 2026-12-05 against code.claude.com/docs/en/hooks: PostToolUse fires inside subagents with
`agent_id`, takes the same matchers as PreToolUse, and returns context through
`hookSpecificOutput.additionalContext`, which Claude Code places next to the tool result. The
note is written as a plain statement, since imperative text there can read as prompt injection.

PostToolUse runs for Read of picture files only: look checks save pictures that agents then open
with Read, and a second hook process on every tool call would cost too much. Replies ride on PreToolUse instead, so
they never wait for a Read. A refused call keeps them waiting for the next one.
