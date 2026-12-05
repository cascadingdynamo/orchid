---
description: Files the owner attaches in Discord are saved under .orchid/attachments/ and listed by path, type and whether the orchestrator can view them.
topic: discord attachments
status: active
areas: discord
---
# 2026-12-05: Owner attachments are saved and listed by path

The owner asked (2026-12-05) that screenshots, logs and other files sent in Discord reach the
orchestrator; before, only the text did. Then: add PDFs to what it can view, save every type
under the size cap, never unpack archives, and say per file whether it can be viewed.

- Every attachment under 20 MB on an owner message in the project's channels (#orchestrator,
  #inbox, replies to cards, question threads) is saved to `.orchid/attachments/<message id>/`.
  Over the cap: one reply naming the file and the cap. 📎 joins 👀 once saved.
- The relayed message lists each file's absolute path and type. Images, PDFs and text files say
  "open it with the Read tool"; video, archives and other binaries say it only knows they exist
  and must not unpack or run them unless asked.
- **Paths, not image blocks.** The Agent SDK's user message takes content blocks, so images could
  go inline. Paths were chosen because the owner queue keeps text across a restart (paths survive
  as they are, a pending image block would need its own store), and the Read tool views images,
  PDFs and text the same way, while inline blocks would cover only images.
- The paths are part of the relayed text, so the owner queue and the edit rules apply unchanged:
  an edit that removes a file relays the new list. Files are downloaded once per message.
- Folders older than 30 days move to `.orchid/archive/attachments/` (archive, never delete),
  checked at most daily.
