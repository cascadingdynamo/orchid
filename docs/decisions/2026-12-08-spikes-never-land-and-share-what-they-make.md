---
description: A spike is a short exploration task in a stream of its own; it never lands (no push, no PR, no merge, no merged record), passes ready with a Scope and done with a finding, gets one notice at its budget and is never stopped, and shows the owner what it made with orchid share in its own thread; files with secrets are refused, and so are common ways a page reaches other hosts (best effort) (#136).
topic: spikes exploration never land share artifacts
status: active
areas: src/streams, src/ledger, src/discord, src/cli, src/hooks, src/orchestrator, plugin
---
# 2026-12-08: Spikes never land, and share what they make

Issue #136 (the owner, 2026-12-07; artifacts widened the same day). The goal: resolve
uncertainty with the cheapest effective method before committing production resources.
Exploration before commitment, light, interactive, iterative, isolated, knowledge over code, an
explicit transition, disposable by default.

## Evidence

A spike was only a task flag (`task.kind:<id>=spike`) that skipped the ratchets and the spec.
Every other gate still ran, and once its ratchets passed, its stream was pushed, got a PR and
merged on its own (`spikeHold` let it through; `landReady` opened the PR). So spike code could
land on main, the opposite of the owner's "spike code never lands". Nothing told the orchestrator
when to spike, and pictures were the only way to show the owner something.

## Decision

- **One predicate, every landing path.** `isSpikeStream` (src/streams/spike.ts): a stream
  holding a spike task. `openStreamPr` refuses before the push, `mergeStreamPr` and
  `landStream` before asking the forge, `landReady` skips it, and `orchid stream update
  --status merged` refuses it, `--force` included. `spikeHold` is gone.
- **A stream of its own.** One check (`kindMix`) refuses to mix a spike with normal work in a
  stream at `task add`, `task kind`, `task spike` and `stream open`; routing by area skips
  spike streams. Otherwise normal work beside a spike would never land either.
- **Lighter gates, existing states.** Ready needs only the plan's Scope. Done skips the
  production gates and needs one recorded finding (`orchid task done <id> --finding`, or a
  `Finding:` line in the stream notes), reported under the existing `evidence` gate. No new
  gate and no new state: when every task is done or dropped, the stream is dropped (it never
  merges), its branch archived here as `refs/archive/<branch>` (not pushed), its slot freed.
- **Budget, informing not dictating.** `spikes.budget` (45 minutes, 60 tool calls). The
  PreToolUse hook, which already runs before every call and carries the owner's thread notes,
  counts calls per spike; at the budget the agent is told once to record its finding and stop,
  and the thread gets one line. Nothing is killed or blocked. Bigger spikes are the
  orchestrator's one choose question (Run it, Make it smaller recommended, Skip), from its
  prompt, not code.
- **`orchid share`** reuses the picture path's single open, roots and link check
  (`readInsideOnce` in images.ts) and the existing thread upload. Because the file leaves the
  machine it also refuses credential paths, private-key headers and common token prefixes in
  the content (inside zips, gzips and tars, recognised by their bytes, within a real unpack
  limit), common ways an HTML or SVG page reaches other hosts (best effort: entities decoded,
  whitespace in attribute values ignored, every srcset candidate; not a sandbox), and archives
  it cannot look inside. The limit is the server's (by boost
  level), else Discord's "too large"; over it, one gzip, then the path and size (and a
  preview) in the thread and one alert. The stream notes keep the record.
- **Retired:** "Make it a spike" in the ratchet escalation. A spike is not a way past
  production checks.

What it replaces: `spikeHold` and its ratchet re-check at merge. What is new: one predicate,
one mixing check, a counter in an existing hook, one command on an existing upload path. No new
gate, state, timer or widget.

## Defaults for the owner to confirm

45 minutes and 60 tool calls; one notice and never a kill; normal stream slots; above the cheap
tier one choose question with Make it smaller recommended; findings in the stream notes; the
finished spike's branch archived on this machine only.

## Amendments

- 2026-12-08: `orchid share` also scans what a plain file's compressed text unpacks to (a PDF's Flate streams, with their predictors undone; a PNG's zTXt, compressed iTXt and iCCP chunks), within the same unpack limit, and refuses PDF streams it cannot read and encrypted PDFs. Pictures (PNG pixels, PDF image streams) are not unpacked. An end-of-zip record counts only when it points at zip structure (a central directory header, or a zip64 locator), or sits in a file with a local file header; stray `PK\x05\x06` bytes in a plain file no longer refuse it (#229).
- 2026-12-08 (review of #288): the scan fails closed, and nothing is skipped on a claim a file makes about itself. A PDF is read with a small tokenizer, not regex windows: objects with balanced dictionaries (top-level keys only), indirect `/Length`, `/DecodeParms` and `/Filter` resolved (an object stream's objects too), data found by `/Length`, and the file refused when one can't be resolved, when a `stream` or `endstream` keyword belongs to no parsed stream, or when a Flate stream unpacks only in part or has data after its end. The pass runs whenever `%PDF-` or `endstream` is anywhere in the file, and on the outer bytes of zips, gzips and tars (polyglots). Image streams and PNG pixels (IDAT, APNG fdAT) are unpacked and scanned within the unpack limit; only DCT, JPX, JBIG2 and CCITT data is left alone. PDF strings are decoded (escapes, hex, UTF-16) and run together so a split `TJ` array reads whole; ASCIIHex and ASCII85 are read ahead of Flate; a PNG text chunk with a good checksum counts wherever it sits; attachments (`/EmbeddedFile`) are checked as files one level down. Not covered, and said so in the guide: text drawn as glyph IDs (subset or CID fonts), and a zip with more than 64 KB after its end record (#297).
- 2026-12-08 (second review of #288): the PDF pass runs when an object header (`N G obj` and a delimiter) is anywhere in the file, since a reader rebuilds a PDF from its objects without a header or an endstream; a bare `stream`, `endstream` or `%PDF-` no longer triggers it, so notes, code and logs about PDFs are shared. A file is one document (a `%PDF-` in a comment starts nothing); only an archive's own entries, by the ranges the archive gives them, are documents of their own. Refused as uncertain: an object defined twice, differently (readers differ on which counts; saving again writes each once), an object header inside any stream's data (a reader sent there reads an object Orchid read only as data), and any `stream` with no regular character on either side that starts no parsed stream. Every inline image is checked for a filter, `)BI` included. Picture codec data is still left packed, but its strings are read, and so are strings inside a literal string. PNG: interlaced images are unfiltered pass by pass and put back in place, and palette images are also scanned as the RGB they draw.
