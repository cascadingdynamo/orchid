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

## An answer is for one piece of work (#708)

An answer covers the exact line, folder, effect and content of what it would lose. It is found by the
work, not by who asked: the worker that takes over has the same type, place, and task or commit, by the
supervisor's own `worker.started` record, and the earlier session has ended. A blind reviewer has no
task, so its work is the commit it checks. A Deny carries over like an Allow. Whatever differs asks
again and names the earlier question. While a reviewer's question about work it needs is open, no
reviewer after reviewer is started.

Not done: matching a similar command, an answer for more than one run, and running a command for the
worker. Each would act on something the owner did not see.

## Optional cleanup never holds a check (#709)

- A reviewing or verifying agent's delete is asked about, but nothing waits for it: not the agent, and
  not the review. Refusing it outright was considered and dropped, since a check can need one.
- A line that needs the owner's yes and also records a result is sent back to be split.
- A request is withdrawn only when nothing can use its answer: the session that asked has ended, and
  its task is done or dropped, or its review or check is recorded, or the review moved to another
  commit. A verifier works after its task is done, so only its record counts. A new worker proves
  nothing. The supervisor looks when a worker ends, at its start and on its idle timer, so Maintenance
  is covered. Agents started without a supervisor have no start record; their requests stay.
- A review ends once. A second `orchid review done` is refused, so it can't add a record or drop the notes.
