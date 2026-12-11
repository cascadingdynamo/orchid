---
description: Why git in an agent's clone ignores the sandbox's placeholder files by name, but only while no real file of that name is there.
topic: sandbox placeholder git status untracked exclude clean tree
areas: src/git/owner-files.ts, src/git/admin.ts, src/git/daemon-git.ts, src/hooks/handlers.ts
status: active
---
# 2026-12-11: The sandbox's placeholders stay out of git status (#601)

Inside Claude Code's Linux sandbox, 21 protected paths that don't exist (`.gitmodules`, `.vscode`, ...) show as
untracked files. Git can't tell them from real ones: it goes by the folder listing, which calls them
plain files.

- Orchid's exclude lines name a path only while nothing real is there: an empty file counts as a
  placeholder, because that is what one looks like outside the sandbox while a command runs.
- The lines are written when a sandboxed session starts (without a sandbox there are no placeholders), and again after a file tool writes one of those
  paths. Shell commands can't make them, so a file tool is the only way one becomes real.
- The daemon's mirror works the same list out for itself on each read, so its clean-tree check and
  the agent's git agree, and an agent can't hide a file by editing its own exclude file.

Not chosen: ignoring the names outright, which would lose a `.gitmodules` the agent was asked to add.
Checked against Claude Code 2.1.345 and sandbox-runtime 0.0.83.
