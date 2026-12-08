---
description: Every decoder in the share check charges one ScanBudget (bytes allocated, work done) before it allocates or loops, sizes come from the data and not from headers, and the whole check runs in a worker thread with a heap limit and a 60 s timeout that refuses on crash, timeout or out-of-memory (#317, #288).
topic: share check artifact scan budget worker decoding bombs png pdf zip
status: active
areas: src/ledger, src/cli
---
# 2026-12-08: One budget and a worker for the share check

Part of #317 (class: untrusted decoding inside the daemon with no resource budget), found in the
#288 review, round 3.

## Evidence

`orchid share` from an agent runs in the daemon's process. The PNG pass sized rows from IHDR, not
from the data: a 67-byte PNG claiming a row 512 M pixels wide made the daemon allocate half a
gigabyte and then threw outside artifactProblem's try. A 35 KB palette PNG drew a 6000 x 6000
picture through a `number[]` (13 s, 400 MB), and twenty APNG frames of one wide row ran past a
minute. Only unpacking (zip, gzip, Flate) counted against a limit; the drawn pixels, palette
output and frames did not.

## Decision

1. One budget object (src/ledger/scan-budget.ts): bytes allocated and work done. Every decoder
   (PNG and its frames, PDF streams, ASCIIHex, ASCII85, predictors, zip, gzip, tar) takes it and
   charges it before it allocates or loops; the decompressors live in it. Limits: 200 MB, 128 M work
   units. A guard test holds each decoder's signature to the budget and refuses raw allocations and
   decompressors elsewhere in the decoders.
2. Sizes come from the data: rows are unfiltered only as far as the data goes, into one buffer, and
   data ending inside a row is refused; palette output is a Buffer of 3 x pixels; at most 256 APNG
   frames are read. artifactProblem keeps every error inside its try (fail closed).
3. The daemon never runs the check in its own process: readArtifact runs it in a worker_threads
   Worker with `resourceLimits` (1 GB old generation) and a 60 s wall clock. A crash, out-of-memory
   or timeout is a refusal with a plain reason. A guard test allows artifactProblem to be called
   only from the worker. The budget makes ordinary refusals fast; the worker is the backstop for a
   decoder the budget misses.

## Cost

A worker starts per shared file (about 0.1 s). Pictures over about 30 million pixels are refused.
