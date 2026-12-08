# The dashboard

<!-- orchid:description The status page `orchid supervise --dashboard <port>` serves: what waits on you, health badges, one line per stream, and the state button (Active, Idle, Stop) with its protection. -->

## What it shows

`orchid supervise --dashboard 7420` serves a status page on `http://127.0.0.1:7420`. As it
starts, it prints a one-time link in that terminal, like `http://127.0.0.1:7420/?t=...`: open it
in your browser on the same machine to use the state button (see
[Opening it](#opening-it)). The page answers three questions, top to bottom: is anything waiting
on me, is everything healthy, what's moving.
The design and its reasons are in
[the dashboard redesign](../decisions/2026-12-07-dashboard-redesign.md).

- **The header** is the Orchid icon and the project name, the state button, and health badges:
  the orchestrator's context, stream slots, and only the limits your Claude Code login has. A
  subscription login shows its 5-hour and weekly limits and nothing about API spend, even with
  `allowApiBilling` on. An API login (an API key, or a cloud provider) shows only its budget: an
  amber "API budget not set" badge until a spending budget exists
  ([#142](https://github.com/cascadingdynamo/orchid/issues/142)). A badge turns amber or red when
  its limit is close or reached; hover it for the details. Gate warning counts, precision,
  recommendations taken and rework stay in `orchid status`.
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
seconds from `/api/view` while the tab is visible and pauses while it is hidden; opened streams
stay open. The server builds that view at most once every 10 seconds and shares it between open
tabs; `/api/status` is built fresh on each request.

## The state button

Green "Active" or amber "Idle": click it to switch. Idle finishes what is running and starts
nothing new, as `/orchid idle` does ([Idle](actors.md#idle)); "Active" ends it, as
`/orchid resume` does, and both go through the same code. While Orchid is paused it reads
"Paused", and a click resumes it. The arrow beside it opens "Stop Orchid…", which asks first,
then stops agents, saves their work and exits, as Ctrl+C does. Start it again with
`orchid supervise`.

If an action does not go through, a short notice under the button says to reload the page.

## Opening it

Agents run as your user and can reach `127.0.0.1` too, so the page itself never carries a secret
and a plain request cannot act. The state button works only in a browser holding the session
cookie a one-time link sets:

- `orchid supervise --dashboard 7420` prints the link in its terminal as it starts. Open it on the
  same machine. It works once, within 10 minutes; Orchid swaps the code for a cookie (HttpOnly,
  SameSite=Strict) and takes you to the page without the code in the address. The cookie lasts
  until you close the browser or Orchid restarts.
- For a new link, run `orchid dashboard --link`. It is owner-only: while Orchid runs agents it asks
  you in Discord first, as every owner-only terminal command does, and once you press Run the new
  link is printed in the terminal where `orchid supervise` runs, never in Discord or the ledger.

Without the cookie the page is read-only: the button is disabled and the footer says to open the
link from your terminal.

Any website open in your browser can send requests to `127.0.0.1` as well, so an action is also
refused unless it comes as JSON, from the page's own origin, at `127.0.0.1`, `localhost` or
`[::1]`, with no proxy in between (a request with `X-Forwarded-For` or `X-Forwarded-Host` is never
taken as this machine's). The page answers only at those names, so a site pointing its own name at
your machine cannot read it.

To read the page from your phone, put it behind Tailscale (`tailscale serve 7420`) and start with
`--dashboard-host <your machine's Tailscale name>`: there it is read-only. Other users of the same
machine can still read the page; proving who you are is part of
[#167](https://github.com/cascadingdynamo/orchid/issues/167). Agents are kept off the port by a
hook guard as well ([What is enforced](authority.md#what-is-enforced)).
