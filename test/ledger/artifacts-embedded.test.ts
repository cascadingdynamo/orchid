import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { artifactProblem } from "../../src/ledger/artifacts.js";

/**
 * `orchid share` and compressed text inside plain files, and stray end-of-zip bytes (#229). Every
 * secret here is fake, built at run time so no scanner mistakes this file for a leak.
 */
const FAKE = {
  ghp: "ghp_" + "A1b2C3d4E5".repeat(4),
  sk: "sk-" + "proj-" + "Zz9".repeat(12),
};

function pngChunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
}

/** A 1x1 PNG with the given chunks between its header and its pixels. */
function png(...chunks: Buffer[]): Buffer {
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...chunks,
    pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const zTXt = (keyword: string, text: string) => pngChunk("zTXt", Buffer.concat([Buffer.from(keyword + "\0\0", "latin1"), deflateSync(Buffer.from(text))]));
const iTXt = (keyword: string, text: string, compressed = true) =>
  pngChunk("iTXt", Buffer.concat([Buffer.from(`${keyword}\0${compressed ? "\x01" : "\0"}\0en\0\0`, "latin1"), compressed ? deflateSync(Buffer.from(text)) : Buffer.from(text)]));

/** A PDF whose objects are the given streams, each with its dictionary entries. */
function pdf(streams: { dict: string; data: Buffer }[], trailer = "<< /Root 1 0 R >>"): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  streams.forEach((s, i) => {
    parts.push(Buffer.from(`${i + 1} 0 obj\n<< /Length ${s.data.length} ${s.dict} >>\nstream\n`, "latin1"), s.data, Buffer.from("\nendstream\nendobj\n", "latin1"));
  });
  parts.push(Buffer.from(`trailer\n${trailer}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}
const page = (text: string) => Buffer.from(`BT /F1 12 Tf 72 712 Td (${text}) Tj ET`);

/** PNG predictor "Up" (type 2) rows of `columns` bytes, as PDF writers use with /Predictor 12. */
function pngUp(data: Buffer, columns: number): Buffer {
  const rows: Buffer[] = [];
  let prior = Buffer.alloc(columns);
  for (let at = 0; at < data.length; at += columns) {
    const row = Buffer.alloc(columns);
    data.copy(row, 0, at, Math.min(at + columns, data.length));
    const out = Buffer.alloc(columns + 1);
    out[0] = 2;
    for (let i = 0; i < columns; i++) out[i + 1] = (row[i]! - prior[i]!) & 0xff;
    rows.push(out);
    prior = row;
  }
  return Buffer.concat(rows);
}

describe("compressed text inside plain files (#229)", () => {
  it("finds a secret in a PNG's compressed text chunks", () => {
    expect(artifactProblem("shot.png", png(zTXt("Comment", `token=${FAKE.ghp}`)))).toMatch(/shot\.png contains what looks like a GitHub token/);
    expect(artifactProblem("shot.png", png(iTXt("Comment", `token=${FAKE.ghp}`)))).toMatch(/GitHub token/);
    expect(artifactProblem("shot.png", png(iTXt("Comment", `token=${FAKE.ghp}`, false)))).toMatch(/GitHub token/);
    expect(artifactProblem("shot.png", png(pngChunk("iCCP", Buffer.concat([Buffer.from("icc\0\0", "latin1"), deflateSync(Buffer.from(`desc ${FAKE.sk}`))]))))).toMatch(/sk-/);
  });

  it("shares a PNG whose compressed text holds no secret", () => {
    expect(artifactProblem("shot.png", png(zTXt("Software", "Orchid test"), iTXt("Title", "A chart")))).toBeUndefined();
  });

  it("refuses a PNG whose compressed text Orchid cannot unpack", () => {
    const broken = pngChunk("zTXt", Buffer.concat([Buffer.from("Comment\0\0", "latin1"), Buffer.from("not zlib data at all")]));
    expect(artifactProblem("shot.png", png(broken))).toMatch(/shot\.png could not be unpacked to check it/);
  });

  it("finds a secret in a PDF's Flate streams, with or without a predictor", () => {
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /FlateDecode", data: deflateSync(page(`key ${FAKE.sk}`)) }]))).toMatch(/report\.pdf contains what looks like an API key \(sk-\)/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter [/FlateDecode]", data: deflateSync(page(FAKE.ghp)) }]))).toMatch(/GitHub token/);
    const predicted = deflateSync(pngUp(page(FAKE.ghp), 5));
    expect(deflateSync(page(FAKE.ghp)).toString("latin1")).not.toContain("ghp_");
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 5 >>", data: predicted }]))).toMatch(/GitHub token/);
  });

  it("finds a secret in a PDF inside a zip", () => {
    const inner = pdf([{ dict: "/Filter /FlateDecode", data: deflateSync(page(FAKE.ghp)) }]);
    expect(artifactProblem("bundle.zip", storedZip({ "docs/report.pdf": inner }))).toMatch(/docs\/report\.pdf in bundle\.zip contains what looks like a GitHub token/);
  });

  it("reads each PDF a zip stores as a document of its own, by the zip's entry ranges, and one file as one document", () => {
    const a = pdf([{ dict: "/Filter /FlateDecode", data: deflateSync(page("first")) }]);
    const b = pdf([{ dict: "", data: page("second") }, { dict: "", data: page("third") }]);
    // Both define object 1 0, differently: fine in two files, and in one (as an incremental update
    // would), since every definition's streams and strings are read.
    expect(artifactProblem("bundle.zip", storedZip({ "a.pdf": a, "b.pdf": b }))).toBeUndefined();
    expect(artifactProblem("joined.pdf", Buffer.concat([a, b]))).toBeUndefined();
    const secret = pdf([{ dict: "", data: page(FAKE.ghp) }]);
    expect(artifactProblem("joined.pdf", Buffer.concat([a, secret]))).toMatch(/GitHub token/);
  });

  it("reads the strings in picture data it leaves packed, and the strings inside a string", () => {
    const hex = Buffer.from(FAKE.ghp).toString("hex");
    const jpeg = Buffer.from(`\xff\xd8\xff\xe0 <${hex}> \xff\xd9`, "latin1");
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Subtype /Image /Filter /DCTDecode", data: jpeg }]))).toMatch(/GitHub token/);
    expect(artifactProblem("report.pdf", pdf([{ dict: `/Note (x <${hex}> y)`, data: page("fine") }]))).toMatch(/GitHub token/);
  });

  it("shares a PDF with clean Flate text and pictures", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    expect(
      artifactProblem(
        "report.pdf",
        pdf([
          { dict: "/Filter /FlateDecode", data: deflateSync(page("Quarterly numbers")) },
          { dict: "/Type /XObject /Subtype /Image /Filter /DCTDecode", data: jpeg },
        ]),
      ),
    ).toBeUndefined();
  });

  it("refuses a PDF stream Orchid cannot read, and an encrypted PDF", () => {
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /LZWDecode", data: Buffer.from("\x80\x0b\x60\x50") }]))).toMatch(/report\.pdf has a PDF stream Orchid cannot read \(LZWDecode\)/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter [/RunLengthDecode /FlateDecode]", data: Buffer.from("\x80") }]))).toMatch(/RunLengthDecode FlateDecode/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter [/ASCII85Decode /FlateDecode]", data: Buffer.from("z~>") }]))).toMatch(/could not be unpacked to check it/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /FlateDecode", data: Buffer.from("not zlib data") }]))).toMatch(/could not be unpacked to check it/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /FlateDecode", data: deflateSync(page("x")) }], "<< /Root 1 0 R /Encrypt 9 0 R >>"))).toMatch(/report\.pdf is an encrypted PDF/);
  });

  it("reads a /Length kept in an object stream, as Ghostscript writes it, and checks it", () => {
    const L = (s: string) => Buffer.from(s, "latin1");
    const content = deflateSync(page(FAKE.ghp));
    const build = (length: number) => {
      const packed = deflateSync(L(`6 0 ${length}`));
      return Buffer.concat([
        L("%PDF-1.7\n5 0 obj\n<< /Length 6 0 R /Filter /FlateDecode >>\nstream\n"),
        content,
        L(`\nendstream\nendobj\n8 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length ${packed.length} /Filter /FlateDecode >>\nstream\n`),
        packed,
        L("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
      ]);
    };
    expect(artifactProblem("report.pdf", build(content.length))).toMatch(/GitHub token/);
    expect(artifactProblem("report.pdf", build(content.length - 5))).toMatch(/\/Length does not end where its endstream is/);
  });

  it("reads ASCII85 and ASCIIHex ahead of Flate", () => {
    const hex = deflateSync(page(FAKE.ghp)).toString("hex") + ">";
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter [/AHx /Fl]", data: Buffer.from(hex) }]))).toMatch(/GitHub token/);
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /ASCIIHexDecode", data: Buffer.from("zz>") }]))).toMatch(/not hex/);
  });

  it("shares text that only names PDF keywords, and refuses a PDF object with a stray keyword, with the reason", () => {
    expect(artifactProblem("notes.md", Buffer.from("A PDF stream ends with the endstream keyword.\n"))).toBeUndefined();
    expect(artifactProblem("notes.md", Buffer.from("1 0 obj\n<< /A 1 >>\nendobj\nA PDF stream ends with the endstream keyword.\n"))).toMatch(/notes\.md is a PDF Orchid cannot read with certainty \(an endstream at byte \d+/);
  });

  it("counts what a PDF's streams unpack to against the limit", () => {
    const big = deflateSync(Buffer.alloc(3 * 1024 * 1024, 0x20));
    expect(artifactProblem("report.pdf", pdf([{ dict: "/Filter /FlateDecode", data: big }]), 1024 * 1024)).toMatch(/is too large to check \(over about 0\.33 MB unpacked\)/);
  });
});

/** A stored zip of `files`, for a PDF inside an archive and for stray signatures in a zip's data. */
function storedZip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc32(data) >>> 0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(crc32(data) >>> 0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** The four bytes of an end-of-central-directory record, and 18 bytes that point nowhere. */
const strayEnd = () => Buffer.concat([Buffer.from("PK\x05\x06", "latin1"), Buffer.from("random-bytes-here!", "latin1")]);

describe("stray end-of-zip bytes (#229)", () => {
  it("shares a plain file that holds the signature but no zip", () => {
    expect(artifactProblem("notes.txt", Buffer.from("PK\x05\x06 is how a zip ends"))).toBeUndefined();
    expect(artifactProblem("shot.png", png(pngChunk("tEXt", Buffer.concat([Buffer.from("Comment\0", "latin1"), strayEnd()]))))).toBeUndefined();
    expect(artifactProblem("blob.bin", Buffer.concat([Buffer.alloc(5000, 7), strayEnd(), Buffer.alloc(100, 9)]))).toBeUndefined();
  });

  it("still scans such a file as plain bytes", () => {
    expect(artifactProblem("notes.txt", Buffer.from(`PK\x05\x06 and ${FAKE.ghp}`, "latin1"))).toMatch(/GitHub token/);
  });

  it("reads a zip whose stored data holds a stray signature", () => {
    const data = Buffer.concat([Buffer.from("header "), strayEnd(), Buffer.from(" more data")]);
    expect(artifactProblem("bundle.zip", storedZip({ "a.bin": data }))).toBeUndefined();
    expect(artifactProblem("bundle.zip", storedZip({ "a.bin": Buffer.concat([data, Buffer.from(` ${FAKE.sk}`)]) }))).toMatch(/a\.bin in bundle\.zip contains what looks like an API key/);
  });

  it("still refuses an end record next to local file headers when the zip does not parse", () => {
    const good = storedZip({ "a.txt": deflateRawSync(Buffer.from("fine")) });
    const brokenDir = Buffer.from(good);
    // Break the central directory's signature: the local header remains, so it is a broken zip.
    brokenDir.writeUInt32LE(0, good.length - 22 - 46 - 5);
    expect(artifactProblem("data.bin", brokenDir)).toMatch(/data\.bin looks like a zip but Orchid can't read it/);
  });
});
