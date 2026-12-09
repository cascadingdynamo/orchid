import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { artifactProblem } from "../../src/ledger/artifacts.js";
import { chunk, KNOWN_GAPS, OVER_LIMIT, png, SECRET, shareFixtures, zip, ztxt } from "./share-fixtures.js";

/**
 * The #229 review's bypass fixtures. The share check fails closed: every file that holds the fake
 * token is refused, either because the token is found or because Orchid cannot read the file with
 * certainty. Where it can read the file, it must find the token, not merely refuse.
 */
const fx = shareFixtures();
const MB = 1024 * 1024;
const problem = (name: string) => artifactProblem(name, fx[name]!, OVER_LIMIT.has(name) ? MB : undefined);

/** Read in full and the token found. */
const CAUGHT = [
  "pdf-control-flate.pdf",
  "pdf-subtype-image-on-content.pdf",
  "pdf-nested-decoy-filter.pdf",
  "pdf-obj-string-in-dict.pdf",
  "pdf-long-dict.pdf",
  "pdf-stream-space-eol.pdf",
  "pdf-indirect-decodeparms.pdf",
  "pdf-decoy-predictor.pdf",
  "pdf-header-after-1024.pdf",
  "pdf-hex-string.pdf",
  "pdf-tj-split.pdf",
  "pdf-octal-escape.pdf",
  "pdf-image-pixels-are-text.pdf",
  "pdf-filter-comment.pdf",
  "pdf-filter-chain.pdf",
  "pdf-filter-name-escape.pdf",
  "pdf-indirect-length.pdf",
  "pdf-objstm.pdf",
  "png-control-ztxt.png",
  "png-ztxt-after-iend.png",
  "png-idat-pixels-are-text.png",
  "apng-fdat-text.png",
  "zip-control.zip",
  "zip-sfx-unadjusted.exe",
  "zip-pdf-flate.zip",
  "zip-png-ztxt.zip",
  "polyglot-png-ztxt+zip.png",
  "polyglot-pdf-flate+zip.pdf",
];

/** Refused because Orchid cannot read them with certainty, with the reason it gives. */
const REFUSED: Record<string, RegExp> = {
  "pdf-endstream-inside-data.pdf": /endstream/,
  "pdf-attachment-gzip.pdf": /holds another archive/,
  "zip-sfx-adjusted.exe": /looks like a zip but Orchid can't read it/,
  "zip-stray-eocd-fake-dir.zip": /holds another archive/,
  "zip-zip64-locator-alone.zip": /zip64/,
};

describe("share bypass fixtures (#229 review)", () => {
  it("covers every fixture", () => {
    const listed = new Set([...CAUGHT, ...Object.keys(REFUSED), ...OVER_LIMIT, ...KNOWN_GAPS]);
    expect(Object.keys(fx).filter((n) => !listed.has(n))).toEqual([]);
    // None holds the token in its raw bytes: each one hides it.
    for (const [name, data] of Object.entries(fx)) expect(data.toString("latin1").includes(SECRET), name).toBe(false);
  });

  for (const name of CAUGHT) it(`finds the token in ${name}`, () => expect(problem(name)).toMatch(/GitHub token/));
  for (const [name, why] of Object.entries(REFUSED)) it(`refuses ${name}`, () => expect(problem(name)).toMatch(why));
  for (const name of OVER_LIMIT) it(`refuses ${name} by the unpack limit`, () => expect(problem(name)).toMatch(/is too large to check \(over about 0\.33 MB unpacked\)/));
  // Filed as #297: a zip with more than 64 KB after its end record. Fails once it is caught.
  for (const name of KNOWN_GAPS) it.fails(`known gap: ${name}`, () => expect(problem(name)).toBeDefined());
});

/** Clean twins of the fixtures' shapes: what a PDF writer makes must still be shared. */
describe("clean PDFs and PNGs are still shared", () => {
  const L = (s: string) => Buffer.from(s, "latin1");
  function pdf(objs: (Buffer | string)[]): Buffer {
    const parts: Buffer[] = [L("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
    objs.forEach((b, i) => parts.push(L(`${i + 1} 0 obj\r\n`), typeof b === "string" ? L(b) : b, L("\r\nendobj\r\n")));
    parts.push(L("xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Root 1 0 R /Info << /Title (Q3 \\(draft\\)) /Author <FEFF0041006E006E> >> >>\nstartxref\n0\n%%EOF\n"));
    return Buffer.concat(parts);
  }
  const content = deflateSync(L("BT /F1 8 Tf 20 700 Td [(Quarterly) -250 (numbers)] TJ (\\(c\\) 2026) Tj <48656c6c6f> Tj ET"));

  it("shares a PDF with indirect lengths and parameters, pictures, an attachment and strings", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    const gray = deflateSync(Buffer.alloc(64, 0x80));
    const file = pdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Length 3 0 R /Filter /FlateDecode /DecodeParms 4 0 R >>\r\nstream \r\n`,
      String(content.length),
      "<< /Predictor 1 >>",
      Buffer.concat([L(`<< /Length ${jpeg.length} /Type /XObject /Subtype /Image /Filter /DCTDecode >>\nstream\n`), jpeg, L("\nendstream")]),
      Buffer.concat([L(`<< /Length ${gray.length} /Subtype /Image /Width 8 /Height 8 /BitsPerComponent 8 /Filter [/FlateDecode] >>\nstream\n`), gray, L("endstream")]),
      Buffer.concat([L(`<< /Type /EmbeddedFile /Length 9 >>\nstream\n`), L("notes: ok"), L("\nendstream")]),
    ]);
    // Object 2's stream data goes in after its dictionary.
    const at = file.indexOf("stream \r\n") + "stream \r\n".length;
    const whole = Buffer.concat([file.subarray(0, at), content, L("\r\nendstream"), file.subarray(at)]);
    expect(artifactProblem("report.pdf", whole)).toBeUndefined();
  });

  it("shares a PNG with text, filtered pixels and a zip after it", () => {
    // 4x2 gray pixels, rows filtered Sub and Paeth as encoders do.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8;
    const pixels = deflateSync(Buffer.from([1, 10, 5, 5, 5, 4, 3, 7, 1, 2]));
    const picture = Buffer.concat([shareFixtures()["png-control-ztxt.png"]!.subarray(0, 8), chunk("IHDR", ihdr), ztxt("Made with Orchid"), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
    expect(artifactProblem("chart.png", picture)).toBeUndefined();
    expect(artifactProblem("chart.png", Buffer.concat([picture, zip([{ name: "readme.txt", data: "hello" }])]))).toBeUndefined();
    expect(artifactProblem("chart.png", png([ztxt("Software: Orchid")]))).toBeUndefined();
  });
});
