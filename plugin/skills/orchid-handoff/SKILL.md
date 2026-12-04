---
name: orchid-handoff
description: Finish a stream agent's turn with a handoff the next agent can pick up from. Use when stopping work on a stream task, near a compaction limit, or when Orchid asks for a handoff.
---

# Hand off a stream

Orchid writes your final message into the stream's HANDOFF.md, and the next agent starts
from it. Make that message the handoff, in this shape:

```markdown
## Where it stands
What is done, on which commit, and what is not. Name the last passing run (`orchid run`
prints its number).

## Next step
The one thing the next agent should do first.

## Watch out for
Anything surprising: a flaky test, a file that is not what it looks like.

## Redo-better candidates
Things you saw that should be redone better, each with cost, benefit and a decision.
"None found" is an answer.
```

Before you write it:

1. Commit your work. Never leave uncommitted changes for the next agent to guess at.
2. Add lasting lessons to the stream's notes: `orchid stream note <stream> "..."`
   (the orchid-stream-notes skill says what belongs there).
3. Report: `orchid agent update <your id> --status done --summary "<one line>"`.

Orchid warns when a handoff has no "Redo-better candidates" section.
