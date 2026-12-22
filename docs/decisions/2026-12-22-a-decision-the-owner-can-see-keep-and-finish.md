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

## An answer is for one piece of work (#708)

An answer covers the exact line, folder, effect and content of what it would lose. It is found by the
work, not by who asked: the worker that takes over has the same type, place, and task or commit, by the
supervisor's own `worker.started` record, and the earlier session has ended. A blind reviewer has no
task, so its work is the commit it checks. A Deny carries over like an Allow. Whatever differs asks
again and names the earlier question.

"Content" is the snapshot's blob of each file, or the size and time of one no snapshot keeps. It is
read again after a yes that waited. A command that runs the agent's code without a sandbox can depend
on any file, so a worker taking over must find the place as it was: its commit and every changed file.
That is not asked of the worker that goes on by itself, which is told to work on something else while
it waits: any edit would then ask the owner again. Files git ignores are not compared; reading all of
`node_modules` before every command costs too much.

A yes is spent when the command is let through, after every other check. If its undo point can't be
saved, it stays unused. A Deny changed to Allow lets the command run once.

While a reviewer's question about work it needs is open, no reviewer after reviewer is started.

Not done: matching a similar command, an answer for more than one run, and running a command for the
worker. Each would act on something the owner did not see.

## Optional cleanup never holds a check (#709)

- A reviewing or verifying agent's delete is asked about, but nothing waits for it: not the agent, and
  not the review. Refusing it outright was considered and dropped, since a check can need one.
- A line that needs the owner's yes and also records a result is sent back to be split.
- A request is withdrawn only when nothing can use its answer: the session that asked has ended, no
  other worker of the same work runs, and its task is done or dropped, its stream without a task is
  over, its review or check is recorded, or the review moved to another commit. A verifier works
  after its task is done, so only its record counts. A new worker proves nothing. The supervisor looks
  when a worker ends, at its start and on its idle timer, so Maintenance is covered. Agents started
  without a supervisor have no start record; their requests stay.
- A review ends once. A second `orchid review done` is refused, so it can't add a record or drop the notes.
