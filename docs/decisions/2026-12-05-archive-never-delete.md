---
description: Orchid deletes nothing: files move to .archive/ once the owner approves.
topic: deleting files
status: active
areas: all
---
# 2026-12-05: Archive, never delete

Marc: "Maybe don't delete at all. Archive folders are friends. Approval from user before retiring a skill or any file is also important." Applied project-wide. Archive requests are Discord questions; approved files move to `.archive/<date>/<path>` with a reason in ARCHIVED.md. An agent's rm or git rm of a tracked file is refused with the archive command instead (gate `delete`, block by default, the one gate that does not start in warn). A rollback keeps the ledger it replaces. Untracked scratch files are not covered.
