---
description: Read before changing a read deny over a whole folder in sandboxPlan (the folder of projects, host socket folders, ~/.claude). Such a deny is skipped only when something the session must reach is that folder or holds it; what it must reach inside is given back, written folders included, and a folder given back to read never holds one the session writes (#403; part of #317, class 1).
topic: sandbox denyRead allowRead folder of projects other projects sibling worker temp folder holdsTmp socket XDG_RUNTIME_DIR bubblewrap mount order Seatbelt read-only place readableAround
status: active
areas: src/authority/sandbox.ts, src/supervisor/sandboxing.ts
---
# 2026-12-09: Area denies give back what the session reaches

## What went wrong

The sandbox plan read-denies the folder that holds the owner's projects (`~/Projects`) and gives
back this project, its worktrees and its checks. It skipped that deny when the folder "holds the
temp folder". A worker's temp folder is inside its cache, inside the worktrees area, inside that
folder, so the deny was skipped for every worker: a worker could read every other project (#403,
found by the real-sandbox probe of #394). The orchestrator, with the system temp folder, kept it.
The host socket denies had the same skip (the temp folder inside `/run/user/<uid>`).

Running the orchestrator's plan under the real sandbox showed a second fault in the same place:
sandbox-runtime (0.0.83) binds the write paths back over a denied folder first and the read paths
after, so giving back the worktrees area to read bound a read-only copy over every place in it. The
orchestrator could not write its own place, the workers' places or the agents' cache.

## The rule

- An area deny is kept unless something the session must reach (the project, its two areas,
  everything it writes) is that folder or holds it. Only then can the deny not be given back
  without giving back the whole folder (an `extraWrite` of the folder or of home, a temp folder
  that is the folder). Anything inside is given back instead.
- What the session writes inside an area deny is also given back to read: bubblewrap binds it back
  writable anyway, but Seatbelt reads back only `allowRead` (sandbox-runtime's generateReadRules).
  Credentials and `extraDenyRead` are never given back.
- A folder given back to read never holds a folder the session writes (`readableAround`): it is
  given back as its entries, down to the written folders, which come back writable on their own.
  An entry inside a deny nested in it (the agents' cache folder for a worker) is left out.
- "Inside home" and "holds" are judged as written and where links lead (`holds`), so a linked
  home still hides the folder of projects.

## Unchanged limits

A project directly in home, or outside home, gets no folder deny: denying home would hide the
tools commands run. A folder of projects that is a link out of home is judged where it leads, so it
is outside home and not denied.
