# The dashboard

<!-- orchid:description The status page `orchid supervise --dashboard <port>` serves: what waits on you, health badges, one line per stream, and the state button (Active, Idle, Stop) with its protection. -->

## What it shows

`orchid supervise --dashboard 7420` serves a status page on `http://127.0.0.1:7420`. It answers
three questions, top to bottom: is anything waiting on me, is everything healthy, what's moving.
The design and its reasons are in
[the dashboard redesign](../decisions/2026-12-07-dashboard-redesign.md).

- **The header** is the Orchid icon and the project name, the state button, and health badges:
  the orchestrator's context, stream slots, and only the usage limits your account has. A
  subscription shows its 5-hour and weekly limits; with API billing allowed
  (`allowApiBilling`), an amber "API budget not set" badge shows until a spending budget exists
  ([#142](https://github.com/cascadingdynamo/orchid/issues/142)). A badge turns amber or red when
  its limit is close or reached; hover it for the details.
- **Waiting on you** lists open questions, finished streams waiting to merge, blocked tasks and a
  halted orchestrator, critical ones first. Each row is the question or problem, where it came
  from and how long it has waited, and the `orchid` command that answers it. Answering from the
  page is [#167](https://github.com/cascadingdynamo/orchid/issues/167).
- **Streams**: one line per stream that is not merged, with its current task, a six-step track
  (ready, running, in review, built, landed, verified) and the stage. Click a line, or press Enter
  or Space on it, to see its tasks by stage.
- **The footer** has the test queue, a link to the raw status as JSON (`/api/status`, for tools;
  the full state stays in `orchid status`) and when the page last updated.

The tab title carries the waiting count, e.g. "(2) orchid". The page updates in place every 15
seconds while the tab is visible and pauses while it is hidden; opened streams stay open. The
server builds the status at most once every 10 seconds and shares it between open tabs.

## The state button

Green "Active" or amber "Idle": click it to switch. Idle finishes what is running and starts
nothing new, as `/orchid idle` does ([Idle](actors.md#idle)); "Active" ends it, as
`/orchid resume` does, and both go through the same code. While Orchid is paused it reads
"Paused", and a click resumes it. The arrow beside it opens "Stop Orchid…", which asks first,
then stops agents, saves their work and exits, as Ctrl+C does. Start it again with
`orchid supervise`.

Any website open in your browser can send requests to `127.0.0.1`, so an action is refused
unless it carries the secret Orchid puts in the page at each start, comes as JSON, and comes from
the page's own origin. The secret is only in a page opened at `127.0.0.1`, `localhost` or
`[::1]`: opened by another name (Tailscale, or a site pointing its name at your machine) the page
is read-only and the button is disabled. Other users of the same machine can still open the page;
proving who you are is part of [#167](https://github.com/cascadingdynamo/orchid/issues/167).
