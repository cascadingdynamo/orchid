---
description: Report the dashboard that bound its port separately from the saved preference and renew links through the existing private request file.
topic: dashboard live status settings one-time links owner
areas: src/dashboard-status.ts, src/dashboard.ts, src/dashboard-link.ts, src/setup/user-paths.ts, src/setup/doctor.ts, src/cli/app.ts
status: active
---
# Check the running dashboard before offering a link

In #558 the saved setting could say Off while a one-run dashboard served the page, or
On after Orchid stopped. A link file also disappears after a single use or ten minutes.

Record the port, type of sharing and any one-run override in `dashboard-running` once
the listener and private link are ready. Remove the record as the page closes. A crashed
process leaves a stale record that the same private file, folder, process and start-time
checks used for `running-dir` reject. Keep new listener facts small, validate them on
read and leave credentials out. Use `dashboardStatus` for each owner surface so the
next step reflects both the server and the saved preference.

Reuse the private request file for an explicit replacement from another terminal.
The existing owner action, confirmation and audit rules still apply. A confirmed
Discord command uses its own process's listener. The terminal sees only whether
the request succeeded and how to run `orchid dashboard --open`. No HTTP endpoint
returns sign-in material. Recommend the command everywhere because the Linux
launcher is optional.
