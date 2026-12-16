---
description: Read before changing how a macOS restart finds processes left in worker folders or holds a place for a surviving process.
topic: macOS worker crash restart orphan process cwd launchd
areas: src/process/mac-worker-orphans.ts, src/process/session-orphans.ts, src/supervisor/workers.ts, src/daemon.ts
status: active
---
# 2026-12-16 – macOS worker folders after a crash

The #685 investigation saw a shell keep appending to a file after another worker took the
same place. Its parent had exited, so #661 could no longer follow it. This extends the
[session sweep](2026-12-13-a-dead-daemons-session-processes-are-stopped-at-the-next-start.md)
on macOS only.

The first process snapshot after a crash gets one five-second lsof lookup for this user's
launchd children whose start second could overlap a worker window. Filtering before the lookup
keeps an unrelated job outside those windows from spoiling the whole batch if it exits
between ps and lsof. Only folders Orchid recognizes as worker places count. The supervisor logs
the place at worker.starting, before the session runs. For older sessions the worker.started
event supplies the place. A retry keeps the original restart time as the cutoff.

A matching job without a controlling terminal, with a start second entirely inside the interval
from worker start to restart, enters the ordinary descendant and signal checks. A
manual background job there during that interval can also be stopped. A job writing by absolute
path from somewhere else is missed. The current daemon and its own tree remain excluded.
Terminal jobs, multiplexers, manual Claude sessions and ambiguous boundary seconds are left
alone. Jobs entirely outside the window cannot hold a place. Other surviving matches hold
that place by pid and start until they leave the folder or exit. A failed lookup keeps the records for retry and holds the affected
places until a successful restart. Other places can still run workers.
