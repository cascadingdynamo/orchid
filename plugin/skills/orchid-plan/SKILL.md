---
name: orchid-plan
description: Write the plan for an Orchid task before work starts (.orchid/plans/<task>.md). Use when a task is planned and needs a plan, or a planned → ready move was refused for a missing plan.
---

# Write an Orchid task plan

Orchid's planned → ready gate reads this file, so the headings must be exactly these.

1. Read the task: `orchid task show <id>` (title, roadmap section, linked issue), and the
   stream's notes if it belongs to one (`.orchid/streams/<stream>/NOTES.md`).
2. Look at what exists before planning anything new: `orchid catalog --query <words>`.
3. Write `.orchid/plans/<id>.md`:

```markdown
# <id>: <title>

## Scope
What changes, and what is deliberately left out.

## Risk
low | medium | high, and why. Medium blocks on every gate; high is strict and waits for
the owner's approval of this plan.

## Test plan
Which tests prove it works, run with `orchid run test --task <id> -- <command>`.

## Files
The files or folders this task will touch.

## Redo-better candidates
Things in this area that should be redone better, each with its cost, its benefit and a
decision (now, later as a maintenance task, or never). "None found" is an answer.
```

4. Move it on: `orchid task update <id> --status ready`. If the gate refuses, it says what is
   missing.

Keep the plan short. It is a contract for the next agent, not an essay.
