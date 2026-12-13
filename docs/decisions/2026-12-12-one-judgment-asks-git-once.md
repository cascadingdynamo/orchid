---
description: Read before changing how the done gates read git, or adding a gate that reads the branch's base or changes. One task-move judgment asks git each read once (sharedReads in gate-read.ts), dropped at the first other git.
topic: done gate git reads cost performance merge-base shared reads cache checkMove
areas: src/git/gate-read.ts, src/git/process.ts, src/ledger/gates.ts
status: active
---
# 2026-12-12: One task-move judgment asks git each read once

Issue #662. Every done gate (bugs, spec, identity, ratchet, docs, modularity, comments, selfcheck)
works out the branch's base and changes for itself, through src/git/gate-read.ts. One `orchid task
done` started 93 git (merge-base 5 times, the ref checks 5 times each); a sync task's done 105.

**Decided:** checkMove runs inside `sharedReads`: each gate-read question (folder and args) is asked
of git once for the judgment, and a repeat gets the first answer. Not the issue's preferred shape
(work out base and files once and pass them to each gate): the gates ask different questions of
different bases (the config's base, the stream's start, the merge with main), so passing them
would change eight gate signatures and still miss the reads they share. Sharing at the one reader
removes every repeat, including ones a future gate adds.

**Never stale across a write:** the shared reads live for one checkMove call only (the judgment makes
no git writes: it writes only ledger settings and the plan template, and Orchid's own record is made after it, #638), and they are dropped as soon as any
other git starts in the process (a commit, a merge, a fetch, a checkout), counted where every git
starts (src/git/process.ts). Only answers are kept; a failure (a lock, a timeout) is asked again.
A git another process runs during the judgment is not seen, as before: the gates already read at
different moments.

Result: 93 to 56 git and about 1.3 s to 0.7 s per done in test/ledger/done-git-reads.test.ts; a
sync task's done 105 to 70. The guard is that test: it fails if a judgment asks git the same
question twice, or a worker's done starts more than 60 git.
