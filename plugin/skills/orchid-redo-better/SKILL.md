---
name: orchid-redo-better
description: List redo-better candidates for an area (code that works but should be redone better), with cost, benefit and a decision, for Orchid's maintenance lane. Use when planning, handing off, or when asked what in an area should be improved.
---

# List redo-better candidates

Orchid reserves a share of stream time each week for maintenance, and fills it from these
candidates. Each one needs:

- **What**: the file or folder, and what is wrong with it today.
- **Cost**: roughly how big the redo is (an hour, a task, a stream).
- **Benefit**: what gets better: fewer bugs of a class, faster tests, less duplication.
- **Decision**: now (inside this task, only if small and in scope), later (file it), or never
  (and why).

File the "later" ones as maintenance candidates:

```sh
orchid task add <new id> "<what>. Cost: ... Benefit: ..." --lane maintenance --status inbox --area <path>
```

Then list them in the plan's or the handoff's "## Redo-better candidates" section. Orchid
polls the owner weekly on the open candidates, and the top picks go into the maintenance lane.

Look for: the largest files (`orchid health`), duplicated code (`orchid check`), areas with
weak tests, and bug classes that keep coming back (`orchid bug list`).
