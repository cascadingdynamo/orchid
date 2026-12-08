---
name: orchid-bug
description: Report an error or failing test outside your task's scope, so Orchid counts it as a bug class instead of a one-off. Use when you hit a stack trace or failure you are not fixing now.
---

# File a bug by class

Orchid groups failures by fingerprint: the same failure seen twice is one bug with two hits,
and a bug class that keeps recurring gets a root-cause task.

1. Save the output, or have it in a file inside the project or your worktree: `orchid bug add --file <log>`
   (or `orchid bug add "<the error and stack>"`). Add `--task <id>` and `--stream <s>`
   when you know them. A bug that is not a crash goes in the same way, described in plain words
   (first line is its title): `orchid bug add "<what goes wrong and how to make it happen>"`.
   Plain reports count as the same bug only when worded the same (numbers and paths aside).
2. Read what Orchid answers. If the bug is known, it tells you the lesson recorded for it;
   apply it rather than fixing the symptom again.
3. When you fix a bug, fix the class: look for the same mistake nearby
   (`orchid bug list`), then record what prevents it: `orchid bug lesson <id> "<the lesson>"`. It goes into the
   owning stream's notes.

Do not fix out-of-scope bugs inside your task. File a reproduced failure as above; anything
else you notice goes in the stream's notes (`orchid stream note <stream> "..."`), not a new task.
