import { crc32, deflateSync } from "node:zlib";
import { SECRET } from "./share-fixtures.js";

/**
 * The #288 review's second round of share-check fixtures (synthetic token only), as its generator
 * made them: PDFs that hide objects in picture data or behind a second header, inline images the
 * check did not reach, PNGs drawn interlaced or through a palette, and text files that merely talk
 * about PDFs and must still be shared.
 */
const L = (s: string) => Buffer.from(s, "latin1");
const hex = (s: string) => Buffer.from(s, "latin1").toString("hex");

type Seg = string | Buffer | { obj: number; body: string | Buffer; xref?: boolean; hidden?: Record<number, string> };

/** A PDF from segments; objects get xref offsets (and `hidden` ones the offset of a marker inside them). */
function build(segs: Seg[], o: { header?: string; trailer?: string; xref?: boolean } = {}): Buffer {
  const header = o.header ?? "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const parts: Buffer[] = [L(header)];
  let len = parts[0]!.length;
  const offs: Record<number, number> = {};
  for (const s of segs) {
    let b: Buffer;
    if (typeof s === "object" && !Buffer.isBuffer(s)) {
      b = Buffer.concat([L(`${s.obj} 0 obj\n`), typeof s.body === "string" ? L(s.body) : s.body, L("\nendobj\n")]);
      if (s.xref !== false) offs[s.obj] = len;
      if (s.hidden) for (const [n, mark] of Object.entries(s.hidden)) offs[Number(n)] = len + b.indexOf(L(mark));
    } else b = typeof s === "string" ? L(s) : s;
    parts.push(b);
    len += b.length;
  }
  const trailer = o.trailer ?? "";
  if (o.xref !== false) {
    const max = Math.max(...Object.keys(offs).map(Number));
    const rows = ["xref", `0 ${max + 1}`, "0000000000 65535 f "];
    for (let i = 1; i <= max; i++) rows.push(offs[i] !== undefined ? String(offs[i]).padStart(10, "0") + " 00000 n " : "0000000000 65535 f ");
    parts.push(L(rows.join("\n") + `\ntrailer\n<< /Size ${max + 1} /Root 1 0 R ${trailer}>>\nstartxref\n${len}\n%%EOF\n`));
  } else parts.push(L(`trailer\n<< /Root 1 0 R ${trailer}>>\n%%EOF\n`));
  return Buffer.concat(parts);
}

