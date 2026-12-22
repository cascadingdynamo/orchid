# Discord

<!-- orchid:description The Discord bot: setup, channels and the category, and slash commands. -->

## Should I set up Discord?

**Terminal only** works with `orchid supervise --no-discord`. You can plan and develop there.
Stop supervision to [answer questions or approve work](questions.md#in-the-terminal), then
restart it. Choose Discord for live conversation with the orchestrator, stream threads,
Promote, Merge and Drop buttons, pause and resume, and confirmations for owner commands while
agents run.

**Allow about 15–30 minutes** for a first setup. A free Discord account works. You'll need a
private Community server, a bot with [Message Content](https://docs.discord.com/developers/events/gateway)
enabled, 13 requested permissions, the application, server and user IDs, and a machine you can
leave awake. `orchid setup --discord` guides you, builds the invite and saves the token.

**What goes to Discord** includes messages, task descriptions, questions, attachments and
screenshots of your project. Discord receives these even on a private server. Check that
you're allowed to share that material before connecting client or private projects. Setting
`discord.showAgentImages` to `false` in `orchid.config.json` turns off [automatic picture
posts](#pictures-agents-look-at). It leaves messages and explicitly shared files enabled.

## Manual setup

1. Create a private server with only you in it, and turn on Community mode (Server
   Settings, Enable Community) so forum channels work. [Discord asks for
   verification and media safety settings](https://support.discord.com/hc/en-us/articles/360047132851-Enabling-Your-Community-Server),
   a rules channel and a channel for moderator updates.
2. Create text channels `#inbox`, `#orchestrator`, `#alerts`, `#activity`, and a forum
   channel `tasks`, or let Orchid create them: `orchid supervise` creates any that are
   missing when it starts (and `orchid discord setup` does it on its own). Mute `#activity` and `tasks`.
   They all go in the project's category, `Orchid · <project>` (see [Channels by id](#channels-by-id-in-a-category));
   Orchid only adopts channels by name inside that category.
3. In the Discord developer portal, create an application and a bot, and give the bot
   Orchid's icon, `assets/brand/orchid-icon.png`, as its avatar. Turn on the Message
   Content intent (needed to read `#orchestrator`). Invite it with the `bot` and
   `applications.commands` scopes and these permissions: View Channels, Read
   Message History, Manage Channels, Manage Threads, Manage Webhooks, Send Messages,
   Send Messages in Threads, Create Public Threads, Use Slash Commands, Add Reactions,
   Attach Files, Manage Events, Pin Messages. Manage Webhooks lets it post under each
   stream's name; without it, stream posts carry the name in bold instead. Without Manage
   Events there is no weekly review event, and without Pin Messages the board is not
   pinned; everything else still works. A bot invited before December 2026 needs the new
   link for these. If the bot can't see the server, Orchid prints an invite link with exactly
   these permissions.
4. Run `orchid setup --discord`, or put `DISCORD_TOKEN`, `DISCORD_OWNER_ID` and
   `DISCORD_GUILD_ID` in `~/.config/orchid/.env` yourself (turn on Developer Mode in Discord
   to copy IDs). If you set `XDG_CONFIG_HOME`, the default is `$XDG_CONFIG_HOME/orchid/.env`.
   On native Windows it's `%APPDATA%\orchid\.env`. Optionally set `NTFY_URL` there for a push
   fallback when Discord is down. Orchid reads this file automatically and environment
   variables take precedence. Keep the token out of project files.


## Running it

Run these in the project folder. To include the [dashboard](dashboard.md), run
`orchid dashboard on` once.

```sh
orchid supervise                    # with Discord
# Or run without Discord
orchid supervise --no-discord
```

If Discord does not finish logging in within 30 seconds, Orchid starts without it, as with
`--no-discord`, and says so in the terminal, by ntfy push when `NTFY_URL` is set, and in
`orchid status` while it runs; stop it and start it again (`orchid supervise`) to try Discord again. A forge CLI (`gh`)
that does not answer at start within 30 seconds is stopped the same way: Orchid starts, with main
not yet verified, and says which command did not answer. After the start, a `gh` call in the issue sync, the land
pass, releases or branch upkeep gets 5 minutes: past that it is stopped, the pass says which command
did not answer, and the next pass tries again.

Run it on a machine that stays awake. The supervisor answers the orchestrator's permission
requests itself (see `orchestratorBash`, `workerBash` and `allowedTools` in
`orchid.config.json`, and [Agent commands](operations.md#agent-commands)), so the project
folder does not need to be trusted first, and every refusal shows up in #alerts. The board
there ends with one line of warning counts per gate. A stream whose work runs in a session of its own shows its model as a
badge after its name, and its thread gets one line when its implementer's model changes
([Models per role](models.md)). Under each stream, the board has one line per worker, edited in
place: what it is doing and since when (the start of its current tool call), that it waits for your
answer, or why it stopped. A line above says when Orchid is idle with approved work waiting. A worker
start gets one line in #orchestrator, "Started **X** (x).", with a link to the board, also when the
orchestrator starts it while it answers your message there.
`orchid status` and `/orchid status` show the same worker lines, and `/orchid status` links the board. In Discord, every command is under `/orchid`, so
it never collides with another bot's: `/orchid status`, `agents`, `pause`, `resume`, `idle`, `clear`,
`answer`, `next`, `streams`, `priority`, `usage`. `/orchid usage` shows how usage pacing is set and
what holds work back; `/orchid usage set:free` spends freely until the next weekly reset, and
`set:paced` ends it sooner ([Usage pacing](operations.md#usage-pacing)). `/orchid idle` stops development while the orchestrator
stays on to chat, and `/orchid resume` ends it ([Idle](actors.md#idle)); outside
[working hours](actors.md#working-hours) a resume lasts until the next window starts. The bot's
status line says "Idle until Mon 09:00" for the schedule's Idle, and "Maintenance" when the
roadmap is done. If a halt's cause still
holds (no sandbox, say), `/orchid resume` answers with the reason and the fix. `/orchid skills`
shows the skills and plugins the last supervised session loaded, the same list as `orchid skills`
([Skills](operations.md#skills)). #alerts gets each
halt once; a restart with the same reason prints it only in the terminal, unless the post reached
neither Discord nor the push fallback, which posts it again. `/orchid pause` stops all
Claude use: as at the usage limit, the orchestrator's session closes with its workers, running
tasks are marked paused with a checkpoint, and Orchid's own jobs hold ([Paused](actors.md#paused));
only `/orchid resume` starts it again, with the interrupted tasks first; lifted while a usage limit
still holds, Orchid goes back to waiting for its reset. The pause is stored and outlasts a restart. `orchid pause` and `orchid resume` in your terminal do the same, and `--all`
does it for every Orchid project on the machine, so a pause set here can be lifted without
Discord (while Orchid runs, the terminal's command asks you to confirm it in #inbox, and takes
effect at once; with `--no-discord`, stop Orchid, run `orchid resume`, and start it again). Talk to the orchestrator
in #orchestrator. Inbox items get Promote, Merge and Drop buttons in #inbox.
Whatever you press or answer reaches the orchestrator within seconds, once it is free. Each stream gets
one thread in the `tasks` forum, and its agents post in #activity under the stream's name.
The thread also says when Orchid merges the stream's PR, or what the PR still waits for. It
opens with "Why this, why now" and has a Not now button ([what the work serves](direction.md)).

While agents run without the operating system sandbox, the bot's status starts with
"Unsandboxed: restricted" ([The agent sandbox](sandbox.md)). A sandbox that is missing when it is
required is one alert in #alerts with the install commands, and no agents start.

Issue and PR numbers in any post (task cards, stream threads, questions, alerts) are links
to their pages on your forge, so `PR #40` or `issue #62` opens on GitHub, GitLab or Gitea in
one tap. Only numbers marked as an issue or PR are linked; question and run numbers are
Orchid's own and stay plain.

## Questions and messages

How Orchid acknowledges what you write, the Waiting on you message, question types, owner
actions, changing an answer, links and forum tags are in [Questions and messages](questions.md).

For a [standing preference](direction.md#standing-preferences), tell Orchid directly in
`#orchestrator` or a stream thread. For example, “For workers, always use bullets for handoffs.”
Orchid remembers it when the message arrives, even if the agent is busy. You can edit it to
change the same preference. If the worker has yet to read your note, it sees only the latest
version. An edit cannot undo work it already did.

Orchid's messages ping no one, whatever they quote: an `@everyone`, a role or a user in a file
name or an agent's words stays plain text. The one ping is yours, when questions have waited
past `questionReminderMinutes` while the orchestrator is idle.

Files you attach to a message in #orchestrator, #inbox, a reply or a question's thread are saved
in the project, in `.orchid/attachments/<message id>/` (never committed), and 📎 joins 👀 on
your message. The orchestrator gets each file's path and type: images, PDFs and text files it
opens with Claude Code's Read tool; videos, archives and other files it only knows are there
(archives are never unpacked). Files over 20 MB are not saved, and one reply names them. Folders
older than 30 days move to `.orchid/archive/attachments/`. An edit that removes a file is
followed like any other edit.

## Pictures agents look at

When a stream's agent opens a picture with the Read tool to check its work (a screenshot, a
look-test image), Orchid posts it in the stream's thread without a notification, so you can see
what it is working on. Each post has one line: the agent, the picture's file name and the task,
such as "a7 looked at `settings-1280.png` while working on **Settings panel** (T3)."

- Pictures one agent opens within a minute share one post, up to 10 files.
- The same picture (by content) is posted once per stream.
- A stream shows at most 20 pictures an hour. After that one line says when it shows more.
- Only PNG, JPEG, GIF and WebP files of up to 8 MB inside the agent's own worktree (for a reviewer
  or verifier, its `<project>-checks/<name>` worktree) are posted.
  A file in a credential folder (`.ssh`, `secrets`, `.env…` and the like) or named like a secret
  (`token`, `password`, `api-key`) never is.
- Reply to a picture and the agent that opened it gets your words with its next tool call; any
  other message in the thread goes to the stream's editor (its implementer) the same way. 👀 means
  Orchid has it, ✅ that the agent has. When no agent is working in the stream, or the agent stops
  before its next tool call, the orchestrator gets it instead.
- The same picture can show again after 30 days, and a reply to a post older than that goes to the
  stream's editor.

- `discord.showAgentImages: false` in orchid.config.json turns this off for the project.

The pictures are copied into `.orchid/images/` like those from `orchid image`.

Agents cannot post to Discord themselves: Orchid refuses commands that call Discord's API
or a webhook, so every message, button and poll comes from Orchid.

When the Claude usage limit is reached, the supervisor pauses and resumes after the reset
by itself (it says when in #alerts); `/orchid resume` tries sooner.

Several projects in one process:

```json
[
  { "name": "app", "root": "~/code/app" },
  { "name": "site", "root": "../site", "supervise": false }
]
```

```sh
orchid supervise --projects projects.json
```

Each project then uses prefixed channels (`#app-inbox`, `app-tasks`, and so on) unless
its entry sets `channels`, and its own category, `Orchid · app`, unless its entry sets
`category` (a name, or `false` for none).

One bot serves every project, and each project's commands work in its own channels.
`/orchid status` shows the project whose channel you are in, then a line for every project. Each
starts with the project's state for you, the line the supervise window and `orchid status` print
(Working, Waiting on you (n), Idle, Paused or Blocked). The bot's status names it in a word or two, with the same count of what waits ("Working · 2 waiting on
you", "Usage limit until 14:00 UTC", "Blocked: halted"; "Nothing to do" when nothing waits, since its
"Idle" is /orchid idle's).
`/orchid status project:site` shows one project in full, from any channel. Used in a channel no
project owns, it lists every project.

### One Claude account across projects

Usage limits belong to your Claude login, not to a project, so `orchid supervise` keeps an
account file next to the job queue (`~/.local/state/orchid/account.db`, or `ORCHID_ACCOUNT_DB`).
Every project reads and writes the same file:

- **Readings and limits are shared.** A quiet project paces by its busy neighbour's usage
  readings. When one project hits the usage limit, the others open no new streams until it
  resets.
- **Slots are shared.** The account's total is `usage.accountStreams`, or by default the
  largest `maxStreams` of the running projects, lowered by the usage budget. Each project still
  keeps its own `maxStreams` as well.
- **Fair shares.** Free slots go first to the waiting projects furthest below their fair share
  (by `usage.share`, default 1), and between equals to the higher `usage.priority` (default 0).
  A project alone can use every free slot. Nothing is taken back from it: slots return to the
  line as its streams end. So a busy project cannot starve a waiting one, but nothing is wasted
  while the others are idle.
- **The job queue** (`orchid run`) has always been machine-wide, so test runs and the one heavy
  slot are shared by every project.

## What a spike shows you

A spike's agent posts what it made in the spike's thread with `orchid share <file> --note "..."`:
the file with its note on what to evaluate, and a revision as "revision 2" in the same thread.
Replies there reach the agent. A file over the server's upload limit is gzipped once; if it
still does not fit, the thread gets its path and size (and a preview, when there is one) and
#alerts tells you. At its budget the thread says once that the agent was told to stop. Details
and what is refused: [spikes](building-well.md#spikes).

## Channels by id, in a category

Orchid finds each channel by name only the first time. It then saves the ids of the category,
the four channels and the tasks forum in the project's ledger and uses only those, so you can
rename channels or move them around without breaking anything.

- A saved channel that was deleted is made again, in the category. `#alerts` says which ones,
  and the board is reposted.
- Channels are found by name only inside the project's category, `Orchid · <project>`. New
  channels go there too.
- If you move a channel out of the category, Orchid leaves it there. `orchid discord setup`
  moves everything back (`--category <name>` picks the category, `--no-category` uses none).
- If the category is deleted, Orchid makes it again and puts its channels back in it.

## Several projects on one server

Each project can run its own `orchid supervise` on the same machine, with the same bot token and
server. Each gets its own category, `Orchid · <project>`, with the same channel names inside
(`#inbox`, `#orchestrator`, `#alerts`, `#activity`, `tasks`).

- A machine-wide record in the account file (`account.db`) says which project claimed which
  category and channels. A project never takes, uses or moves another project's channel, and
  finds channels by name only inside its own category.
- Buttons, forms, replies, reactions and `/orchid` commands are handled by the project whose
  category they were used in, and by no other. Used anywhere else, `/orchid status` is answered
  once, and other commands reply "Use this in a project's channels."
- The bot's status joins the projects: `my-app: 2 waiting · orchid: Idle`.
- The `/orchid` commands are registered once for the server, not by every start.

The reasons are in [the decision](../decisions/2026-12-05-one-category-per-project-on-a-shared-server.md).

