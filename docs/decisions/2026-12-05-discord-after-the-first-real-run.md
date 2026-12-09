---
description: Owner messages acknowledged, one Waiting on you message, one question per decision, owner actions as buttons, no silent defaults, links, tags, edits and answer changes in windows.
topic: discord questions acknowledgement owner actions
status: active
areas: src/discord, src/ledger
---
# 2026-12-05: Discord after the first real run

The owner accepted nearly everything in the first real run on purpose. In about two hours there were 20
questions, several restating earlier ones by number, two asking for a `--force` shell command (the owner
is remote and avoids the terminal), and a maintenance poll that picked for them when nobody voted. "It
was hard to know when it was stuck on something that needed me, and what exactly it was", and with no
sign that Orchid had read a message, it felt slow.

- **Acknowledgement** (src/discord/acks.ts): 👀 at once, one "Queued:" line when the message waits,
  typing while the orchestrator works, the answer as a Discord reply, then ✅. The supervisor's
  `sendFromHuman` returns a ticket (started, done, edit) so this needs no polling. A turn Orchid
  interrupts itself puts the owner's message back at the front instead of losing it.
- **Waiting on you** (src/discord/waiting.ts): one pinned #inbox message, edited in place, plus the
  bot's status. The supervisor's reminder became a ledger event; the bot turns it into ⏰ on the item
  and one ping, never an alert.
- **One question per decision** is a ledger rule (`planAsk` in src/ledger/questions.ts), so every path
  obeys it: restating an open question by number or sharing its `--about` key updates it; restating an
  answered one is refused; the CLI and a checkpoint are one asker. The duplicates came from
  `orchid checkpoint --question` restating `orchid question ask` questions in the same minute.
- **Owner actions** (src/ledger/owner-actions.ts): a question may not ask for a command. Owner-only
  commands are a registry of narrow matches; an `action` question shows a button that runs the command
  in-process as the owner (no agent role in the environment). To add one, append an entry.
- **No silent defaults**: polls have no default; no votes means nothing is picked and the card offers
  the options as buttons. No other question kind acted on a timeout.
- **Links** (src/discord/links.ts) in one place: jump links and the forge's issue and PR pages
  (`issueUrl`, `pullUrl` on each forge).
- **Forum tags** (src/discord/forum-tags.ts): maps typed over every status, plus a kind tag; 18 tags,
  under Discord's 20.
- **Confirmations**: an answered card shows a badge (✅ Approved, ❌ Rejected); presses send no
  "done" reply, only problems or next steps. The discord.js adapter acknowledges silent presses.
- **Edits and changes**: the owner's edits follow the message (replace while queued, revise the newest
  answer in place, a correction otherwise); the orchestrator corrects its last answer with
  `[edit-last]`. Change answer lasts `questions.changeWindowMinutes` (5): an acted-on answer is undone
  the git way (revert PR, restored branch, superseding release), never by rewriting history; later,
  reverting is a new request. Notes attach for `questions.noteWindowMinutes` (10); later words are new
  input for the orchestrator.

Every consumer of an answer (the supervisor's relay, the daemon's loops, the gates) reads it through
`consumeAnswer` (src/ledger/answers.ts), which marks it acted on, so a change inside the window always
becomes an undo request. Relayed owner messages are kept in the ledger (`relay:<id>`, `reply:<id>`,
`relay.latest:<channel>`), so edits are still followed after a restart. Messages the orchestrator has
not finished answering are kept too (`owner.queue`, src/discord/owner-queue.ts): an entry is removed
when the turn that read it ends, and stays when Orchid stops mid-turn. On start they are sent again in
order, still editable, with one "Picked up after a restart" line in #orchestrator. Delivery is at least
once: a turn cut off by a stop is read again.

Migration 6 adds `subject`, `action`, `unblocks`, `acted_at` and `notes` to questions.

## Amended 2026-12-08: answers are reused narrowly (#285 F2, F3, F5; #295 review)

The owner approved reusing answers (#285) with refinements that bind every rule here: an earlier
answer settles a later question only where scope and circumstances are equivalent, and a narrow
approval never becomes standing permission.

- **Repeats (F2).** An answered question is a repeat only when the words are the same (order, case and
  punctuation aside) and every circumstance-bearing token matches exactly: backticked code, and words
  with a digit, `/`, `.`, `@`, `$`, `_`, `-` or an inner capital (amounts, files, SHAs, versions,
  packages, identifiers). A 0.6 word overlap counted "$20" and "$200" as one question. The open-question
  merge by wording needs the same tokens too. The refusal asks the agent to check: a question that
  differs in scope asks again with "Changed since #n:"; the same question acts on #n's answer.
- **Shared heal cards (F3).** Only an agent the ledger binds to the card's task (its diagnoser or
  worker) may add a finding to `heal:<task>`; anyone else, the orchestrator included, is refused. A
  finding keeps the card's kind, adds no command, and keeps Orchid's options in their order (new ones
  after), since buttons carry an option's index and a click on the old card must mean the same choice.
  The card says "Finding from <agent>", and `question.updated` records who updated it.
- **Reminders (F5).** An agent's question with no task pings: it is usually a boundary question that
  holds the orchestrator, and `--unblocks` is optional. Polls, quiet tags and minor or finished tasks
  stay quiet. Whether a question pings is decided on every look, so one that becomes urgent still pings once.
- A ratchet exception granted by an escalation's "Grant an exception" records that question, and is
  withdrawn if the owner changes the answer within the change window, like any other granted exception.
