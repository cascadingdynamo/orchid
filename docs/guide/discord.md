# Discord

<!-- orchid:description The Discord bot: setup, channels and the category, slash commands, and how you answer questions. -->

Optional: without it Orchid runs in the terminal (`orchid supervise --no-discord`). `orchid setup --discord` walks through these steps, prints the invite link and saves the token outside every repository.

## Manual setup


1. Create a private server with only you in it, and turn on Community mode (Server
   Settings, Enable Community) so forum channels work.
2. Create text channels `#inbox`, `#orchestrator`, `#alerts`, `#activity`, and a forum
   channel `tasks`, or let Orchid create them: `orchid supervise` creates any that are
   missing when it starts (and `orchid discord setup` does it on its own). Mute `#activity` and `tasks`.
   They all go in an `Orchid` category (see [Channels by id](#channels-by-id-in-a-category)).
3. In the Discord developer portal, create an application and a bot. Turn on the Message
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
   to copy IDs). Optionally set `NTFY_URL` there for a push fallback when Discord is down.
   The environment wins over the file, and agents never see either.


## Running it

```sh
set -a; . /path/to/orchid/.env; set +a
cd /path/to/your/project
orchid supervise                    # Discord + orchestrator
orchid supervise --no-discord       # terminal only
orchid supervise --dashboard 7420   # plus a read-only page on 127.0.0.1:7420
```

Run it on a machine that stays awake. The supervisor answers the orchestrator's permission
requests itself (see `orchestratorBash`, `workerBash` and `allowedTools` in
`orchid.config.json`, and [Agent commands](operations.md#agent-commands)), so the project
folder does not need to be trusted first, and every refusal shows up in #alerts. The board
there ends with one line of warning counts per gate. In Discord, every command is under `/orchid`, so
it never collides with another bot's: `/orchid status`, `agents`, `pause`, `resume`, `clear`,
`answer`, `next`, `streams`, `priority`. Talk to the orchestrator
in #orchestrator. Inbox items get Promote, Merge and Drop buttons in #inbox. Each stream gets
one thread in the `tasks` forum, and its agents post in #activity under the stream's name.
The thread also says when Orchid merges the stream's PR, or what the PR still waits for.

Issue and PR numbers in any post (task cards, stream threads, questions, alerts) are links
to their pages on your forge, so `PR #40` or `issue #62` opens on GitHub, GitLab or Gitea in
one tap. Only numbers marked as an issue or PR are linked; question and run numbers are
Orchid's own and stay plain.

## How you answer questions

Agents choose only the kind of question; Orchid alone decides how it looks in #inbox, the
same way every time (the mapping is in `src/ledger/questions.ts`):

| Kind (`orchid question ask --type`) | Options | In #inbox | Answer |
|---|---|---|---|
| `confirm` (default without options) | none | Approve, Reject, Answer later buttons | Approved or Rejected |
| `choose` (default with options) | 1 to 4 | a button per option, and Answer later | the option |
| `choose` | 5 to 25 | a dropdown | the option |
| `text` | none | an Answer button that opens a form | what you type |
| `poll` (with `--default`, `--expires <hours>`, optional `--multi`) | 2 to 10 | a Discord poll | your vote; when it closes with no vote, the default |

`/orchid answer id:<n> text:...` answers any of them. A single-choice poll is settled by
your vote; a `--multi` one when it closes.

Reactions never answer questions. They are two fixed shortcuts on Orchid's own posts in
#orchestrator, where Orchid adds the emoji for you: ✅ on "waits to be merged" tells the
orchestrator to merge that stream, and 🔁 on "Blocked" or "Paused" puts the task back to
ready. Stream threads in the tasks forum are tagged in progress, needs you, blocked, ready
to merge or done. Each week, with the bug report, Orchid creates a "weekly review" server
event with the week's reports in it.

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
`/orchid status` shows the project whose channel you are in, then a line for every project.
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

## Channels by id, in a category

Orchid finds each channel by name only the first time. It then saves the ids of the category,
the four channels and the tasks forum in the project's ledger and uses only those, so you can
rename channels or move them around without breaking anything.

- A saved channel that was deleted is made again, in the category. `#alerts` says which ones,
  and the board is reposted.
- New channels and channels found by name go into the category: `Orchid`, or `Orchid · <project>`
  with several projects.
- If you move a channel out of the category, Orchid leaves it there. `orchid discord setup`
  moves everything back (`--category <name>` picks the category, `--no-category` uses none).
- If the category is deleted, Orchid makes it again and puts its channels back in it.
