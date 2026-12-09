---
description: Read before changing how snapshot changes are listed (src/backup/snapshot.ts snapshotChanges) or what the delete checks count as uncommitted work. A file whose lines differ from HEAD only by CR at their end is not a change.
topic: snapshots line endings crlf windows delete checks
areas: src/backup
status: active
---
# 2026-12-09: A change of line ends alone is no change

Bug #320. Under `core.autocrlf` (Git for Windows' default) or an `eol=crlf` attribute, a checkout
writes LF blobs to disk as CRLF. Snapshots store the bytes on disk exactly (backup.git's git has no
autocrlf), so every such file differed from HEAD and counted as modified: the delete checks asked in
places nobody had touched, and listed files nobody edited.

**Decision.** `snapshotChanges` compares with `--ignore-cr-at-eol`, still in one git process. A
modified file whose lines are the same once a CR at their end is ignored, with its mode unchanged,
is left out. A recent git leaves such a file out of the list itself; an older one lists it with
0 lines added and 0 removed, and Orchid leaves it out. The rule is the same on every host, so a
change of line ends alone is never reported, whoever made it. What a snapshot stores is unchanged,
CRs and all, and restoring brings back the exact bytes. A binary file and a mode change still count.

**Rejected.** Reading the worktree's own autocrlf and attributes: that config is the agents' to
write, and git run by Orchid must not read it (the snapshot module's rule). Converting the stored
bytes: a restore must give back what was on disk.
