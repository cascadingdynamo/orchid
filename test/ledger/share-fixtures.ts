import { crc32, deflateRawSync, deflateSync, gzipSync } from "node:zlib";

/**
 * The #229 review's bypass fixtures for `orchid share`, built at run time. The only secret is a fake
 * GitHub token, put together here so no scanner mistakes this file for a leak.
 */
export const SECRET = "ghp_" + "A1b2C3d4E5".repeat(4);
const L = (s: string) => Buffer.from(s, "latin1");

/** A PDF of the given object bodies (1..n), with a correct xref. */
function pdf(objs: (Buffer | string)[], o: { prefix?: string; trailerExtra?: string } = {}): Buffer {
  const parts: Buffer[] = [L((o.prefix ?? "") + "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
  const offs: number[] = [];
  let len = parts[0]!.length;
  objs.forEach((b, i) => {
    const body = Buffer.concat([L(`${i + 1} 0 obj\n`), typeof b === "string" ? L(b) : b, L("\nendobj\n")]);
    offs.push(len);
    parts.push(body);
    len += body.length;
  });
  const xref = ["xref", `0 ${objs.length + 1}`, "0000000000 65535 f "].concat(offs.map((x) => String(x).padStart(10, "0") + " 00000 n ")).join("\n") + "\n";
  parts.push(L(xref + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R ${o.trailerExtra ?? ""}>>\nstartxref\n${len}\n%%EOF\n`));
  return Buffer.concat(parts);
}
const stream = (dict: string, data: Buffer, kw = "stream\n") => Buffer.concat([L(`<< /Length ${data.length} ${dict} >>\n${kw}`), data, L("\nendstream")]);
const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
/** 1 catalog, 2 pages, 3 page, 4 font, 5 content, then `extra`. */
const doc = (content: Buffer, extra: (Buffer | string)[] = [], o?: { prefix?: string }) =>
  pdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>", FONT, content, ...extra], o);
const text = (s = SECRET) => L(`BT /F1 8 Tf 20 700 Td (${s}) Tj ET`);

function adler32(b: Buffer): number {
  let a = 1;
  let c = 0;
  for (const x of b) {
    a = (a + x) % 65521;
    c = (c + a) % 65521;
  }
  return ((c << 16) | a) >>> 0;
}

/** PNG "Sub" row filter on every row, as a PDF predictor 12 stream holds it. */
function pngSub(data: Buffer, cols: number): Buffer {
  const rows: Buffer[] = [];
  for (let at = 0; at < data.length; at += cols) {
    const row = Buffer.alloc(cols);
    data.copy(row, 0, at, Math.min(at + cols, data.length));
    const out = Buffer.alloc(cols + 1);
    out[0] = 1;
    for (let i = 0; i < cols; i++) out[i + 1] = (row[i]! - (i ? row[i - 1]! : 0)) & 0xff;
    rows.push(out);
  }
  return Buffer.concat(rows);
}

export function chunk(type: string, body: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(body.length);
  h.write(type, 4, "latin1");
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(Buffer.concat([h.subarray(4), body])) >>> 0);
  return Buffer.concat([h, body, c]);
}
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = (w: number, h: number) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w);
  b.writeUInt32BE(h, 4);
  b[8] = 8;
  return chunk("IHDR", b);
};
export const ztxt = (t: string) => chunk("zTXt", Buffer.concat([L("Comment\0\0"), deflateSync(Buffer.from(t))]));
export const png = (pre: Buffer[], post: Buffer[] = []) => Buffer.concat([SIG, IHDR(1, 1), ...pre, chunk("IDAT", deflateSync(Buffer.from([0, 0]))), chunk("IEND", Buffer.alloc(0)), ...post]);

interface ZipEntry {
  name: string;
  data: string | Buffer;
  store?: boolean;
}
export function zip(entries: ZipEntry[], o: { stub?: Buffer; adjust?: boolean; suffix?: Buffer } = {}): Buffer {
  const stub = o.stub ?? Buffer.alloc(0);
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const raw = Buffer.from(e.data);
    const method = e.store ? 0 : 8;
    const packed = e.store ? raw : deflateRawSync(raw);
    const crc = crc32(raw) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(packed.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(packed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(off + (o.adjust ? stub.length : 0), 42);
    const l = Buffer.concat([lh, name, packed]);
    locals.push(l);
    cds.push(Buffer.concat([cd, name]));
    off += l.length;
  }
  const cd = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off + (o.adjust ? stub.length : 0), 16);
  return Buffer.concat([stub, ...locals, cd, eocd, o.suffix ?? Buffer.alloc(0)]);
}

/** Every fixture, by the reviewer's file name. */
export function shareFixtures(): Record<string, Buffer> {
  const fx: Record<string, Buffer> = {};
  fx["pdf-control-flate.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(text())));
  fx["pdf-subtype-image-on-content.pdf"] = doc(stream("/Subtype /Image /Filter /FlateDecode", deflateSync(text())));
  fx["pdf-nested-decoy-filter.pdf"] = doc(stream("/Foo << /Filter /DCTDecode >> /Filter /FlateDecode", deflateSync(text())));
  fx["pdf-obj-string-in-dict.pdf"] = doc(stream("/Filter /FlateDecode /Note (obj)", deflateSync(text())));
  fx["pdf-long-dict.pdf"] = doc(stream("/Filter /FlateDecode /Pad (" + "A".repeat(70_000) + ")", deflateSync(text())));
  fx["pdf-stream-space-eol.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(text()), "stream \n"));
  {
    // "endstream" in a stored deflate block, then the secret in a compressed block.
    const p1 = L("% endstream\n");
    const p2 = text();
    const stored = Buffer.concat([Buffer.from([0x00, p1.length & 0xff, p1.length >> 8, ~p1.length & 0xff, (~p1.length >> 8) & 0xff]), p1]);
    const ad = Buffer.alloc(4);
    ad.writeUInt32BE(adler32(Buffer.concat([p1, p2])));
    fx["pdf-endstream-inside-data.pdf"] = doc(stream("/Filter /FlateDecode", Buffer.concat([Buffer.from([0x78, 0x01]), stored, deflateRawSync(p2), ad])));
  }
  {
    const t = text();
    const cols = t.length;
    fx["pdf-indirect-decodeparms.pdf"] = doc(stream("/Filter /FlateDecode /DecodeParms 6 0 R", deflateSync(pngSub(t, cols))), [`<< /Predictor 12 /Columns ${cols} >>`]);
    fx["pdf-decoy-predictor.pdf"] = doc(stream(`/X << /Predictor 1 >> /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${cols} >>`, deflateSync(pngSub(t, cols))));
  }
  fx["pdf-header-after-1024.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(text())), [], { prefix: "%" + "x".repeat(1100) + "\n" });
  fx["pdf-hex-string.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(L(`BT /F1 8 Tf 20 700 Td <${Buffer.from(SECRET).toString("hex")}> Tj ET`))));
  fx["pdf-tj-split.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(L(`BT /F1 8 Tf 20 700 Td [(${SECRET.slice(0, 10)}) 0 (${SECRET.slice(10)})] TJ ET`))));
  fx["pdf-octal-escape.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(L(`BT /F1 8 Tf 20 700 Td (gh\\160${SECRET.slice(3)}) Tj ET`))));
  fx["pdf-attachment-gzip.pdf"] = pdf([
    "<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(notes.txt.gz) 6 0 R] >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>",
    FONT,
    stream("", L("")),
    "<< /Type /Filespec /F (notes.txt.gz) /UF (notes.txt.gz) /EF << /F 7 0 R >> >>",
    stream("/Type /EmbeddedFile /Filter /FlateDecode", deflateSync(gzipSync(Buffer.from("token=" + SECRET + "\n")))),
  ]);
  {
    const px = Buffer.from(SECRET);
    fx["pdf-image-pixels-are-text.pdf"] = doc(stream("", L("q 40 0 0 1 20 700 cm /Im1 Do Q")), [stream(`/Type /XObject /Subtype /Image /Width ${px.length} /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(px))]);
  }
  fx["pdf-filter-chain.pdf"] = doc(stream("/Filter [/ASCIIHexDecode /FlateDecode]", L(deflateSync(text()).toString("hex") + ">")));
  fx["pdf-filter-comment.pdf"] = doc(stream("/Filter %c\n/FlateDecode", deflateSync(text())));
  fx["pdf-filter-name-escape.pdf"] = doc(stream("/Filter /Fl#61teDecode", deflateSync(text())));
  fx["pdf-indirect-length.pdf"] = pdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    FONT,
    Buffer.concat([L("<< /Length 6 0 R /Filter /FlateDecode >>\nstream\n"), deflateSync(text()), L("\nendstream")]),
    String(deflateSync(text()).length),
  ]);
  fx["pdf-objstm.pdf"] = doc(stream("", L("")), [stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", deflateSync(L(`7 0 (${SECRET})`)))]);
  fx["pdf-bomb.pdf"] = doc(stream("/Filter /FlateDecode", deflateSync(Buffer.alloc(5 * 1024 * 1024))));

  fx["png-control-ztxt.png"] = png([ztxt(SECRET)]);
  fx["png-ztxt-after-iend.png"] = png([], [ztxt(SECRET)]);
  fx["png-ztxt-over-cap.png"] = png([ztxt(SECRET + " ".repeat(5 * 1024 * 1024))]);
  {
    const row = Buffer.concat([Buffer.from([0]), Buffer.from(SECRET)]);
    fx["png-idat-pixels-are-text.png"] = Buffer.concat([SIG, IHDR(SECRET.length, 1), chunk("IDAT", deflateSync(row)), chunk("IEND", Buffer.alloc(0))]);
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(1);
    const fctl = Buffer.alloc(26);
    fctl.writeUInt32BE(SECRET.length, 4);
    fctl.writeUInt32BE(1, 8);
    const fdat = Buffer.concat([Buffer.from([0, 0, 0, 1]), deflateSync(row)]);
    fx["apng-fdat-text.png"] = Buffer.concat([SIG, IHDR(SECRET.length, 1), chunk("acTL", actl), chunk("fcTL", fctl), chunk("IDAT", deflateSync(Buffer.from([0, ...Buffer.alloc(SECRET.length)]))), chunk("fdAT", fdat), chunk("IEND", Buffer.alloc(0))]);
  }

  const sec = { name: "notes.txt", data: "token=" + SECRET + "\n" };
  fx["zip-control.zip"] = zip([sec]);
  fx["zip-sfx-unadjusted.exe"] = zip([sec], { stub: Buffer.alloc(4096, 0x90) });
  fx["zip-sfx-adjusted.exe"] = zip([sec], { stub: Buffer.alloc(4096, 0x90), adjust: true });
  fx["zip-sfx-junk-suffix-70k.bin"] = zip([sec], { stub: Buffer.alloc(64, 0x90), suffix: Buffer.alloc(70_000, 0x20) });
  {
    const fakeCd = Buffer.alloc(46);
    fakeCd.writeUInt32LE(0x02014b50);
    const fakeEocd = Buffer.alloc(22);
    fakeEocd.writeUInt32LE(0x06054b50);
    fx["zip-stray-eocd-fake-dir.zip"] = zip([{ name: "a.bin", data: Buffer.concat([fakeCd, fakeEocd]), store: true }, sec]);
    const z = zip([sec]);
    const e = z.length - 22;
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50);
    fx["zip-zip64-locator-alone.zip"] = Buffer.concat([z.subarray(0, e), loc, z.subarray(e)]);
  }
  fx["zip-pdf-flate.zip"] = zip([{ name: "r.pdf", data: fx["pdf-control-flate.pdf"] }]);
  fx["zip-png-ztxt.zip"] = zip([{ name: "p.png", data: fx["png-control-ztxt.png"] }]);
  fx["zip-bomb.zip"] = zip([{ name: "big.txt", data: Buffer.alloc(5 * 1024 * 1024, 0x20) }]);
  fx["polyglot-png-ztxt+zip.png"] = Buffer.concat([fx["png-control-ztxt.png"], zip([{ name: "readme.txt", data: "hello" }])]);
  fx["polyglot-pdf-flate+zip.pdf"] = Buffer.concat([fx["pdf-control-flate.pdf"], zip([{ name: "readme.txt", data: "hello" }])]);
  return fx;
}

/** The fixtures that must be refused by the unpack limit (checked with a 1 MB limit). */
export const OVER_LIMIT = new Set(["pdf-bomb.pdf", "png-ztxt-over-cap.png", "zip-bomb.zip"]);
/** Known gaps, filed as #297: a test fails loudly once one is closed. */
export const KNOWN_GAPS = new Set(["zip-sfx-junk-suffix-70k.bin"]);
