import { describe, expect, it } from "vitest";
import { artifactProblem } from "../../src/ledger/artifacts.js";
import { SECRET } from "./share-fixtures.js";
import { roundTwoFixtures } from "./share-fixtures-r2.js";

/**
 * The #288 review's second round. The share check fails closed: a file holding the token is refused,
 * because the token is found or because Orchid cannot read the file with certainty; text that only
 * talks about PDFs (notes, code, logs) is shared.
 */
const fx = roundTwoFixtures();
const problem = (name: string) => artifactProblem(name, fx[name]!);
const UNCERTAIN = /cannot read with certainty/;

/** Read in full and the token found. */
const CAUGHT = ["a8-stream-cr.pdf", "a8-stream-crlf.pdf", "a8-stream-sp-crlf.pdf", "a9-a85-ws.pdf", "a11-broken-xref.pdf", "a12-nested-objstm.pdf", "p1-interlaced-sub.png", "p2-16bit-sub.png", "p3-palette-shuffled.png", "p4-ztxt-bad-crc.png", "p5-ztxt-after-junk.png", "p6-itxt-after-iend.png"];

/** Refused because Orchid cannot read them with certainty, with the reason it gives. */
const REFUSED: Record<string, RegExp> = {
  // An object a reader finds inside picture data Orchid does not unpack.
  "a1-info-in-dct.pdf": /object header at byte \d+ inside the data of object 6/,
  "a2-info-in-jpx.pdf": /object header at byte \d+ inside the data of object 6/,
  "a3-content-in-dct-stream-pct.pdf": /stream keyword at byte \d+ that starts no stream Orchid read/,
  // Object 7, the stream's /Filter, is defined twice, differently: a reader may take either.
  "a4-region-decoy-filter.pdf": /points at object 7 0, which the file defines more than once/,
  // No header and no endstream: still a PDF to a reader, so still read, and refused.
  "a5-no-header-no-endstream.pdf": /does not end where its endstream is/,
  "a6-second-inline-image.pdf": /compressed inline picture/,
  "a7-inline-after-paren.pdf": /compressed inline picture/,
  "a9-a85-no-gt.pdf": /not base-85/,
  "a9-a85-junk-after.pdf": /not base-85/,
  "a10-flate-fdict.pdf": /could not be unpacked/,
  "a10-lzw.pdf": /LZWDecode/,
  "a10-crypt.pdf": /Crypt/,
  "a10-runlength.pdf": /RunLengthDecode/,
};

/** Shared: no object header, so no PDF pass, whatever the words. f4 holds a small, clean PDF. */
const SHARED = ["f1-notes.md", "f2-pdf-writer.ts", "f3-log.txt", "f4-hexdump.txt", "f5-plain-stream-word.txt", "f6-only-header-word.txt"];

describe("share bypass fixtures, round 2 (#288 review)", () => {
  it("covers every fixture, and none holds the token in its raw bytes", () => {
    const listed = new Set([...CAUGHT, ...Object.keys(REFUSED), ...SHARED]);
    expect(Object.keys(fx).filter((n) => !listed.has(n))).toEqual([]);
    for (const [name, data] of Object.entries(fx)) expect(data.toString("latin1").includes(SECRET), name).toBe(false);
  });

  for (const name of CAUGHT) it(`finds the token in ${name}`, () => expect(problem(name)).toMatch(/GitHub token/));
  for (const [name, why] of Object.entries(REFUSED)) it(`refuses ${name}`, () => expect(problem(name)).toMatch(why));
  for (const name of SHARED) it(`shares ${name}`, () => expect(problem(name)).toBeUndefined());
  it("says why it cannot read an object hidden in picture data", () => expect(problem("a1-info-in-dct.pdf")).toMatch(UNCERTAIN));
});
