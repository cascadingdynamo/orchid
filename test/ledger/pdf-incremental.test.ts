import { describe, expect, it } from "vitest";
import { artifactProblem } from "../../src/ledger/artifacts.js";
import { GS_CLASSIC, GS_XREF_STREAM } from "./gs-pdfs.js";

/**
 * Ordinary PDFs the share check must read (#288 review, round 3): Ghostscript's XMP metadata says
 * "Live stream notes", and editors and signers append incremental updates that define an object
 * again. What a reader could take differently is still refused: a `stream` after a dictionary that
 * Orchid did not read, and a filter, decode parameters or type whose definitions disagree.
 */
const latin1 = (s: string) => Buffer.from(s, "latin1");

/** Append an incremental update (as editors and signers do) defining object `n` again with `body`. */
function incremental(base: Buffer, n: number, body: string): Buffer {
  const s = base.toString("latin1");
  const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(s)![1]);
  const trailer = /trailer\s*(<<[\s\S]*?>>)\s*startxref/.exec(s.slice(s.lastIndexOf("trailer")))![1]!;
  const root = /\/Root\s+\d+\s+\d+\s+R/.exec(trailer)![0];
  const size = /\/Size\s+(\d+)/.exec(trailer)![1];
  const off = base.length;
  const obj = `${n} 0 obj\n${body}\nendobj\n`;
  const update = `${obj}xref\n${n} 1\n${String(off).padStart(10, "0")} 00000 n \ntrailer\n<< /Size ${size} ${root} /Prev ${prev} >>\nstartxref\n${off + obj.length}\n%%EOF\n`;
  return Buffer.concat([base, latin1(update)]);
}

describe("ordinary PDFs that say `stream` in their text", () => {
  it("shares Ghostscript's PDFs, whose XMP and title say \"Live stream notes\"", () => {
    expect(GS_CLASSIC.toString("latin1")).toContain("Live stream notes");
    expect(artifactProblem("notes.pdf", GS_CLASSIC)).toBeUndefined();
    expect(artifactProblem("notes.pdf", GS_XREF_STREAM)).toBeUndefined();
  });

  it("shares a hand-made PDF whose uncompressed metadata says stream, and finds a token beside it", () => {
    const xmp = "<x:xmpmeta><dc:title>Live stream notes; stream them later</dc:title></x:xmpmeta>";
    const pdf = (extra: string) => latin1(`%PDF-1.7\n1 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream\nendobj\n2 0 obj\n<< /Title (Live stream notes${extra}) >>\nendobj\ntrailer\n<< /Info 2 0 R >>\n%%EOF\n`);
    expect(artifactProblem("hand.pdf", pdf(""))).toBeUndefined();
    expect(artifactProblem("hand.pdf", pdf(` ghp_${"A".repeat(36)}`))).toMatch(/GitHub token/);
  });

  it("still refuses a `stream` after a dictionary it did not read, comments and white space between", () => {
    const base = "%PDF-1.7\n1 0 obj\n<< /A 1 >>\nendobj\n";
    for (const loose of ["<< /Length 5 >>stream\nhello\n", "<< /Length 5 >> % a note\n  % another\r\nstream\nhello\n", "<< /Length 5 >>\n%x\n\nstream\r\nhello\n"]) {
      expect(artifactProblem("loose.pdf", latin1(base + loose)), JSON.stringify(loose)).toMatch(/stream keyword at byte \d+ that starts no stream Orchid read/);
    }
  });
});

describe("incremental updates (an object defined again)", () => {
  it("shares a PDF whose Info dictionary an update defines again", () => {
    expect(artifactProblem("signed.pdf", incremental(GS_CLASSIC, 2, "<< /Title (Reviewed live stream notes) /Producer (an editor) >>"))).toBeUndefined();
  });

  it("finds a token in an object an update adds or defines again", () => {
    expect(artifactProblem("signed.pdf", incremental(GS_CLASSIC, 2, `<< /Title (ghp_${"A".repeat(36)}) >>`))).toMatch(/GitHub token/);
  });

  it("takes the indirect /Length that ends at the endstream, and refuses when none does", () => {
    // Object 6 (the page content's /Length) defined again with a wrong value: the old one still fits.
    expect(artifactProblem("signed.pdf", incremental(GS_CLASSIC, 6, "7"))).toBeUndefined();
    // Every definition wrong: the stream's data cannot be told.
    const wrong = GS_CLASSIC.toString("latin1").replace(/6 0 obj\n(\d+)\nendobj/, (_m, n: string) => `6 0 obj\n${String(Number(n) - 3).padStart(n.length, " ")}\nendobj`);
    expect(artifactProblem("signed.pdf", incremental(latin1(wrong), 6, "7"))).toMatch(/\/Length does not end where its endstream is/);
  });

  it("refuses a filter whose definitions disagree", () => {
    const pdf = latin1(
      "%PDF-1.7\n7 0 obj\n/FlateDecode\nendobj\n5 0 obj\n<< /Length 5 /Filter 7 0 R >>\nstream\nhello\nendstream\nendobj\n7 0 obj\n/DCTDecode\nendobj\n",
    );
    expect(artifactProblem("two.pdf", pdf)).toMatch(/points at object 7 0, which the file defines more than once/);
  });
});
