# The dashboard

<!-- orchid:description The status page `orchid supervise --dashboard <port>` serves: what waits on you, health badges, one line per stream, and the state button (Active, Idle, Stop) with its protection. -->

## What it shows

`orchid supervise --dashboard 7420` serves a status page on `http://127.0.0.1:7420`. To use its
state button, open it from **Orchid dashboard** in your app menu, or run `orchid dashboard --open`
(see [Opening it](#opening-it)). The page answers three questions, top to bottom: is anything waiting
on me, is everything healthy, what's moving.
The design and its reasons are in
[the dashboard redesign](../decisions/2026-12-07-dashboard-redesign.md).

- **The header** is the Orchid icon and the project name, the state button, and health badges:
  the orchestrator's context, stream slots, and only the limits your Claude Code login has. A
  subscription login shows its 5-hour and weekly limits and nothing about API spend, even with
  `allowApiBilling` on. API billing (`allowApiBilling` on, and an API login or an API key in
  Orchid's environment) shows only its budget: this month's spend against `apiBudget.monthlyUsd`,
  red once reached, or an amber "API budget not set" badge while the budget is 0
  ([Claude login and billing](setup.md#claude-login-and-billing)). A subscription login also
  shows the usage mode as the last badge: "Paced", "Pacing fixed" or "Pacing off", or an amber
  "Spending freely" while that switch is on ([Usage pacing](operations.md#usage-pacing)). The
  slots badge's tooltip names the setting that lowered the cap and what to change. A badge turns amber or red when
  its limit is close or reached; hover it for the details. Orchid reads how you are logged in again
  every 5 minutes, so the badges follow a login change. Gate warning counts, precision,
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

If an action does not go through, a short notice under the button says why, for example "Your
session ended. Open the dashboard again from the app menu.", or to reload the page.

## Opening it

Agents run as your user and can reach `127.0.0.1` too, so the page itself never carries a secret
and a plain request cannot act. The state button works only in a browser holding the session
cookie a one-time link sets, and that link is never printed: `orchid supervise` often runs as a
service whose output goes to the system journal, and agents can read the journal.

- **Orchid dashboard** in your app menu opens the page in your browser, signed in. It runs
  `orchid dashboard --open`, which you can also run yourself.
- `orchid dashboard --open` reads the link from `~/.config/orchid/dashboard-link`; when there is
  no live link it asks the running dashboard for a new one, then opens your browser. It prints
  nothing secret, and it refuses to run for an agent. The link never goes on a command line,
  where any program could read it: Orchid writes a small page only you can read into the same
  folder, opens that file with `xdg-open`, `open` or `start`, and the page forwards your browser
  to the link (it also shows a plain link, should a browser not forward). The page is deleted as
  soon as the link is used, or after 30 seconds.
- The link file is readable only by you and holds one line. It sits in Orchid's own folder:
  `~/.config/orchid` (`$XDG_CONFIG_HOME/orchid` when that is set; `%APPDATA%\orchid` on Windows).
  On Linux and macOS the folder is 0700 and the file 0600; on Windows Orchid sets both to your
  account alone with `icacls` and stops with an error if it cannot. The dashboard writes the file
  as it starts and when asked, replacing the last one, and deletes it when the link is used, when
  it expires and when Orchid stops. Agents cannot read that folder wherever it is: the sandbox
  denies reading it, and restricted mode and the Read tools refuse it
  ([What is enforced](authority.md#what-is-enforced)).
- On native Windows there is no sandbox: agents run in restricted mode, where Orchid refuses
  their tool calls that name the folder, but any other program running as you can still read the
  link file. The ACL keeps out other accounts only. Use WSL2 for the full sandbox
  ([On native Windows](authority.md#on-native-windows)).
- A link works once, within 10 minutes; Orchid swaps the code for a cookie (HttpOnly,
  SameSite=Strict) and takes you to the page without the code in the address. The session lasts
  12 hours at most and ends after 2 hours without use, or when Orchid restarts; then open the
  dashboard again from the app menu.
- `orchid dashboard --link` writes a new link to the file. It is owner-only: while Orchid runs
  agents it asks you in Discord first, as every owner-only terminal command does.

`orchid setup` adds the app-menu entry on Linux
(`~/.local/share/applications/orchid-dashboard.desktop`, with the Orchid icon); add it again any
time with `orchid dashboard --install-launcher`. It runs Orchid with the full paths of node and
Orchid, since an app menu often lacks your terminal's PATH. Agents cannot write the app-menu folder
(`~/.local/share/applications`, or `$XDG_DATA_HOME/applications`), so none can change what the entry
runs. On macOS and Windows there is no app-menu entry yet: run `orchid dashboard --open`.

Without a session the page is read-only: the button is disabled and the footer says to open the
dashboard from the app menu.

Browsers scope cookies by host name, not by port: any other page on `127.0.0.1` (a dev server an
agent started on `127.0.0.1:3000`, say) receives the dashboard's cookie when you open that page in
the same browser. The cookie only works on the dashboard, and the session times out, but avoid
opening agents' local pages in the browser you use the dashboard from while a session is live.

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
