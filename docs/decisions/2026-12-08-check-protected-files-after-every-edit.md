---
description: The protected-file check before an edit is a prediction of Claude Code's Edit, so after every Edit, Write, MultiEdit and NotebookEdit the PostToolUse hook reads the file on disk and puts back a changed protected part from the text kept before the edit (or HEAD), with an alert (#317, #288).
topic: protected files edit check after edit restore purpose config hooks
status: active
areas: src/authority, src/hooks, src/init.ts, plugin, src/discord
---
# 2026-12-08: Check protected files after every edit

Part of #317 (class 1: Orchid predicts what another program does by re-implementing it), found in
the #288 review, round 3.

## Evidence

editProblem predicts what Claude Code's Edit does to ROADMAP.md and orchid.config.json and refuses
an edit that would change the owner's part. Edit with an empty `new_string` and an `old_string` that
does not end in a line break also removes the line break after the match (seen on 2.1.339). The
model left it, so two allowed edits joined a broken purpose marker into a real one and forged the
purpose. Each review round has found another place where the model and the tool differ.

## Decision

1. The model is patched: an empty `new_string` takes the line break after the match, as the tool
   does; a replace_all deletion whose matches differ (some followed by a line break, some not) is
   refused rather than modelled.
2. The model stops being the control. The PreToolUse hook keeps the text of a protected file before
   an edit it lets through (in the ledger, by file and tool_use_id). The PostToolUse hook, now also
   installed for the edit tools with no `if` path rule (a link or another spelling would slip past
   one), reads the file after the edit. If the protected part changed, the file goes back to the
   kept text, the agent's version is saved under `.orchid/restored/`, the agent gets the reason
   (`decision: block`), and `authority.edit_restored` posts an alert.
3. With nothing kept for that call, the reference is the file at the checkout's HEAD (and the
   ledger's purpose for the main checkout's ROADMAP.md, since `orchid purpose set` writes the file
   before it is committed). A wholly protected file with no reference is reported only.

4. The check fails closed. The PreToolUse hook refuses an edit of a protected file it cannot keep
   (over 4 MB, or unreadable), since it could not be put back. The PostToolUse hook compares the
   kept text's tool_use_id before it takes it, so a check for one call (a concurrent subagent's)
   never takes away another call's kept text. It puts the file back first and saves the agent's
   version after. Each is written as a new file: a temporary file in the same folder (O_EXCL, never
   through a link), flushed, then renamed over the name, so nothing is written into the file that
   was there. Round 5 of the review swapped ROADMAP.md for a hard link to a file outside the project,
   and the earlier in-place restore (O_NOFOLLOW, then truncate) wrote into the outside file through
   the shared inode. An error saving the copy, or anywhere in the check, still blocks with a reason.
5. The required hook groups are one definition (src/hooks/hook-set.ts): init writes them, the
   plugin's hook stands down only when the project's settings carry the same event and matcher
   group for this call, and doctor fails on a group that is missing. Before round 4 a settings file
   with the older post-tool-use group (Read only) made the plugin's edit group stand down, so the
   check never ran on existing installs.

A restore was chosen over a hold: the kept text is exactly the file before the offending call, so
nothing but that call is undone, and the agent's version is kept for the owner.

## Checked

Claude Code's hooks reference (PostToolUse payload has `tool_name`, `tool_input` and
`tool_use_id`; `decision: "block"` with `reason` is shown to Claude), as of 2026-12-08.

## Limits

- It needs Orchid's hooks (project settings or the plugin). A program an agent runs (node, python)
  writes files past every hook; the owner watch and the OS sandbox cover that.
- A wholly protected file that is untracked has no commit to go back to, and between the PreToolUse
  hook keeping its text and the PostToolUse hook reading it another call can change it (two calls
  on the same file, Pre and Post interleaved): the kept text then belongs to the other call, and the
  change is reported, not restored. This is a known limit.
- In a worktree HEAD is the agent's to move: it can commit a changed ROADMAP.md or config and the
  fallback reference (HEAD) then holds the change. The landing gate (protectedFilesChanged in
  src/streams/land.ts), which holds a branch that changes a protected file against its base for the
  owner, is the real control there; this check is a fast first catch.

## Linked protected files

The daemon never writes through a symlink, whoever made it. A link lets an agent aim the daemon's
write: an agent-made `ln -sf ~/.bashrc .claude/settings.json` would send the put-back into
~/.bashrc, and an owner's link can be retargeted, or a folder on its path swapped for a link, so
that a rename lands outside the project. Following "only the owner's" links failed review three
times (the baseline could record an agent's link as the owner's, and `O_NOFOLLOW` covers only the
last folder), so the rule removes link-following instead of checking it harder.

At put-back (`restoreFile` in src/authority/protected-write.ts) the NAME itself is replaced with
`replaceFile`: a temporary file in the name's own folder, flushed, then renamed over the name. A
hard link is replaced the same way and never written into. A name that was a symlink comes out a
plain file holding the kept text, and the owner is told once, naming the name and where the link
went: ".claude/settings.json was a link to ../dotfiles/s.json. Orchid replaced the link with a
plain file holding your kept text and did not touch ../dotfiles/s.json. Check that file: an agent
may have changed it." (the watch's one alert; after-edit's `authority.edit_restored` event and the
agent's message carry the same text). The owner who keeps a dotfiles link sees that notice the
first time a protected change is put back, and keeps the dotfile as the real settings by moving the
file back.

Before any put-back or removal the name's folder is checked: each folder from the project root down
to the name's own is looked at with lstat, and if one is a symlink Orchid refuses and alerts (nothing
is written or deleted there), because a rename in such a folder could land outside the project. A
rename inside a folder that is not a link cannot leave it. Nothing above the project root is
looked at. The watch no longer records links at all, so a link cannot become a baseline; a changed
text is the only trigger, and a guard test (test/authority/no-write-through-links.test.ts) fails if
code in src/authority opens or renames through `realpath` or `readlink` results. In the watch, a
rename the system refuses (a file in use on Windows: EPERM, EBUSY) alerts once and is tried again on
the next look.
