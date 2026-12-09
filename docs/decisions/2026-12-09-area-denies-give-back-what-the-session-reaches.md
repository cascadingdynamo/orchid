---
description: Read before changing a read deny over a whole folder in sandboxPlan (the folder of projects, host socket folders, ~/.claude). Such a deny is skipped only when something the session must reach is that very folder, never because a written folder holds it; what it must reach inside is given back, written folders included, and a folder given back to read never holds one the session writes (#403; part of #317, class 1).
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
  everything it writes) is that very folder: an `extraWrite` of the folder of projects, a temp
  folder that is the folder, an ssh-agent's folder that is the temp folder. Hiding it would hide
  what the session must reach. On Linux the ssh-agent's socket and the session bus are then denied
  as files instead (`socketFileDenies`: a /dev/null bind under bubblewrap), so they stay
  unreachable while their folder stays writable. Anything inside the deny is given back instead. A deny inside a
  written folder is kept (#408): bubblewrap mounts it after the write binds, and Seatbelt's deny
  rules apply inside a write root. So `/tmp/.X11-unix` and the ssh-agent's folder stay hidden when
  the temp folder is `/tmp`, and the folder of projects stays hidden under an `extraWrite` of home.
- What the session writes inside an area deny is also given back to read: bubblewrap binds it back
  writable anyway, but Seatbelt reads back only `allowRead` (sandbox-runtime's generateReadRules).
  Credentials and `extraDenyRead` are never given back, even for a folder also in `extraWrite`
  (on macOS an `allowRead` equal to the deny would win). Listing one folder in both is a conflict
  in your config: on Linux bubblewrap binds the write back over the deny, so it stays readable.
- A folder given back to read never holds a folder the session writes (`readableAround`): it is
  given back as its entries, down to the written folders, which come back writable on their own.
  An entry inside a deny nested in it (the agents' cache folder for a worker) is left out. A
  folder inside a written folder is still given back (an `extraWrite` of home holds the worker's
  socket in the denied `.orchid/run`); sandbox-runtime skips the read bind where it re-bound a write.
- `readableAround` lists the entries when the plan is made. The orchestrator's plan is made again
  before its commands (the supervisor's `refreshSandbox`); a worker's is not, so a folder made
  later in a folder given back as entries stays hidden from that worker. That is the restrictive
  side, and acceptable.
- "Inside home" and "holds" are judged as written and where links lead (`holds`), so a linked
  home still hides the folder of projects.

## Unchanged limits

A project directly in home, or outside home, gets no folder deny: denying home would hide the
tools commands run. A folder of projects that is a link out of home is judged where it leads, so it
is outside home and not denied.
