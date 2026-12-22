# The dashboard

<!-- orchid:description Orchid's status page: turning it on and off, what it shows, the state button (Active, Idle, Stop) with its protection, and sharing it on your network with an access key, behind Tailscale or a reverse proxy. -->

## Turning it on and off

Run `orchid dashboard` to see whether the page is running, its address, who can see it and
what setting is saved. `orchid doctor` and `orchid setup` report the same information.

1. Run `orchid dashboard on` to save your preference. The first time, it defaults to this
   computer only at `http://127.0.0.1:7420`. The command itself does not start Orchid.
2. If Orchid is stopped, start it with `orchid supervise` or `orchid supervise --no-discord`.
   A running Orchid follows the saved setting within a few seconds.
3. Run `orchid dashboard --open` on the same computer to open the page signed in.
   Use `orchid dashboard off` to close the page and disconnect open tabs.

To try the page without starting agents or Discord, run
`orchid supervise --no-discord --watch-only --dashboard 7421`. Check it with
`orchid dashboard` in a second terminal. **Watching only** has no state button.
The `--dashboard` flag overrides your saved setting for this run, so `orchid dashboard off`
will take effect on the next normal start. Stop this run with Ctrl+C.

You can change the saved setting at any time.

- `orchid dashboard on --port 7500` serves it on another port.
- `orchid dashboard on --network` shares it with other devices on your network
  ([Sharing it on your network](#sharing-it-on-your-network)). `--this-computer-only` stops that.
- `orchid dashboard on --host <names>` names the page for a proxy, such as your Tailscale name
  ([HTTPS with Tailscale](#https-with-tailscale)). It needs an access key, since whoever reaches
  that name comes through the proxy: without one Orchid refuses and says why.

The setting is one file in Orchid's private folder, `~/.config/orchid/dashboard.json`
(`$XDG_CONFIG_HOME/orchid`, or `%APPDATA%\orchid` on Windows), readable only by you, beside the
secrets file and never in a project's config. Agents can neither read it nor change it: the
sandbox denies that folder ([What is enforced](authority.md#what-is-enforced)), and the commands
refuse to run for an agent. One setting covers every project the Orchid on this machine runs.
If the file is there but can't be read (not a setting Orchid wrote, or not a regular file), a
running Orchid leaves the dashboard as it is, on or off, and reads the file again at each look.
When that lasts for three looks, it says once in its log that it is ignoring the setting, and why.

A relative `XDG_CONFIG_HOME` is ignored, as the XDG spec says. `orchid supervise` records the
folder it uses in `running-dir` inside that folder (`~/.config/orchid/running-dir`, or
`$XDG_CONFIG_HOME/orchid/running-dir`, or `%APPDATA%\orchid\running-dir` on Windows) as it starts,
with its process number, and removes the record when it stops: a clean stop, a failed start, or
Ctrl+C once it has started. A record that stays behind (after a crash, or Ctrl+C in the first
moments of a start) names a process that is no longer running: your commands ignore it, and the
next start replaces it. Two Orchids with their own `XDG_CONFIG_HOME` on one machine each keep
their own record. A second Orchid that shares the folder of one already running leaves that one's
record as it is.

When your shell sets `XDG_CONFIG_HOME` (in your shell profile, say) and the Orchid service does
not, the `orchid dashboard` commands still use the running Orchid's folder: they look for a record
in this shell's folder and in `~/.config/orchid`, and use the one whose Orchid is running. When
both are, they use `~/.config/orchid`'s, and `orchid doctor` warns that two running Orchids use
different private folders.
`orchid doctor` warns that the two folders differ, since `orchid setup` in that shell would save
secrets the running Orchid neither reads nor hides from its agents. The other way round (the
service sets `XDG_CONFIG_HOME` and your shell does not), your shell can't find the service's
record: set the same `XDG_CONFIG_HOME` in your shell. A different `%APPDATA%` on Windows has no
such fallback either.

A record is used only when it names the folder it is in, it and that folder are yours alone (not
a link, mode 0600 and 0700 on Linux and macOS, the folder an absolute path named `orchid`), and
its Orchid still runs: on Linux, the process it names must be running `orchid supervise`, not
just any live process. Your shell's folder may be one the running Orchid's sandbox does not cover,
so a record there that points anywhere else is ignored. Otherwise your commands use this shell's
folder, and `orchid doctor` says why: a record it does not trust, or a stale one left by an Orchid
that is no longer running. No agent of the running Orchid can write its record or its folder; the
folder of another Orchid with its own `XDG_CONFIG_HOME` is not covered by this one's sandbox.

Once the page starts, Orchid records its port and sharing options in `dashboard-running`
beside `running-dir`. It removes that record when the page closes. The same checks keep a
record left by a crashed process from showing a live dashboard. The record contains no
sign-in link or access key.

## What it shows

Run `orchid dashboard --open` on the computer running Orchid to use the state button
([Opening it](#opening-it)). The page shows what needs your attention, how much capacity
remains and what work is underway.

- **The header** shows your project name, the state button and health badges. **Context**
  shows how much of the current Claude session's memory is in use. **Open streams** counts
  parallel groups of tasks against the current limit. Hover over a badge for details. Amber
  means a limit is close or work has slowed. Red means a limit has been reached.
  - On a subscription, look for the five-hour and weekly limits. **Automatic pacing** slows
    work when usage runs ahead of an even pace. **Fixed pacing** slows work at a percentage
    you set. **Pacing off** and the temporary **Spending freely** switch still stop new
    work at your cutoff ([Usage pacing](operations.md#usage-pacing)).
  - With API billing enabled and in use, you see this month's spend against your budget.
    An amber **API budget not set** means this project has no individual spending limit
    ([Claude login and billing](setup.md#claude-login-and-billing)). Orchid checks your
    login every five minutes.
  - If you enable the top model tier, a badge names the model, for example **Fable on**.
  - A red **Config does not load** means `orchid.config.json` has a mistake; its tooltip says which. Until
    it is mended, the page shows default limits and billing, and lists no merges.
    `orchid status` does the same and names the mistake. Discord names it on the board and in
    `/orchid streams`, goes by the settings it last read, keeps your question cards coming, and offers no merge.
- **Waiting on you** starts with the project's state for you, the same line the supervise window
  and `orchid status` print (Working, Waiting on you (n), Idle, Paused or Blocked). It lists open questions, finished streams waiting for you to merge them, blocked
  tasks and a halted orchestrator, critical ones first. A stream Orchid lands itself through its PR
  is not listed, and a blocked task with its own open question is listed once, as that question. Each row is the question or problem, where it came
  from and how long it has waited. The page shows terminal commands. It cannot take
  answers itself. Use `orchid question list` to review all choices before answering.
  With Discord off, stop Orchid with Ctrl+C, answer in your terminal and restart with
  `orchid supervise --no-discord`. A blocked task's command shows you the details.
- **Streams**: one line per stream that is not merged, with its current task, the model its work
  runs on while it runs in a session of its own ([Models per role](models.md)), a six-step track
  (ready, running, in review, built, landed, verified) and the stage. Below 900px wide, a line
  stacks: name and model on the first line (the model's place kept when there is none), then
  task and track. Click a line, or press Enter or Space on it, to see its tasks by stage, under a line that
  says why it runs on its model ("Why Opus 5.5: raised for high-risk work.").
- **The footer** has the test queue, a link to the raw status as JSON (`/api/status`, for tools;
  the full state stays in `orchid status`) and when the page last updated. In that JSON,
  `snapshot.tasks` is the bounded list a fresh session sees (60 rows, more only when more
  tasks than that are in flight; see [What a fresh session is told](context.md)), not every task; `orchid task list --all --json`
  has them all.

The tab title carries the waiting count, e.g. "(2) orchid", and "(Idle)" or "(Maintenance)" while
every project whose orchestrator runs here is in it. The page updates in place every 15
seconds from `/api/view` while the tab is visible and pauses while it is hidden; opened streams
stay open. The server builds that view at most once every 10 seconds and shares it between open
tabs; `/api/status` is built the same way, at most once every 10 seconds. While no one has the
page open, nothing is built.

## The state button

Green "Active", or amber "Idle" or "Maintenance" (the Idle Orchid enters when the roadmap is done,
[Maintenance](actors.md#maintenance-when-the-roadmap-is-done)): click it to switch. With
[working hours](actors.md#working-hours) set, the last badge of the row under the name gives the
next change, at a fixed width: "Work starts Mon 09:00" while idle outside them, "Hours end 18:00" while working inside them,
or "Resumed until Mon 09:00" after you resume outside them. The button keeps one width for every
state, so nothing beside it moves. Idle finishes what is running and starts
nothing new, as `/orchid idle` does ([Idle](actors.md#idle)); "Active" ends it, as
`/orchid resume` does, and both go through the same code. While Orchid is paused it reads
"Paused", and a click resumes it. The arrow beside it opens "Stop Orchid…", which asks first,
then stops agents, saves their work and exits, as Ctrl+C does. Start it again with
`orchid supervise`.

If an action does not go through, a short notice under the button says why. When your session
ends, run `orchid dashboard --open` again.

## Opening it

Agents run as your user and can reach `127.0.0.1` too, so the page itself never carries a secret
and a plain request cannot act. The state button works only in a browser holding the session
cookie a one-time link sets, and that link is never printed: `orchid supervise` often runs as a
service whose output goes to the system journal, and agents can read the journal.

- `orchid dashboard --open` reads the link from `~/.config/orchid/dashboard-link`; when there is
  no live link it asks the running dashboard for a new one, then opens your browser. It prints
  nothing secret, and it refuses to run for an agent. The link never goes on a command line,
  where any program could read it: Orchid writes a small page only you can read into the same
  folder, opens that file with `xdg-open`, `open` or `explorer.exe` (by its full path in the Windows folder), and the page forwards your browser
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
  12 hours at most and ends after 2 hours without use or when Orchid restarts. Run
  `orchid dashboard --open` again to sign back in.
- To replace an unused link, run `orchid dashboard --link` from the project folder. It asks
  the running dashboard to write a new private link and leaves it ready for `--open`. This
  owner action needs confirmation in Discord while agents run here. With agents running
  without Discord, use `orchid dashboard --open` to sign in directly.

On Linux, completing `orchid setup` adds **Orchid dashboard** to your app menu
(`~/.local/share/applications/orchid-dashboard.desktop`, with the Orchid icon). You can also
install it with `orchid dashboard --install-launcher`. It runs `orchid dashboard --open` with the full paths of Node and
Orchid, since an app menu often lacks your terminal's PATH. Agents cannot write the app-menu folder
(`~/.local/share/applications`, or `$XDG_DATA_HOME/applications`), so none can change what the entry
runs. On macOS and Windows there is no app-menu entry yet: run `orchid dashboard --open`.

Without a session the page is read-only. If the state button is available, the footer on
this computer explains how to sign in.

Browsers scope cookies by host name, not by port: any other page on `127.0.0.1` (a dev server an
agent started on `127.0.0.1:3000`, say) receives the dashboard's cookie when you open that page in
the same browser. The cookie only works on the dashboard, and the session times out, but avoid
opening agents' local pages in the browser you use the dashboard from while a session is live.

Any website open in your browser can send requests to `127.0.0.1` as well, so an action is also
refused unless it comes as JSON, from the page's own origin, at `127.0.0.1`, `localhost` or
`[::1]`, with no proxy in between (a request with `X-Forwarded-For` or `X-Forwarded-Host` is never
taken as this machine's). The page answers only at those names, so a site pointing its own name at
your machine cannot read it.

Agents are kept off the port by a hook guard as well
([What is enforced](authority.md#what-is-enforced)). Other users of the same computer can read the
page at `127.0.0.1`, but can't act without the one-time link.

## Sharing it on your network

Other devices (your phone, a laptop) open the dashboard after signing in with an access key. The
key is the only login: Orchid stores no password.

1. `orchid dashboard key` makes a key, such as `k7mzq-2hfxp-...`, and shows it once in your
   terminal. Save it in your password manager. Orchid keeps only a salted hash of it, in the
   setting file. Running it again makes a new key: the old one stops working and everyone signed
   in with it is signed out. `orchid dashboard key --remove` removes the key and stops network
   sharing.
2. `orchid dashboard on --network` serves the page on all of this computer's IPv4 addresses
   (`0.0.0.0`). Without a key Orchid refuses, and says why: anyone on your network could read the
   page.
3. On the other device, open `http://<this computer's address>:7420` (for example
   `http://192.168.1.20:7420`, or `http://<computer name>.local:7420`) and type the key. Case,
   spaces and dashes don't matter.

What the other device gets, and what it doesn't:

- **The sign-in page names no project and shows no status.** Before the key matches, a visitor
  learns only that an Orchid answers there. The page, the view and `/api/status` all need a
  session.
- **The page is read-only.** To change the state, run `orchid dashboard --open` on the
  computer running Orchid. **Sign out** at
  the bottom of the page ends the session on that device.
- **The session** is a cookie (HttpOnly, SameSite=Strict, and Secure when the page is reached over
  HTTPS through a proxy). It lasts 12 hours at most and ends after 2 hours without use, or when
  Orchid restarts or the setting changes.
- **Wrong keys are slowed down, never locked out.** A wrong key's answer waits half a second, and
  twice as long for each more wrong key from the same address within 15 minutes, up to 8 seconds.
  A right key is let in at once, whatever anyone else tried, so no one can lock you out by typing
  wrong keys. Guessing gets nowhere anyway: the key has about 147 random bits. That is also why
  Orchid hashes it with SHA-256 and not a slow hash like scrypt: a slow hash only protects short
  passwords, and checking a key costs microseconds, so a flood of sign-ins can't load the
  computer. At most 32 wrong-key answers are held at once (more are answered straight away), and
  Orchid remembers the last 5 wrong keys of at most 1,000 addresses, so a flood can't make it use
  more memory or time. The key is compared in constant time. Held answers never slow down stopping
  Orchid: when the page closes, they are answered at once.
- **Only known names answer.** The page answers at `127.0.0.1` and at the names given with
  `--host`; shared on your network, also at an IP address and at this computer's own name (and
  `<name>.local`). Any other name gets a refusal, so a website that points its own name at your
  computer (DNS rebinding) reads nothing.
- **Nothing comes from outside.** The pages load no outside files, set a strict content policy and
  can't be framed by another site.

Over the network the page travels as plain HTTP, so anyone who can watch your network traffic can
see what it shows and copy the session cookie. On a home network you trust that is usually fine;
otherwise use HTTPS with Tailscale or a reverse proxy, below.

### HTTPS with Tailscale

Tailscale gives the page an HTTPS address that only your own devices can reach, and the dashboard
stays bound to this computer.

1. `tailscale serve --bg 7420` (on older versions `tailscale serve https / http://127.0.0.1:7420`).
   It prints the address, such as `https://orchid-box.tail1234.ts.net`.
2. `orchid dashboard key`, then `orchid dashboard on --host orchid-box.tail1234.ts.net`.
3. Open `https://orchid-box.tail1234.ts.net` on your phone and sign in with the key.

Leave `--network` off: Tailscale reaches the page at `127.0.0.1`. Every visit through the name
signs in first.

Use `tailscale serve`, not `tailscale funnel`. Serve keeps the address inside your tailnet; Funnel
puts it on the public internet, where anyone can reach the sign-in page. The key still guards the
page, but there is no reason to show it to the whole internet.

`orchid supervise --dashboard 7420 --dashboard-host <name>`, for one run, still serves that name
read-only with no sign-in, as before; the setting never does.

### HTTPS with a reverse proxy

A reverse proxy on this computer (Caddy, nginx) can give the page HTTPS with your own certificate.
Point it at `127.0.0.1:7420`, name the page with `orchid dashboard on --host <name>`, and make a key.
The proxy must send `X-Forwarded-For`: that header is how Orchid tells a proxied request from this
computer's own browser. A proxy that drops it makes every visitor look local, and a local visitor
reads the page without signing in. Send `X-Forwarded-Proto` too, so the cookie is marked Secure.

Caddy sends both headers itself:

```
orchid.example.lan {
  reverse_proxy 127.0.0.1:7420
}
```

nginx sends neither unless told:

```
location / {
  proxy_pass http://127.0.0.1:7420;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

Orchid doesn't read the proxy's own login headers: everyone signs in with the access key.
