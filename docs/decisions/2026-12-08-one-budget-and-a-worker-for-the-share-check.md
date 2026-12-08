---
description: Every decoder and the PDF parser in the share check charge one ScanBudget (bytes allocated, work done) before they allocate or loop, sizes come from the data and not from headers, and the check runs in a child process the daemon bounds from outside (resident memory over 512 MB or 60 s kills it, a refusal), one check at a time (#317, #288).
topic: share check artifact scan budget worker child process memory rss decoding bombs png pdf zip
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
3. The daemon never runs the check in its own process. Round 3 ran it in a worker thread with
   `resourceLimits`, but those cap only V8's heap: Buffers live outside it, and several checks could
   run at once. The #288 review (round 4) measured an ASCII85 stream at 1.4 GB, 300,000 Flate streams
   at 2 GB over 42 s, a gzip of many members at 1 GB, and an object stream that only stopped at the
   timeout. So readArtifact runs the check in a child process (artifact-scan-child.ts) whose main
   thread reports its resident memory while the check runs in a worker thread there (with a 384 MB
   heap limit). The daemon reads the child's memory every 20 ms (from /proc on Linux, and from the
   child's reports everywhere) and kills it over 512 MB, or after 60 s; a child that stops reporting
   off Linux is killed too. A kill, crash or out-of-memory is a refusal with a plain reason. One check
   runs at a time per daemon (a queue in artifact-scan.ts), so shares at once never add up past the
   bound. A waiting share holds no file bytes: readArtifact reads the file when its turn comes
   (round 5). At most 8 wait; past that a share is refused as busy, to be tried again in a minute. The machine-wide job queue (src/jobs/queue.ts) was not reused: it admits `orchid run`
   commands by slots and free memory and can hold a job for an hour behind a test run, while a share
   check is short and bounded by its own cap. Guard tests hold artifactProblem to the worker, the
   worker to the child, and the child to artifact-scan.ts.
4. Round 4 closed what the budget missed: the PDF tokenizer charges every token (work, and memory for
   the value it may keep), the bytes each value spans, each kept object definition and stream record,
   `regionOf`, the strings `pdfStrings` joins, and the text the secret patterns walk (work per byte;
   each buffer's text once). Decoder output grows in the budget's ByteSink (ASCII85, literal and hex
   strings), never a `number[]`; a guard test refuses one. Unpacking is charged twice its output,
   since zlib holds its pieces and the joined result at once. A picture whose drawing runs out of
   budget is refused as "over about 30 million pixels".
5. Round 5: small pieces are charged what V8 holds for them. Each token, each PNG chunk and zip
   entry record, and each Buffer the budget makes is charged a fixed 256 bytes (PIECE_BYTES) beside
   its bytes. Charged only for their bytes, 13 million one-byte literals or 3 million empty IDAT
   chunks reached the 512 MB bound before the budget; now the budget refuses them, with the child's
   memory growing about as fast as the charges. The review's legitimate shares (a 10 MB keyword
   PDF, a 19 MB string PDF, a 65,000-entry zip, a 100,000-file tar.gz) are still shared.

## Cost

A child process starts per shared file (about 0.15 s, 70 MB). Pictures over about 30 million pixels
are refused. Text and unpacking count in the budget at what they really hold, so the biggest archive
or PDF Orchid checks is smaller than before (about 60 MB unpacked); a bigger one is refused plainly.

## Measured (round 4, from the daemon's side)

The child's peak resident memory, read by the parent: the ASCII85 bomb 241 MB, refused in 1.5 s;
300,000 Flate streams 290 MB, 2.4 s; the many-member gzip 174 MB, 0.4 s; the object stream bomb
191 MB, 2.7 s. A legitimate 3,000-page PDF is shared at 211 MB, a 60 MB CSV at 306 MB.
