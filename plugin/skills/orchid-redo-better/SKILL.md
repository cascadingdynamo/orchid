---
name: orchid-redo-better
description: List redo-better candidates for an area (code that works but should be redone better), with cost, benefit and a decision, for Orchid's maintenance lane. Use when planning, handing off, or when asked what in an area should be improved.
---

# List redo-better candidates

Optional: list candidates when you saw some worth naming; "None found" or no list is fine. Each
one needs:

- **What**: the file or folder, and what is wrong with it today.
- **Cost**: roughly how big the redo is (an hour, a task, a stream).
- **Benefit**: what gets better: fewer bugs of a class, faster tests, less duplication.
- **Decision**: now (inside this task, only if small and in scope), later (note it), or never
  (and why).

Note the "later" ones in the stream's notes, not as new tasks, unless a failure is reproduced
(then file a bug):

```sh
orchid stream note <stream> "Redo later: <what>. Cost: ... Benefit: ..."
```

You may list them in the plan's or the handoff's "## Redo-better candidates" section.

Look for: the largest files (`orchid health`), duplicated code (`orchid check`), areas with
weak tests, and bug classes that keep coming back (`orchid bug list`).
