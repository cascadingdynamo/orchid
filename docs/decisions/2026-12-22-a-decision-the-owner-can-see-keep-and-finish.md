---
description: A command approval shows the whole command or is not asked; the owner's Allow or Deny reaches the worker that takes over the very same work, once; a review never waits for an optional delete, and a request nothing can use any more is withdrawn with its reason (#707, #708, #709).
topic: command approval question whole text redaction restart replacement reviewer deny carry-over cleanup scratch withdraw obsolete waiting on you
status: active
areas: src/authority, src/streams, src/supervisor, src/hooks, src/discord, src/ledger, src/cli
---
# 2026-12-22: A decision the owner can see, keep and finish

## Why

Without Discord the owner answers by stopping Orchid. Each decision has to survive that: they must see
what they decide, the answer must reach the work it was for, and nothing may wait on them once the
work is over.

## The whole command, or no question (#707)

The question used to cut a long command. Now it holds all of it, redacted, with invisible characters
written out. Discord's limit is a matter of layout, so a long one is posted above its card in parts.
Past 10,000 characters nobody reviews a command: the agent is told to split it. `orchid question show`
lists every file a command would lose and what came of the question. A shortened line anywhere ends in `…`.

A redaction can cover more than a secret: a key header with no end hides the rest of the line, and
`TOKEN="$(…)"` hides a command. So nothing is asked when the hidden text has a space, a line break or
shell syntax in it. That also refuses some harmless passwords; the way out is a variable or a file,
which keeps the secret off the line. An Allow v0.7.0 got for a command it cut short does not count.

A redaction can also hide a name: a folder called `sk-learn-experiments-2026`, or the script in
`bash token=pwn.sh`. When a hidden value is, or is part of, the program's name or that of a file or
folder that is there, the owner is not asked to decide on `[redacted]`. The agent is told to name it
another way. A secret that names nothing is still redacted and asked about.

## An answer is for one piece of work (#708)

An answer covers the exact line, folder and content of what it would lose, or less. It is found by the
work, not by who asked: the worker that takes over has the same type, place, and task or commit, by the
supervisor's own `worker.started` record, and the earlier session has ended. A blind reviewer has no
task, so its work is the commit it checks. A Deny carries over like an Allow. Whatever differs asks
again and names the earlier question.

"Content" is the snapshot's blob of each file, or the size and times of one no snapshot keeps. It is
read again after a yes that waited.

Every reader of what is uncommitted goes through one function (`changedIn`), where an unreadable place
means that anything may be lost. Before, only deletes read it so, and `git checkout -- <file>` ran unasked.

A command that runs without a sandbox, as each does in restricted mode, can depend on any file, so a
worker taking over must find the place as the last one left it. Each worker is told to work on something
else while it waits, to commit and to end, so comparing with the time of the question lost the yes at
every restart. When a session closes, for whatever reason, and leaves a request behind, Orchid takes one
snapshot of its place and records it (`approval.left`). When Orchid itself was killed there is no such
record, and the time of the question counts. When that snapshot fails, what the worker's last command
found stands in: work done since is then asked about, never missed. A reviewer's or verifier's place is
made anew for each, so there the place as the asker found it counts too. How a worker found its place is
looked at before its session starts, since Claude Code may let it edit without asking Orchid. Two things are always compared with that time: what a line
acting on history finds, and the files the line names, since those are what the owner looked at; one
that was not there then, they never saw. A
pattern names no one file: holding `eslint src/*.ts` to each file it matches would lose the yes to
ordinary work.
None of this is asked of the worker that goes on by itself, as in v0.7.0, so it may change even the
script its command runs. The place is:

- The snapshot's tree: the files as they are, committed or not.
- Each file too large for a snapshot: HEAD's object if that is its content, or its size and times.
- Each git repository inside the place, a submodule too: the size, times and inode of every file but
  its `.git`. Orchid runs no git in one, so files that repository ignores count as well.

Files git ignores in the place itself are not compared; reading all of `node_modules` costs too much.
Nor are the owner's own settings files, which Orchid copies in at each start.

A line that acts on history (`git tag`, `git push`, `gh`, code that calls git) must also find the same
commit, branch and tags, in the repositories inside the place as well. `git clean`, `git checkout -- <file>`
and the like only lose files, which are compared already, so other work may be committed meanwhile. Orchid
reads this from the line: a script that runs git itself is not seen, and its yes is for the files only.

A delete whose files Orchid can't name (`rm ./*.tmp`, a list piped in) could take a file made after the
yes. There the whole place counts, with its `.env` files, for the worker that asked too. The question
and the reply to the agent both say to name the files instead.

A log being written changes after every yes. The changed files are named to the agent, with the way
out: stop the writer, or name files that stay. After two yeses lost this way the owner is asked again
only when two tries in a row find the same files.

A yes is used when, and only when, the ledger says the command was let through (`approval.used`, or
`undo.saved` from v0.7.0's hook). Nothing marks it earlier, so a crash or a kill at any moment before
leaves it unused. One ledger transaction, after every other check, reads the answer again, checks that
it is still an Allow with no run on record and that the session is still open, and records this run. So
an ended session, an answer changed meanwhile, or a second process gets no run. When the place can't be snapshotted,
a command that would lose work is refused before anyone is asked. So is one that would lose something in a
folder Orchid can't list: git leaves that out of a snapshot with only a warning. The agent is told to make
the folder readable first. If its undo point then can't be
saved, the yes stays unused. A Deny changed to Allow lets a command that never ran run once.

An unused yes from v0.7.0 kept less about what it was for. Where that matters it is asked about again,
and the question says so.

While a reviewer's question about work it needs is open, no reviewer after reviewer is started.

Not done: matching a similar command, an answer for more than one run, and running a command for the
worker. Each would act on something the owner did not see.

## Optional cleanup never holds a check (#709)

- A reviewing or verifying agent's delete is asked about, but nothing waits for it: not the agent, and
  not the review. In restricted mode, where any command may need a yes, that goes for a line that does
  nothing but delete. Refusing it outright was considered and dropped, since a check can need one.
- A line that needs the owner's yes and also records a result is sent back to be split.
- A request is withdrawn only when nothing can use its answer: the session that asked has ended, no
  other worker of the same work runs, and its task is done or dropped, its stream without a task is
  over, its review or check is recorded, or the review moved to another commit. A verifier works
  after its task is done, so only its record counts. A reviewer of finished tasks does too: its request
  ends with their reviews, with new work in the stream, or with the stream. A new worker proves nothing. The supervisor looks
  when a worker ends, at its start and on its idle timer, so Maintenance is covered. Agents started
  without a supervisor have no start record; their requests stay. A worker with neither a task nor a
  stream has no work that can be over, so its request stays too.
- A review ends once. A second `orchid review done` is refused, so it can't add a record or drop the notes.