const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const base = (contentRef = "5 0 R"): Seg[] => [
  { obj: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
  { obj: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
  { obj: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> /XObject << /Im1 6 0 R >> >> /Contents ${contentRef} >>` },
  { obj: 4, body: FONT },
];
const text = (s = SECRET) => L(`BT /F1 8 Tf 20 700 Td (${s}) Tj ET`);
const strm = (dict: string, data: Buffer, kw = "stream\n", end = "\nendstream") => Buffer.concat([L(`<< /Length ${data.length} ${dict} >>\n${kw}`), data, L(end)]);
const IMAGE = "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8";
const harmlessImg: Seg = { obj: 6, body: strm(IMAGE, Buffer.from([0x80])) };

function a85(buf: Buffer): string {
  let out = "";
  for (let i = 0; i < buf.length; i += 4) {
    const c = Buffer.alloc(4);
    buf.copy(c, 0, i, Math.min(i + 4, buf.length));
    const n = Math.min(4, buf.length - i);
    let v = c.readUInt32BE(0);
    if (v === 0 && n === 4) {
      out += "z";
      continue;
    }
    const d: string[] = [];
    for (let k = 0; k < 5; k++) {
      d.unshift(String.fromCharCode((v % 85) + 33));
      v = Math.floor(v / 85);
    }
    out += d.join("").slice(0, n + 1);
  }
  return out;
}

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer): Buffer {
  const t = L(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0);
  return Buffer.concat([len, t, data, c]);
}
function IHDR(w: number, h: number, bits = 8, ct = 0, il = 0): Buffer {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w);
  b.writeUInt32BE(h, 4);
  b[8] = bits;
  b[9] = ct;
  b[12] = il;
  return chunk("IHDR", b);
}
function sub(row: Buffer, bpp: number): Buffer {
  const o = Buffer.alloc(row.length + 1);
  o[0] = 1;
  for (let i = 0; i < row.length; i++) o[i + 1] = (row[i]! - (i >= bpp ? row[i - bpp]! : 0)) & 0xff;
  return o;
}
const IEND = () => chunk("IEND", Buffer.alloc(0));

/** Every round-2 fixture, by the reviewer's file name. */
export function roundTwoFixtures(): Record<string, Buffer> {
  const fx: Record<string, Buffer> = {};
  // A1/A2: an Info dictionary the xref places inside DCT (JPX) picture data.
  {
    const hidden = L(`\xff\xd8\xff\xe0 junk 9 0 obj\n<< /Title <${hex(SECRET)}> >>\nendobj\n more junk \xff\xd9`);
    fx["a1-info-in-dct.pdf"] = build([...base(), { obj: 5, body: strm("", L("BT ET")) }, { obj: 6, body: strm(`${IMAGE} /Filter /DCTDecode`, hidden), hidden: { 9: "9 0 obj" } }], { trailer: "/Info 9 0 R " });
    const jpx = L(`\x00\x00\x00\x0cjP  junk 9 0 obj\n<< /Title <${hex(SECRET)}> >>\nendobj\n`);
    fx["a2-info-in-jpx.pdf"] = build([...base(), { obj: 5, body: strm("", L("BT ET")) }, { obj: 6, body: strm(`${IMAGE} /Filter /JPXDecode`, jpx), hidden: { 9: "9 0 obj" } }], { trailer: "/Info 9 0 R " });
  }
  // A3: the page's content stream inside DCT data, its keyword `stream%`, with no endstream.
  {
    const z = deflateSync(text());
    const inner = Buffer.concat([L(`\xff\xd8 7 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream%\n`), z, L("\n\xff\xd9")]);
    fx["a3-content-in-dct-stream-pct.pdf"] = build([...base("7 0 R"), { obj: 5, body: strm("", L("BT ET")) }, { obj: 6, body: strm(`${IMAGE} /Filter /DCTDecode`, inner), hidden: { 7: "7 0 obj" } }]);
  }
  // A4: a second %PDF- (in a comment) made a new region, where an indirect /Filter found a decoy.
  {
    const z = deflateSync(text());
    fx["a4-region-decoy-filter.pdf"] = build([...base(), { obj: 7, body: "/FlateDecode" }, harmlessImg, "% %PDF-1.7 (a second header in a comment)\n", { obj: 7, body: "/DCTDecode", xref: false }, { obj: 5, body: strm("/Filter 7 0 R", z) }]);
  }
  // A5: no %PDF- header and no endstream; a reader rebuilds the xref and reads the stream.
  {
    const z = deflateSync(text());
    const segs = [...base(), harmlessImg, { obj: 5, body: Buffer.concat([L(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, L("\n")]) }];
    segs[4] = { obj: 6, body: Buffer.concat([L(`<< ${IMAGE} /Length 1 >>\nstream\n`), Buffer.from([0x80]), L("\n")]) };
    fx["a5-no-header-no-endstream.pdf"] = build(segs, { header: "", xref: false });
  }
  // A6/A7: a second inline image packed with Flate; one right after a `)`.
  {
    const pix = deflateSync(L(SECRET));
    const six = Buffer.concat([L(`q 10 0 0 10 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80 EI Q\nq 400 0 0 10 0 100 cm BI /W ${SECRET.length} /H 1 /CS /G /BPC 8 /F /Fl /L ${pix.length} ID `), pix, L(" EI Q\n")]);
    fx["a6-second-inline-image.pdf"] = build([...base(), { obj: 5, body: strm("/Filter /FlateDecode", deflateSync(six)) }, harmlessImg]);
    const seven = Buffer.concat([L(`q 400 0 0 10 0 100 cm (x)BI /W ${SECRET.length} /H 1 /CS /G /BPC 8 /F /Fl ID `), pix, L(" EI Q\n")]);
    fx["a7-inline-after-paren.pdf"] = build([...base(), { obj: 5, body: strm("/Filter /FlateDecode", deflateSync(seven)) }, harmlessImg]);
  }
  // A8: stream keyword variants.
  for (const [n, kw] of [["cr", "stream\r"], ["crlf", "stream\r\n"], ["sp-crlf", "stream  \r\n"]] as const) fx[`a8-stream-${n}.pdf`] = build([...base(), { obj: 5, body: strm("/Filter /FlateDecode", deflateSync(text()), kw) }, harmlessImg]);
  // A9: ASCII85 then Flate.
  {
    const z = deflateSync(text());
    fx["a9-a85-ws.pdf"] = build([...base(), { obj: 5, body: strm("/Filter [/A85 /Fl]", L(a85(z).replace(/(.{7})/g, "$1\n ") + "~>")) }, harmlessImg]);
    fx["a9-a85-no-gt.pdf"] = build([...base(), { obj: 5, body: strm("/Filter [/A85 /Fl]", L(a85(z) + "~")) }, harmlessImg]);
    fx["a9-a85-junk-after.pdf"] = build([...base(), { obj: 5, body: strm("/Filter [/A85 /Fl]", L(a85(z) + "~>junk")) }, harmlessImg]);
  }
  // A10: a Flate preset dictionary, LZW, Crypt, RunLength (the token in two literal runs, so it is not in the raw bytes).
  {
    fx["a10-flate-fdict.pdf"] = build([...base(), { obj: 5, body: strm("/Filter /FlateDecode", deflateSync(text(), { dictionary: L("BT ET Tf Tj") })) }, harmlessImg]);
    fx["a10-lzw.pdf"] = build([...base(), { obj: 5, body: strm("/Filter /LZWDecode", L("\x80\x0b\x60\x50\x22\x0c\x0c\x85\x01")) }, harmlessImg]);
    fx["a10-crypt.pdf"] = build([...base(), { obj: 5, body: strm("/Filter [/Crypt /FlateDecode] /DecodeParms [<< /Name /Identity >> null]", deflateSync(text())) }, harmlessImg]);
    const t = text();
    const half = 30;
    const runs = Buffer.concat([Buffer.from([half - 1]), t.subarray(0, half), Buffer.from([t.length - half - 1]), t.subarray(half), Buffer.from([128])]);
    fx["a10-runlength.pdf"] = build([...base(), { obj: 5, body: strm("/Filter /RunLengthDecode", runs) }, harmlessImg]);
  }
  // A11: a broken startxref with a body a reader recovers.
  {
    const good = build([...base(), { obj: 5, body: strm("/Filter /FlateDecode", deflateSync(text())) }, harmlessImg]);
    fx["a11-broken-xref.pdf"] = Buffer.from(good.toString("latin1").replace(/startxref\n\d+/, "startxref\n999999"), "latin1");
  }
  // A12: object stream B's /Length in object stream A; B holds the Info dictionary.
  {
    const bBody = deflateSync(L(`9 0 << /Title <${hex(SECRET)}> >>`));
    const aRaw = deflateSync(L(`20 0 ${bBody.length}`));
    const objA: Seg = { obj: 21, body: Buffer.concat([L(`<< /Type /ObjStm /N 1 /First ${"20 0 ".length} /Length ${aRaw.length} /Filter /FlateDecode >>\nstream\n`), aRaw, L("\nendstream")]) };
    const objB: Seg = { obj: 22, body: Buffer.concat([L(`<< /Type /ObjStm /N 1 /First ${"9 0 ".length} /Length 20 0 R /Filter /FlateDecode >>\nstream\n`), bBody, L("\nendstream")]) };
    fx["a12-nested-objstm.pdf"] = build([...base(), { obj: 5, body: strm("", L("BT ET")) }, harmlessImg, objA, objB], { xref: false, trailer: "/Info 9 0 R " });
  }

  const tok = L(SECRET);
  // P1: interlaced gray, one row: Adam7 passes 1, 2, 4 and 6 hold columns from 0, 4, 2 and 1.
  {
    const raw: Buffer[] = [];
    for (const [x0, dx] of [[0, 8], [4, 8], [2, 4], [1, 2]] as const) {
      const px: number[] = [];
      for (let x = x0; x < tok.length; x += dx) px.push(tok[x]!);
      if (px.length) raw.push(sub(Buffer.from(px), 1));
    }
    fx["p1-interlaced-sub.png"] = Buffer.concat([SIG, IHDR(tok.length, 1, 8, 0, 1), chunk("IDAT", deflateSync(Buffer.concat(raw))), IEND()]);
  }
  // P2: 16-bit gray, Sub filter.
  fx["p2-16bit-sub.png"] = Buffer.concat([SIG, IHDR(tok.length / 2, 1, 16, 0, 0), chunk("IDAT", deflateSync(sub(Buffer.from(tok), 2))), IEND()]);
  // P3: a palette in reversed order, so PLTE is not the token in order; the drawn RGB spells it.
  {
    const t = Buffer.concat([tok, Buffer.alloc((3 - (tok.length % 3)) % 3)]);
    const n = t.length / 3;
    const plte = Buffer.alloc(n * 3);
    const idx = Buffer.alloc(n);
    [...Array(n).keys()].reverse().forEach((src, slot) => {
      t.copy(plte, slot * 3, src * 3, src * 3 + 3);
      idx[src] = slot;
    });
    fx["p3-palette-shuffled.png"] = Buffer.concat([SIG, IHDR(n, 1, 8, 3, 0), chunk("PLTE", plte), chunk("IDAT", deflateSync(Buffer.concat([Buffer.from([0]), idx]))), IEND()]);
  }
  const z = Buffer.concat([L("Comment\0\0"), deflateSync(tok)]);
  const pixel = chunk("IDAT", deflateSync(Buffer.from([0, 0])));
  {
    const c = chunk("zTXt", z);
    c.writeUInt32BE((c.readUInt32BE(c.length - 4) ^ 1) >>> 0, c.length - 4);
    fx["p4-ztxt-bad-crc.png"] = Buffer.concat([SIG, IHDR(1, 1), c, pixel, IEND()]);
  }
  fx["p5-ztxt-after-junk.png"] = Buffer.concat([SIG, IHDR(1, 1), pixel, IEND(), L("\x01\x02junk!"), chunk("zTXt", z)]);
  fx["p6-itxt-after-iend.png"] = Buffer.concat([SIG, IHDR(1, 1), pixel, IEND(), chunk("iTXt", Buffer.concat([L("Comment\0\x01\x00en\0\0"), deflateSync(tok)]))]);

  // Text that talks about PDFs: shared.
  fx["f1-notes.md"] = L("# PDF notes\n\nEach object holds a dictionary, then `stream`, the data, and `endstream`.\n");
  fx["f2-pdf-writer.ts"] = L('out.push("stream\\n");\nout.push(data);\nout.push("\\nendstream\\nendobj\\n");\n');
  fx["f3-log.txt"] = L("2026-12-08 INFO wrote report.pdf (%PDF-1.7)\n2026-12-08 DEBUG flushing stream\n2026-12-08 INFO done\n");
  fx["f4-hexdump.txt"] = L("00000000  25 50 44 46 2d 31 2e 37  |%PDF-1.7|\n1 0 obj\n<< /Length 3 >>\nstream\nabc\nendstream\nendobj\n");
  fx["f5-plain-stream-word.txt"] = L("We stream\nlogs to disk.\n");
  fx["f6-only-header-word.txt"] = L("The file starts with %PDF- then a version.\n");
  return fx;
}
