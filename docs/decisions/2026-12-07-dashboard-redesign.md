---
description: The dashboard answers, in order, is anything waiting on me, is everything healthy, what's moving; Waiting on you is a to-do panel whose rows read as sentences with answer buttons; one stoplight state button (Active/Idle toggle, Stop in its menu, confirmed); one line per stream that expands in place; no board grid or raw dump; health badges only for limits the account has; updates in place, paused while hidden.
topic: dashboard layout redesign state button waiting on you
status: active
areas: src/dashboard.ts, src/dashboard-view.ts, src/dashboard-page.ts, src/dashboard-icon.ts, src/actors/owner-state.ts
---
# 2026-12-07: The dashboard redesign

Issue #161, built on #23's brand work. The owner reviewed eight rounds of mockups
(https://claude.ai/artifact/K3o4hCX4Bx7S4EDWzmf9nk) and approved the result as serviceable;
further UX polish is later work (#171 sorts Waiting on you).

## Why

The old page was a plain table of streams by stage, mostly empty columns, plus a raw state dump,
and it reloaded itself every 15 seconds, which jumped to the top and closed what you had opened.
Nothing told you at a glance whether Orchid needed you.

## Goals

- Top to bottom: is anything waiting on me, is everything healthy, what's moving.
- Lightweight: one page Orchid serves itself, no framework, no outside requests.
- Works for subscription and API users alike (#142).
- Serves the owner's UI rules: no AI-template looks, no content shifts, no
  duplicated information, states as badges, hit areas of at least 24 px.

Non-goals: answering questions from the page (that is #167), hosting on the LAN (#163), sorting
(#171).

## Approaches

- **A. Needs-you band, then one line per stream** (chosen): matches the owner's order, lightest,
  reads the same on laptop and phone.
- B. Keep the table, hide empty columns, add a summary line: smallest change, but the table still
  leads and "what needs me" stays a line of text.
- C. Two columns: works on a laptop, stacks into A on a phone anyway, and costs more code.

## The design

**Header.** The brand icon and the project name are the one heading ("Orchid" is not repeated).
Top right, one stoplight state button: green "Active" or amber "Idle"; clicking toggles. Idle
finishes what is running and starts nothing new. An attached arrow opens a menu with a red
"Stop Orchid…", which confirms first, then runs the shared stop sequence (stop agents, save,
exit). Under the name, health badges: context, stream slots, and only the usage limits the
account really has (subscription: its 5-hour and weekly limits; API: spend against the budget,
or "API budget not set" in amber while it is 0; no limit, no badge). There is no separate
"Running" badge; the button shows the state.

**Waiting on you** (count badge in its heading). A tinted panel that stands apart from the
streams, so it reads as a to-do list. Each row: a small square status icon ("?" question, red
"!" blocked) whose kind is its hover tooltip and its screen-reader label (e.g. "Blocked,
critical"); the question or problem as the largest text; a second line "from <stream> · waiting
<n> min", with "critical" in red words when it is; on the right, buttons that are the answers
("Yes, tag now" / "Not yet", "Show failure"). Until #167 lands those answers are not wired: the
right side shows the matching `orchid` command instead. Empty state: a green "✓" and "Nothing
needs you."

**Streams.** One row per stream: name and lane, current task id and title, a six-step track
(ready → verified) and the stage as a badge. Clicking a row (or Enter/Space on it) opens its tasks
by stage right under it, each stage with a count badge. Opened rows stay open and closed ones
closed across updates. There is no separate board grid: each task appears once.

**Footer.** The test queue in one line (running, waiting and why), a "Raw status (JSON)" link to
`/api/status`, and "Updated N s ago". The raw state text stays in `orchid status`.

**Tab title** carries the waiting count, e.g. "(2) orchid".

**Updates.** No page reload. The page fetches `/api/view` (the regions, already drawn) every 15
seconds while visible, pauses when the tab is hidden, and patches in place. Rows have fixed
heights so updates never shift the page. The server builds that view at most once per 10 seconds
and shares it between viewers; `/api/status`, the raw status for tools, is built fresh each time.

## Decided by the owner

- Direction A; Waiting on you as a to-do panel with sentence rows and answer buttons; kind on the
  icon's tooltip, not a tag; critical in red.
- One stoplight state button with Stop in its menu, shipping with this redesign.
- Only the limits an account has; API users see spend against budget.
- No board grid and no raw dump on the page.

## Left to the builder

- Security for the state button and Stop. Agents run as the owner's user and can reach
  127.0.0.1, so the page carries no secret: an action needs the session cookie (HttpOnly,
  SameSite=Strict, 12 hours at most, 2 hours unused) that a one-time link sets. The link is
  never printed, since `orchid supervise` may run as a service whose output lands in the journal,
  which agents can read: it is written to `~/.config/orchid/dashboard-link`, a file only the owner
  can read and the sandbox denies, and `orchid dashboard --open` (the app-menu entry "Orchid
  dashboard" on Linux) reads it, asking the running dashboard for a new one if needed, and opens
  the browser. It also needs a JSON body, the page's own origin, a
  loopback Host and no proxy headers, so another website open in the browser can't trigger it;
  other Host names are refused unless allowed with `--dashboard-host`, and read-only there. A hook
  guard denies agents' commands aimed at the port, as defence in depth. Actions go through the same
  layer Discord's buttons use, not a second copy. This is the first slice of #167's protection.
- Exact spacing, the stage badge widths, and the JSON shape the page reads, within the above.
- Contrast stays at WCAG AA or above in both themes; reduced motion honoured.
