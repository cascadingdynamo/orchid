---
description: The supervisor alone labels its sessions. Marc's local re-run showed every supervised session recorded as startup, even those launched after a clear.
topic: supervisor alone labels sessions
status: active
---
# 2026-12-04: The supervisor alone labels its sessions

Marc's local re-run showed every supervised session recorded as `startup`, even those
launched after a clear. The supervisor starts each session as a new Claude Code process, so
the SessionStart hook always receives `source: startup` and was overwriting the
supervisor's `clear` or `crash` label. Under `ORCHID_SUPERVISED=1` the SessionStart hook now
leaves the sessions table to the supervisor, as SessionEnd already did. Orchid does start a
fresh process rather than sending `/clear`; that is by design (see "Supervisor triggers").
