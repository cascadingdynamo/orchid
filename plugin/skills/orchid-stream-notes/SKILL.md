---
name: orchid-stream-notes
description: Add a lasting lesson to a stream's notes (conventions, pitfalls, decisions for its area). Use when you learn something the next agent in this area must know.
---

# Update a stream's notes

Every fresh agent in a stream reads `.orchid/streams/<stream>/NOTES.md` first (`orchid stream notes <stream>` prints it). It stays under
about 150 lines, so only what will still matter next week goes in.

Good notes:
- A convention: "Operations live in src/ops/, one file each, with an apply/refuse/undo test."
- A pitfall: "The timeline tests need `TZ=UTC`; they fail at midnight otherwise."
- A decision and its reason: "Kept the old parser for .srt; the new one drops styling."

Not notes: progress (that is the handoff), anything in CLAUDE.md already, and guesses.

Add one with `orchid stream note <stream> "<the note>"`. If the file is getting long, merge
two old notes into one rather than adding a third.
