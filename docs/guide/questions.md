# Questions and messages

<!-- orchid:description How Orchid acknowledges your Discord messages and edits, Waiting on you, question types, recommended answers, owner actions, changing an answer, notes, links and forum tags. -->

## Talking to the orchestrator

Write in #orchestrator (or #inbox). Orchid reacts 👀 the moment it has your message. If the
orchestrator is busy it says so in one line ("Queued: the orchestrator is mid-turn; it reads this
next", or that Orchid is paused or waiting for the usage limit). While the orchestrator works on
your message you see "Orchid is typing…". Its answer arrives as a reply to your message, and 👀
turns into ✅ (⚠️ if the turn failed; #alerts says why). Slash commands that take longer than two
seconds show "Orchid is thinking…" at once.

Messages still waiting when Orchid restarts are not lost. After the restart they go to the
orchestrator in the order you sent them, and one line in #orchestrator says "Picked up after a
restart". A message the orchestrator was in the middle of when Orchid stopped is read again.

Edit a message and Orchid follows the edit. If the orchestrator has not read it yet, it reads the
new text instead. If it already answered your newest message, the reaction goes back to 👀 and it
revises that answer in place ("Updated for your edit"), saying what it changed or undid; when
nothing changes it only sets ✅. An edit to an older message is a correction, answered with a new
message. The orchestrator can also correct its own last answer in place (Discord shows "edited").

When the orchestrator asks you something, its answer links the question, and the question links
back to the answer that raised it.

Talking is not ordering. An idea invites exploration, a concern a discussion or a proportionate
look, "what do you think" an honest analysis that may disagree, and agreeing with its assessment
is not a go-ahead. While you discuss, the orchestrator challenges assumptions, names what follows,
checks what exists and was decided, and offers concrete requirements once the idea settles. It
files tasks, issues or cards only when you clearly mean to act, and asks in its reply when it
can't tell. Once you say to build, or clearly mean it, it plans and builds within the usual
boundaries, without waiting for formal wording.

## Waiting on you

One message pinned in #inbox lists only what blocks on you right now: the exact action (Approve or
reject, Pick one, Press **Open web over the cap**...), what it unblocks, and a link to the
question. It also lists finished streams waiting for your merge, only those you land (on local
main, by ✅; not ones Orchid or the orchestrator merges through a PR), linking their post once it
is up; one with no commit whose checks passed (finished before v0.6.3, or its last task called done
while it had no worktree of its own), naming its task to make ready again or to run tests for; a merge you approved that waits on you (a rebase under way, your files in the
way, a review correction in the inbox) with the reason and a link to its #alerts post; and
blocked tasks the orchestrator has not asked about yet, linking the stream's thread. Its count is the one the
bot's status, the board and `/orchid status` give. It is edited in place, never reposted, and says
"Nothing needs you right now" when nothing does. The bot's status shows the count ("2 waiting on
you") beside what Orchid is doing ("Working", "Paused", "Usage limit until 14:00 UTC"). Once a question has waited `questionReminderMinutes` while the
orchestrator is idle, its line gets ⏰ and you get one ping for it if it holds a task that is not
minor, a landing, a command waiting for your Allow, the first plan, a release, or an agent's
question about no task (usually a boundary, such as spending or scope, holding the orchestrator).
Polls, update offers, skill proposals and retirements, archive requests, decision merges and
questions holding a minor or finished task stay listed without a ping. This is checked again each
time, so a question whose task becomes urgent later still gets its one ping. There are no other
reminders.

## When Orchid asks

You keep the authority without being asked about everything. Agents check `orchid recall` first:
if one of your answers or a recorded decision covers the question, they act on it and cite it.
They ask only at a boundary (security, permissions, spending, a release, purpose or scope,
relaxing a required check) or when the other reading would change the design. Routine, reversible
choices inside the approved scope they settle themselves, writing down why in the plan, a stream
note or an ADR. Inbox items wait for your Promote on their card; agents do not ask about them.

An escalation is one card. When a task fails past its retry budget, or the same way three runs in
a row, Orchid asks what next on the task's card, its one notice: no #alerts post, feed line or
thread status line repeats it (the stream's thread still records which worker failed). The
diagnoser's root cause, asked with `--about heal:<task>`, is added to that card ("Finding from
<agent>"), not a second one. Only an agent working on that task can add it, and it cannot change
what you are asked: the card keeps its type, runs no command, and keeps Orchid's options in their
order; a finding only adds options after them and never removes one, so a button on the card as
it looked before still means the same choice. The finding shows as a quote, cut at 700 characters
with "(cut)", so it cannot pass for Orchid's own lines and the card fits in one message.
Escalations recommend an outcome Orchid carries out, never "I'll look at it": a failing task or
one with too many follow-ups recommends a re-plan (or the diagnoser's fix, once it has one), and
an issue the verifier could not reproduce recommends a re-plan from its finding. Looking yourself
stays an option. An answer on an escalation covers the action it named, and nothing more
([ratchets](quality.md#code-health-budgets-and-ratchets)).

## How you answer questions

Agents choose only the kind of question; Orchid alone decides how it looks in #inbox, the
same way every time (the mapping is in `src/ledger/questions.ts`):

| Kind (`orchid question ask --type`) | Options | In #inbox | Answer |
|---|---|---|---|
| `confirm` (default without options) | none | Approve, Reject, Answer later buttons | Approved or Rejected |
| `choose` (default with options) | 1 to 4 | a button per option, and Answer later | the option |
| `choose` | 5 to 25 | a dropdown | the option |
| `text` | none | an Answer button that opens a form | what you type |
| `poll` (with `--expires <hours>`, optional `--multi`) | 2 to 10 | a Discord poll | your vote; with no votes nothing is picked and it waits for you |
| `action` (with `--run "<orchid command>"`) | none | a button named for the command, Decline, Answer later | Done (with the result) or Declined |

Every card also has a Note button. You can answer by replying to the card, or with
`/orchid answer id:<n> text:...`. A single-choice poll is settled by your vote; a `--multi` one when
it closes. Nothing ever answers itself: no question has a default that runs on a timeout, and a
poll that closes with no votes stays open with its options as buttons.

**Every question says what the asker recommends.** Questions with fixed answers (confirm,
choose, poll, action) need `--recommend <answer>` and `--why "<one line>"`: an option, approve
or reject, run or decline. Without them the question is refused, with a message naming the two
flags; a text question may add them. In #inbox the recommended button comes first, marked ⭐
("⭐ Approve"), and the reason is one line under the question (a dropdown or poll names the option
in that line too). It is never picked for you: `--default` stays refused, and nothing answers
itself. The ledger records the recommendation and whether your answer took it; the board and the
status page show the rate per kind ("⭐ Recommendations taken: confirm 95% (19/20)"). Orchid's own
questions (a release, an update, a landing, a scheduled job...) recommend too. The first plan's
questions use the same cards: three text questions about the purpose, the next release and what
is out of scope, then one choose question per goal (listing its tasks) with Accept, Change and Drop
([The first plan](direction.md#the-first-plan)).

**One question per decision.** A question that restates an open one ("Question #7: ...") or has
the same `--about` key updates that card instead of adding another. Restating an answered
question is refused: the asker acts on your answer. So is a question with the same `--about`
key, kind, options and words in order (case and punctuation aside) as one you answered: it is
refused with your earlier answer. An answer counts again only in the same scope, so every amount,
file, commit, version, package or other identifier must match exactly: a yes to "$20" does not
cover "$200". If its question differs in scope, the agent asks again starting with "Changed since
#12: ..."; if not, it acts on #12's answer. Orchid's own approvals for one command, terminal run,
landing commit or ratchet exception, and every action question, are never reused. Questions never ask you to run a command.
Only Orchid's own fixed words may name one (the doctor check for a held sandbox); words it quotes from a worker,
a tool's error or the repo are left out of the question when they ask you to run something. That holds for
every part you see: the text, options, recommendation, its reason and what it unblocks.
Owner-only commands (`--force` over the stream cap or a gate, promote, setting a release goal, release) come
as an action question, and pressing its button runs the command as you (only `DISCORD_OWNER_ID`
can), then shows the result on the card. If it fails, the card says why and stays open. It runs
once: a second press while it runs, or after it ran, is refused; changing a done action's answer
goes to the orchestrator to undo.

**Command approvals.** A destructive command, or any command past reading in restricted mode,
is its own question ([The agent sandbox](sandbox.md)). The question quotes the exact command and
has two buttons, Allow and Deny. Allow covers that one run; the next run asks again. It is used only once
the command is let run: until then it stays yours to give, whatever stops the worker or Orchid. If you change it
to Deny before the command starts, it doesn't run. These are the only questions that quote a command,
because the command is what you decide on.

- **You see all of it.** The question holds every line of the command, its folder and what it does.
  Secrets are replaced by a marker that says so, and characters that would be invisible are written
  out (`<U+200B>`). In Discord a command too long for one card is posted above the card, in parts. A
  command over 10,000 characters is not asked about: the agent is told to split it. Nor is one whose
  redacted secret holds a space, a line break or shell syntax, since that could be a command of its
  own: the agent is told to take the secret from an environment variable or a file. Nor is one whose
  marker would hide which program it runs, or the name of a file or folder that is there (a folder
  called `sk-learn-experiments-2026` looks like a key): the agent is told to name it another way.
  When a command would lose more files than the question names, it says how many more there are, and
  `orchid question show <id>` lists them all.
- **Your answer outlives the worker that asked.** Stopping Orchid to answer ends that worker. The one
  that takes over the same task, or the same commit under review, is given your answer: an Allow for
  the same line, folder and files, once; a Deny as a Deny. If something differs, nothing
  runs, and you are asked again with what changed, by name, and the earlier question's number. The agent
  is told the same. What is compared:
  - For a delete, the files it would lose. This holds for the worker that asked too, and also while the
    command waits for you. Losing less than you saw, since the rest was committed, needs no new answer.
  - For a delete whose files Orchid can't name before it runs (`rm ./*.tmp`), everything in its folder,
    for the worker that asked too. Any edit there asks again, so the agent is told to name the files.
  - For a command that runs without a sandbox, so for every command in restricted mode, another worker
    must also find the folder as the last one left it, and each file the command names, such as
    `build.js` in `node build.js`, as it was when you were asked; one that was not there yet counts as
    changed once it is. A pattern, such as `src/*.ts`, names no one file. When Orchid was killed, nothing
    says how the folder was left, so all of it is compared with how it was when you were asked. A
    reviewer's or verifier's folder is made anew for each, so it only has to be as the one that asked found it.
  - For a line that acts on git's history, such as `git tag` or `git push`, another worker must also find
    the same commit, branch and tags as when you were asked. Lines that only touch files, such as
    `git clean`, are not held to that, and a script that runs git itself is not seen as such a line.

  The worker that asked may change anything but what its command would lose while it goes on, **the script
  it runs included**: your Allow still covers its command. In restricted mode, answer with that in mind.

  "The folder" leaves out your own `.claude/settings.local.json` and `CLAUDE.local.md`, which Orchid
  copies there, and the files `.gitignore` names, such as `node_modules`, even a committed one,
  though a delete whose files Orchid can't name also counts `.env` files. A file too large for a snapshot
  counts as the same while its committed content, or its size and times, are the same. In a git repository
  inside the folder, a submodule too, every file is compared by its size and times, ignored or not.
- **A file that keeps changing doesn't keep asking you.** When what a command would lose changed after
  your Allow, such as a log still being written, the agent is told which files, and to stop what writes
  them or to name files that stay. After two such Allows you are asked again only once two tries in a
  row find the same files.
- **`orchid question show <id>` says what came of it:** waiting for you, allowed and not run yet, ran
  once, denied, or withdrawn and why, with the question that replaced it if one did.
- **A review never waits for a cleanup.** When a reviewer or verifier asks to delete something, the
  question says the review does not wait for it, in restricted mode too when the line does nothing but
  delete. Unanswered or denied, the files stay.
- **Requests nothing can use any more go away.** Once the worker that asked has ended and its task is
  done or dropped, or its review is recorded or replaced by one of a newer commit, Orchid withdraws
  the request, so it no longer counts as waiting on you. The question and the reason stay in the
  ledger. A reviewer of finished tasks starts when they are done, so its request stays until they are
  reviewed or work on them begins again. A new worker on the same work withdraws nothing, and while one
  runs its request stays. No other kind of question is touched.

**Only you answer.** An agent's `orchid question answer` is refused, and a gate reads only
answers recorded as yours; see [Who may do what](authority.md).

**After you answer**, the card shows the answer as a badge (✅ Approved, ❌ Rejected, ✅ Done...);
there is no separate confirmation message. For `questions.changeWindowMinutes` (5) it keeps a
Change answer button: the new answer replaces the old, and if Orchid already acted on the old
one, the orchestrator undoes it the git way (a revert PR, a branch restored from its recorded tip,
a release superseded by a new one) and links what it did. After that the button goes; reverting
an older decision is a new request in #orchestrator. For `questions.noteWindowMinutes` (10), Note
and replies in a thread on the card add a note that reaches the orchestrator with the answer;
later, what you write there goes to the orchestrator as a new message.

Reactions never answer questions. They are two fixed shortcuts on Orchid's own posts in
#orchestrator, where Orchid adds the emoji for you: ✅ on "waits to be merged" has Orchid
merge that stream into main ([how](merging.md#without-prs-your-yes-and-orchid-merges); where streams
land through PRs Orchid merges them without asking), and 🔁 on "Blocked" or "Paused" puts the task back to
ready; the post is edited to say so. Each week, with the bug report, Orchid creates a "weekly
review" server event with the week's reports in it.

## In the terminal

Without Discord (`orchid supervise --no-discord`) the supervise window is where Orchid tells you
what it needs. It shows progress only. Stop it with Ctrl+C before answering, then restart the
same command. Use `orchid question list` for unanswered questions. For setup you can also
[review a single written brief](direction.md#the-first-plan) with `orchid plan brief <file>`.

Each new question is printed once, in a block set apart by blank lines whose every
line starts with `>>`: the question, the kind of answer (yes/no, a choice, a typed answer, a poll,
or a command to run), the recommendation and why, and the exact command for each answer:

```
>> [linkcheck] Orchid needs you: question #4, yes/no
>>   | Ship the site?
>>   Why: The checks pass.
>>   Answer with one of:
>>     orchid question answer 4 Approved   (recommended)
>>     orchid question answer 4 Rejected
>>   Orchid is running, so it cannot tell your command from an agent's. Stop Orchid (Ctrl-C in its window; its agents stop with it), run the command, then start it again: orchid supervise --no-discord
```

While Orchid runs agents, a command typed in a terminal cannot prove it is yours
([Who may do what](authority.md#while-orchid-runs-agents)), so for now an answer waits until
Orchid is stopped: stop it, answer, start it again. Questions, answers and tasks are in the
ledger, so the restart loses none of them. Each start prints the questions still open, once, in one block.

The window states where things stand for you at start and whenever it changes, in one of five
states: Working, Waiting on you (with how many things wait, naming the first), Idle, Paused or
Blocked (also when usage pacing holds ready work back), each with how many things wait on you, for example `[demo] state: Waiting on you (1): question #4 "Ship the site?".` It is the
owner's state, not whether the orchestrator's session runs: `orchid status` leads with the same
line, and the dashboard and Discord's `/orchid status` show it too (`src/owner/snapshot.ts`).

Other lines that need you (a halt, a pause from an earlier run) start with `>>` too. Routine lines
stay one line each: a refused agent command and the context-window note print a short line that
names Orchid's log (`supervise.log` in Orchid's folder), where the full text goes; the ledger keeps
each refusal with its reason. A refusal's line names the setting in `orchid.config.json` that
would allow it, when there is one. No other line in the window starts with `>>`.

The asker's words are quoted line by line with `| `, and the recommendation and its reason stay
on their label's line, so nothing an agent writes can look like one of Orchid's own lines. No
command you copy ever contains an agent's words, since no quoting is safe in every shell (bash,
zsh, fish, PowerShell): a choice is listed as `Choice 2: <its text>` and answered by number,
`orchid question answer 7 --choice 2 --of r812` (repeat `--choice` for a poll that takes
several), a typed answer gets a placeholder, and an owner action's command is printed only when
every word of it is plain. `--of` names the question's revision when it was printed (its last
ask or update in the ledger, which no agent chooses): if the question is asked again before you
run it, whatever changed, nothing is recorded and Orchid says what the choices are now. The answer says back which option it recorded ("#7 answered:
beta"). With Discord, a `--choice` typed in a terminal becomes a confirm card that names the
option the number means, and Run refuses if the choices changed in between. A question with a control character (an
escape sequence, a carriage return, a zero-width or direction mark, a Unicode line separator) is
refused when it is asked; the question's text may break lines with plain newlines only. A question asked again
with new text or choices is printed again, marked "(changed)".

`orchid question list` (or just `orchid question`) prints the open questions with the same
commands, from any terminal. It only reads, so agents may run it too; only you answer.

## Links and tags

Messages about a question, task, stream, PR or issue link to it: jump links to earlier Discord
messages and forum threads, and the forge's issue and PR pages (GitHub, GitLab or Gitea).

Every post in the tasks forum has a state tag (inbox, planned, ready, running, in review, blocked,
paused, built, landed, verified, dropped; for streams in progress, ready to merge, landed) and a
kind tag (fix,
feature, maintenance, foundation, spike). A post with a question waiting on you is tagged needs
you. Orchid re-tags older posts when it starts, and removes the tags it no longer uses (done,
waiting) so the forum stays within Discord's 20. Finished work is tagged as far as it has got:
[built, landed or verified](honesty.md). The orchestrator's answers are checked before they are
posted: a claim that work is fixed or landed carries its proof, or gets a note such as
"(#12: built, not landed yet)".

<!-- orchid:verified 2026-12-05 -->
