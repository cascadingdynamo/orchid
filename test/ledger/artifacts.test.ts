import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { artifactProblem, externalIn, readArtifact, secretFile, secretIn } from "../../src/ledger/artifacts.js";
import { tempDir } from "../helpers.js";

/**
 * What `orchid share` refuses (#136). Every secret here is fake, built at run time so no scanner
 * mistakes this file for a leak; no real secrets file on the machine is read.
 */

const FAKE = {
  ghp: "ghp_" + "A1b2C3d4E5".repeat(4),
  pat: "github_pat_" + "11AAAAAAA0" + "x".repeat(40),
  sk: "sk-" + "proj-" + "Zz9".repeat(12),
  xox: "xoxb-" + "1234567890-" + "abcdefABCDEF",
  key: "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
};

/** A zip of `files` (deflated, or stored), with `encrypted` setting the encryption flag. */
function zip(files: Record<string, string | Buffer>, o: { stored?: boolean; encrypted?: boolean; declare?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const packed = o.stored ? data : deflateRawSync(data);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(o.encrypted ? 1 : 0, 6);
    local.writeUInt16LE(o.stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(o.declare ?? data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(o.encrypted ? 1 : 0, 8);
    central.writeUInt16LE(o.stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(o.declare ?? data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    centrals.push(central, n);
    offset += 30 + n.length + packed.length;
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

/** Set the checksum of the tar header at the start of `buf`, as tar writes it (unsigned sum, checksum field as spaces). */
function tarSum(buf: Buffer): Buffer {
  buf.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i]!;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return buf;
}

/** A ustar archive of `files`. */
function tar(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const head = Buffer.alloc(512);
    head.write(name, 0, "utf8");
    head.write("0000644\0", 100, "latin1");
    head.write(data.length.toString(8).padStart(11, "0") + "\0", 124, "latin1");
    head.write("0", 156, "latin1");
    head.write("ustar\0" + "00", 257, "latin1");
    parts.push(tarSum(head), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

const PAGE = `<!doctype html><html><head><style>body{font:16px sans-serif;background:url(data:image/png;base64,iVBORw0KGgo=)}</style></head>
<body><a href="#two">Two columns</a><img src="data:image/png;base64,iVBORw0KGgo="><script>document.body.dataset.ready = "1";</script></body></html>`;

describe("secrets in what is shared", () => {
  it("finds private-key headers and common token prefixes, and nothing in ordinary text", () => {
    expect(secretIn(`token=${FAKE.ghp}`)).toContain("GitHub");
    expect(secretIn(FAKE.pat)).toContain("github_pat_");
    expect(secretIn(`OPENAI_KEY=${FAKE.sk}`)).toContain("sk-");
    expect(secretIn(FAKE.xox)).toContain("Slack");
    expect(secretIn(FAKE.key)).toBe("a private key");
    expect(secretIn("The task-list uses a sk-short id and ghp_ is a prefix we document.")).toBeUndefined();
  });

  it("refuses credential paths by name and folder, and git's and Orchid's own state", () => {
    for (const p of [".env", "config/.env.local", "secrets/notes.txt", "keys/server.pem", "id_ed25519", ".npmrc", "api_token.txt", ".git/config", ".orchid/ledger.db"]) expect(secretFile(p), p).toBe(true);
    // A CR in a name is part of it (#317, class 5).
    for (const p of [".env.\rx", "a\rb.pem"]) expect(secretFile(p), JSON.stringify(p)).toBe(true);
    for (const p of ["proto/index.html", "docs/diagram.svg", "report.md", "data/rows.csv"]) expect(secretFile(p), p).toBe(false);
  });

  it("looks inside zips and gzips: a secret, a credential file, an encrypted or nested archive is refused", () => {
    expect(artifactProblem("proto.zip", zip({ "index.html": PAGE, "notes.txt": "fine" }))).toBeUndefined();
    expect(artifactProblem("proto.zip", zip({ "index.html": PAGE }, { stored: true }))).toBeUndefined();
    expect(artifactProblem("proto.zip", zip({ "app/config.js": `const key = "${FAKE.ghp}";` }))).toMatch(/app\/config\.js in proto\.zip contains what looks like a GitHub token/);
    expect(artifactProblem("proto.zip", zip({ "app/.env": "PASSWORD=hunter2" }))).toMatch(/app\/\.env in proto\.zip looks like it holds secrets/);
    expect(artifactProblem("proto.zip", zip({ "a.txt": "x" }, { encrypted: true }))).toMatch(/encrypted/);
    expect(artifactProblem("proto.zip", zip({ "inner.zip": zip({ "a.txt": "x" }) }))).toMatch(/holds another archive/);
    expect(artifactProblem("rows.csv.gz", gzipSync(Buffer.from(`a,b\n1,${FAKE.sk}\n`)))).toMatch(/sk-/);
    expect(artifactProblem("rows.csv.gz", gzipSync(Buffer.from("a,b\n1,2\n")))).toBeUndefined();
    expect(artifactProblem("proto.7z", Buffer.from("7z"))).toMatch(/cannot look inside/);
    expect(artifactProblem("key.txt", Buffer.from(FAKE.key))).toMatch(/private key/);
  });
});

describe("HTML prototypes", () => {
  it("passes a self-contained page and refuses one that reaches another host", () => {
    expect(externalIn(PAGE)).toBeUndefined();
    const refused: [string, RegExp][] = [
      ['<script src="https://cdn.example.com/react.js"></script>', /another host/],
      ['<link rel="stylesheet" href="//fonts.example.com/a.css">', /another host/],
      ["<style>body{background:url('http://example.com/bg.png')}</style>", /url\(\)/],
      ['<style>@import "https://example.com/a.css";</style>', /@import/],
      ['<script>fetch("/api/rows")</script>', /network call/],
      ["<script>new WebSocket('wss://example.com')</script>", /network call/],
      ["<script>const x = new XMLHttpRequest()</script>", /network call/],
      ['<meta http-equiv="refresh" content="0;url=https://example.com">', /meta refresh/],
      ['<base href="https://example.com/">', /another host|base/],
      ['<base target="_self">', /base/],
      ['<svg><image xlink:href="https://example.com/a.png"/></svg>', /another host/],
    ];
    for (const [html, why] of refused) expect(externalIn(html), html).toMatch(why);
    // The same check applies inside a zip.
    expect(artifactProblem("proto.zip", zip({ "index.html": refused[0]![0] }))).toMatch(/index\.html in proto\.zip is not self-contained/);
    expect(artifactProblem("proto.html", Buffer.from(refused[0]![0]))).toMatch(/proto\.html is not self-contained/);
  });
});

describe("reading a file to share", () => {
  it("reads it once inside the roots, and refuses a link out of them and a credential path", async () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(path.join(outside, "report.md"), "# Findings\n");
    mkdirSync(path.join(root, "out"), { recursive: true });
    writeFileSync(path.join(root, "out", "report.md"), "# Findings\n");
    const rel = (real: string) => path.relative(root, real).split(path.sep).join("/");
    expect((await readArtifact(path.join(root, "out", "report.md"), [root], rel)).bytes.toString()).toBe("# Findings\n");
    symlinkSync(path.join(outside, "report.md"), path.join(root, "out", "linked.md"));
    await expect(readArtifact(path.join(root, "out", "linked.md"), [root], rel)).rejects.toThrow(/outside the project/);
    mkdirSync(path.join(root, "secrets"));
    writeFileSync(path.join(root, "secrets", "notes.txt"), "nothing real");
    await expect(readArtifact(path.join(root, "secrets", "notes.txt"), [root], rel)).rejects.toThrow(/looks like it holds secrets/);
    writeFileSync(path.join(root, ".env"), "FAKE=1");
    await expect(readArtifact(path.join(root, ".env"), [root], rel)).rejects.toThrow(/looks like it holds secrets/);
  });
});

describe("archives are read by what they are, within a real size limit (#136 review)", () => {
  it("reads tars, plain and gzipped, and finds what is inside", () => {
    expect(artifactProblem("rows.tar", tar({ "rows.csv": "a,b\n1,2\n" }))).toBeUndefined();
    expect(artifactProblem("rows.tar", tar({ "app/config.js": `k = "${FAKE.xox}"` }))).toMatch(/app\/config\.js in rows\.tar contains what looks like a Slack token/);
    expect(artifactProblem("rows.tar.gz", gzipSync(tar({ "deploy/id_rsa": "nothing" })))).toMatch(/deploy\/id_rsa in rows\.tar\.gz looks like it holds secrets/);
    expect(artifactProblem("site.tgz", gzipSync(tar({ "index.html": '<img src="https://example.com/a.png">' })))).toMatch(/index\.html in site\.tgz is not self-contained/);
  });

  it("sniffs renamed archives and office files instead of trusting the name", () => {
    expect(artifactProblem("report.docx", zip({ "word/document.xml": `<t>${FAKE.ghp}</t>` }))).toMatch(/word\/document\.xml in report\.docx contains what looks like a GitHub token/);
    expect(artifactProblem("data.bin", tar({ "x.txt": FAKE.key }))).toMatch(/private key/);
    expect(artifactProblem("notes.txt", gzipSync(Buffer.from(FAKE.sk)))).toMatch(/sk-/);
    expect(artifactProblem("icon.svgz", gzipSync(Buffer.from('<svg><image href="https://example.com/a.png"/></svg>')))).toMatch(/icon\.svg in icon\.svgz is not self-contained/);
    expect(artifactProblem("blob.dat", Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), Buffer.alloc(10)]))).toMatch(/cannot look inside/);
  });

  it("counts the bytes actually unpacked: a zip that lies about its sizes, many entries, and a gzip are all capped", () => {
    const big = Buffer.alloc(300_000, 0x41);
    // The header says 10 bytes; it inflates to 300 KB, over a 100 KB limit.
    expect(artifactProblem("bomb.zip", zip({ "a.txt": big }, { declare: 10 }), 100_000)).toMatch(/too large to check/);
    // Each entry fits; together they do not.
    const parts = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`p${i}.txt`, Buffer.alloc(30_000, 0x42)]));
    expect(artifactProblem("parts.zip", zip(parts), 100_000)).toMatch(/too large to check/);
    // 150 KB unpacked (twice for a moment, as zlib joins its pieces), and each file read once as text
    // to scan it (#288 review, round 4: what unpacking really holds counts, text too).
    expect(artifactProblem("parts.zip", zip(parts), 600_000)).toBeUndefined();
    expect(artifactProblem("big.csv.gz", gzipSync(big), 100_000)).toMatch(/too large to check/);
    expect(artifactProblem("stored.zip", zip({ "a.txt": big }, { stored: true, declare: 10 }), 100_000)).toMatch(/too large to check/);
  });
});

describe("HTML checks see through encoding (#136 review)", () => {
  it("catches later srcset candidates, character references and whitespace inside attribute values", () => {
    expect(externalIn('<img srcset="a.png 1x, https://example.com/b.png 2x">')).toMatch(/srcset/);
    expect(externalIn('<img srcset="a.png 1x, b.png 2x" src="a.png">')).toBeUndefined();
    expect(externalIn('<script src="https&#58;//example.com/x.js"></script>')).toMatch(/another host/);
    expect(externalIn('<img src="&#x2F;&#x2F;example.com/a.png">')).toMatch(/another host/);
    expect(externalIn('<a href="ht&Tab;tps://example.com">x</a>')).toMatch(/another host/);
    expect(externalIn('<img src=" /\n/example.com/a.png">')).toMatch(/another host/);
    expect(externalIn(PAGE)).toBeUndefined();
  });
});


/** A one-file ustar archive whose size field is `size` as written, whatever the content. */
function tarWithSize(size: string, content = "x"): Buffer {
  const head = Buffer.alloc(512);
  head.write("a.txt", 0, "utf8");
  head.write("0000644\0", 100, "latin1");
  head.write(size, 124, "latin1");
  head.write("0", 156, "latin1");
  head.write("ustar\0" + "00", 257, "latin1");
  const data = Buffer.from(content);
  return Buffer.concat([tarSum(head), data, Buffer.alloc((512 - (data.length % 512)) % 512), Buffer.alloc(1024)]);
}

describe("broken archives are refused, never looped over (#136 second review)", () => {
  it("refuses a tar whose size is negative, not octal, base-256 or past the end, plain or gzipped", () => {
    for (const size of ["-1000\0", "-0000001000\0", "0000000009\0", "zz\0", "+12\0", "\0", "00000077777\0"]) {
      expect(artifactProblem("rows.tar", tarWithSize(size)), JSON.stringify(size)).toMatch(/rows\.tar is not a tar Orchid can read/);
      expect(artifactProblem("rows.tgz", gzipSync(tarWithSize(size))), JSON.stringify(size)).toMatch(/rows\.tgz is not a tar Orchid can read/);
    }
    const b256 = tarWithSize("");
    b256[124] = 0x80;
    expect(artifactProblem("rows.tar", b256)).toMatch(/not a tar Orchid can read/);
    // A truncated tar: the header promises more than the file holds.
    const cut = tar({ "a.txt": "y".repeat(2000) }).subarray(0, 1024);
    expect(artifactProblem("rows.tar", cut)).toMatch(/not a tar Orchid can read/);
    // Sizes padded with spaces, as some tars write them, still read.
    expect(artifactProblem("rows.tar", tarWithSize("     34 \0", FAKE.xox))).toMatch(/Slack token/);
  });

  it("finds a zip with a stub in front of it, whatever its name", () => {
    const stub = Buffer.concat([Buffer.from("MZ\x90\0 self-extractor stub "), Buffer.alloc(3000, 0x90)]);
    expect(artifactProblem("setup.exe", Buffer.concat([stub, zip({ "conf/app.js": `t = "${FAKE.ghp}"` })]))).toMatch(/conf\/app\.js in setup\.exe contains what looks like a GitHub token/);
    expect(artifactProblem("report.docx", Buffer.concat([stub, zip({ "word/document.xml": "<t>fine</t>" })]))).toBeUndefined();
  });

  it("does not read entity names off the object prototype", () => {
    expect(() => externalIn("&constructor;&__proto__;&toString;&hasOwnProperty")).not.toThrow();
    expect(externalIn("<p>&constructor; &toString;</p>")).toBeUndefined();
  });
});

/** One tar header of type `type` for `name`, followed by `data`, padded to a block. */
function tarHead(name: string, type: string, data: string | Buffer = "", size?: number): Buffer {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const head = Buffer.alloc(512);
  head.write(name, 0, "utf8");
  head.write("0000644\0", 100, "latin1");
  head.write((size ?? body.length).toString(8).padStart(11, "0") + "\0", 124, "latin1");
  head.write(type, 156, "latin1");
  head.write("ustar\0" + "00", 257, "latin1");
  return Buffer.concat([tarSum(head), body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** A pax extended header body of `records` (key=value pairs). */
function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([k, v]) => {
      const rest = ` ${k}=${v}\n`;
      let len = rest.length + 1;
      while (String(len).length + rest.length !== len) len++;
      return `${len}${rest}`;
    })
    .join("");
}

const tarOf = (...parts: Buffer[]) => Buffer.concat([...parts, Buffer.alloc(1024)]);

describe("nothing in an archive goes unscanned (#222)", () => {
  const stub = Buffer.concat([Buffer.from("MZ\x90\0 self-extractor stub "), Buffer.alloc(3000, 0x90)]);
  const trailing = Buffer.alloc(700, 0x20);

  it("finds a stubbed zip with bytes after it, which unzip still reads", () => {
    expect(artifactProblem("setup.exe", Buffer.concat([stub, zip({ "conf/app.js": `t = "${FAKE.ghp}"` }), trailing]))).toMatch(/conf\/app\.js in setup\.exe contains what looks like a GitHub token/);
    expect(artifactProblem("setup.exe", Buffer.concat([zip({ "conf/app.js": `t = "${FAKE.ghp}"` }), trailing]))).toMatch(/GitHub token/);
    expect(artifactProblem("report.docx", Buffer.concat([stub, zip({ "word/document.xml": "<t>fine</t>" }), trailing]))).toBeUndefined();
  });

  it("refuses a file that looks like a zip but cannot be read, never scanning it as plain text", () => {
    const good = zip({ "a.txt": "fine" });
    const brokenDir = Buffer.from(good);
    brokenDir.writeUInt32LE(0, good.length - 22 - 46 - 5);
    expect(artifactProblem("data.bin", Buffer.concat([stub, brokenDir, trailing]))).toMatch(/data\.bin looks like a zip but Orchid can't read it, so it isn't shared/);
    // A local header at the start and no end record.
    expect(artifactProblem("a.zip", good.subarray(0, 40))).toMatch(/looks like a zip but Orchid can't read it/);
    // An end record pointing nowhere, after a real zip: no extractor lists a file through it, so
    // only the real one is read (#229).
    const bogus = Buffer.alloc(22);
    bogus.writeUInt32LE(0x06054b50, 0);
    bogus.writeUInt16LE(1, 10);
    bogus.writeUInt32LE(46, 12);
    bogus.writeUInt32LE(9_999_999, 16);
    expect(artifactProblem("a.zip", Buffer.concat([good, bogus]))).toBeUndefined();
    // One pointing at a central directory header that does not parse is read, and refused.
    const pointing = Buffer.from(bogus);
    pointing.writeUInt32LE(good.length - 22 - 46 - 5, 16);
    expect(artifactProblem("a.zip", Buffer.concat([good, pointing]))).toMatch(/looks like a zip but Orchid can't read it/);
  });

  it("scans tar entries of types it does not know as files, as POSIX tar extracts them", () => {
    expect(artifactProblem("rows.tar", tarOf(tarHead("app/config.js", "X", `k = "${FAKE.xox}"`)))).toMatch(/app\/config\.js in rows\.tar contains what looks like a Slack token/);
    for (const t of ["A", "S", "M", "D"]) expect(artifactProblem("rows.tar", tarOf(tarHead("a.txt", t, FAKE.key))), t).toMatch(/private key/);
    expect(artifactProblem("rows.tar", tarOf(tarHead("a.txt", "X", "fine")))).toBeUndefined();
  });

  it("refuses tar types it cannot classify, and link, device or folder entries that claim data", () => {
    for (const t of ["q", "9", "#", "\x80"]) expect(artifactProblem("rows.tar", tarOf(tarHead("a.txt", t, "fine"))), JSON.stringify(t)).toMatch(/rows\.tar is not a tar Orchid can read/);
    for (const t of ["1", "2", "3", "4", "5", "6"]) {
      expect(artifactProblem("rows.tar", tarOf(tarHead("a", t, FAKE.key))), t).toMatch(/not a tar Orchid can read/);
      expect(artifactProblem("rows.tar", tarOf(tarHead("a", t), tarHead("b.txt", "0", "fine"))), t).toBeUndefined();
    }
  });

  it("reads pax and GNU long-name headers: their names, their sizes and their own content", () => {
    // Clean archives with metadata headers pass.
    expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", pax({ path: "long/rows.csv", mtime: "1" })), tarHead("rows.csv", "0", "a,b\n")))).toBeUndefined();
    expect(artifactProblem("rows.tar", tarOf(tarHead("././@LongLink", "L", "long/rows.csv\0"), tarHead("rows.cs", "0", "a,b\n")))).toBeUndefined();
    expect(artifactProblem("rows.tar", tarOf(tarHead("pax_global_header", "g", pax({ comment: "made here" })), tarHead("a.txt", "0", "fine")))).toBeUndefined();
    // The name a pax or GNU header gives is checked.
    expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", pax({ path: "deploy/.env" })), tarHead("notes.txt", "0", "A=1")))).toMatch(/deploy\/\.env in rows\.tar looks like it holds secrets/);
    expect(artifactProblem("rows.tar", tarOf(tarHead("././@LongLink", "L", "deploy/id_rsa\0"), tarHead("notes.txt", "0", "x")))).toMatch(/deploy\/id_rsa in rows\.tar looks like it holds secrets/);
    // Their content is scanned too.
    expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", pax({ comment: FAKE.ghp })), tarHead("a.txt", "0", "fine")))).toMatch(/GitHub token/);
    expect(artifactProblem("rows.tar", tarOf(tarHead("././@LongLink", "K", FAKE.sk), tarHead("a", "2")))).toMatch(/sk-/);
    // A pax size that differs from the header's would make tar read the archive differently: refused.
    expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", pax({ size: "0" })), tarHead("a.txt", "0", FAKE.key)))).toMatch(/not a tar Orchid can read/);
    expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", pax({ size: "4" })), tarHead("a.txt", "0", "fine")))).toBeUndefined();
    // Broken pax records are refused.
    for (const bad of ["zz path=a\n", "0 path=a\n", "99 path=a\n", "8 path=a", "6 nokey\n"]) expect(artifactProblem("rows.tar", tarOf(tarHead("PaxHeaders/a", "x", bad), tarHead("a.txt", "0", "fine"))), JSON.stringify(bad)).toMatch(/not a tar Orchid can read/);
  });
});


/** The secret the #224 review hid in archives that unzip, bsdtar and 7z unpack. */
const SEC = Buffer.from("token=" + FAKE.ghp + "\n");
const GOOD = Buffer.from("hello world\n");

/** Zip parts written field by field, so a test can make the local header and the directory disagree. */
function zLocal(name: string, data: Buffer, method: number, crc: number, size: number, flags = 0, extra: Buffer = Buffer.alloc(0)): Buffer {
  const n = Buffer.from(name);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(flags, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(data.length, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(n.length, 26);
  h.writeUInt16LE(extra.length, 28);
  return Buffer.concat([h, n, extra, data]);
}
function zCentral(name: string, method: number, crc: number, packed: number, size: number, offset: number, flags = 0, extra: Buffer = Buffer.alloc(0)): Buffer {
  const n = Buffer.from(name);
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(flags, 8);
  h.writeUInt16LE(method, 10);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(packed, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(n.length, 28);
  h.writeUInt16LE(extra.length, 30);
  h.writeUInt32LE(offset, 42);
  return Buffer.concat([h, n, extra]);
}
function zEnd(count: number, dirSize: number, dirAt: number): Buffer {
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(dirSize, 12);
  e.writeUInt32LE(dirAt, 16);
  return e;
}
/** A deflated entry: its local header and data, and its directory record at `offset`. */
function zEntry(name: string, plain: Buffer, offset: number, o: { method?: number; dirMethod?: number } = {}): { local: Buffer; central: Buffer } {
  const method = o.method ?? 8;
  const data = method === 8 ? deflateRawSync(plain) : plain;
  return { local: zLocal(name, data, method, crc32(plain), plain.length), central: zCentral(name, o.dirMethod ?? method, crc32(plain), data.length, plain.length, offset) };
}

describe("the #224 review's archives: everything that leaves is scanned, and zips are read strictly", () => {
  const notShared = /GitHub token/;
  const unreadable = /looks like a zip but Orchid can't read it, so it isn't shared/;

  it("scans the raw bytes: a stub, trailing bytes, gzip header fields and trailing garbage", () => {
    const a = zEntry("a.txt", GOOD, 0);
    const z = Buffer.concat([a.local, a.central, zEnd(1, a.central.length, a.local.length)]);
    expect(artifactProblem("A_stub.zip", Buffer.concat([SEC, z]))).toMatch(notShared);
    expect(artifactProblem("A2_trail.zip", Buffer.concat([z, SEC]))).toMatch(notShared);
    expect(artifactProblem("a.zip", z)).toBeUndefined();
    // A zip comment and an entry name.
    const commented = Buffer.concat([a.local, a.central, zEnd(1, a.central.length, a.local.length)]);
    commented.writeUInt16LE(SEC.length, commented.length - 2);
    expect(artifactProblem("c.zip", Buffer.concat([commented, SEC]))).toMatch(notShared);
    const named = zEntry(`${FAKE.ghp}.txt`, GOOD, 0);
    expect(artifactProblem("n.zip", Buffer.concat([named.local, named.central, zEnd(1, named.central.length, named.local.length)]))).toMatch(/A file name in n\.zip contains what looks like a GitHub token/);
    // gzip FCOMMENT, trailing garbage, a second member.
    const body = deflateRawSync(GOOD);
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(GOOD), 0);
    trailer.writeUInt32LE(GOOD.length, 4);
    const comment = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0x10, 0, 0, 0, 0, 0, 0xff]), SEC.subarray(0, -1), Buffer.from([0]), body, trailer]);
    expect(artifactProblem("G_comment.gz", comment)).toMatch(notShared);
    expect(artifactProblem("H2_trail.gz", Buffer.concat([gzipSync(GOOD), Buffer.from([0, 0]), SEC]))).toMatch(notShared);
    expect(artifactProblem("H_multi.gz", Buffer.concat([gzipSync(GOOD), gzipSync(SEC)]))).toMatch(notShared);
  });

  it("scans the whole tar: header fields, entries after the end blocks, padding", () => {
    const link = tarHead("l", "2");
    link.write(FAKE.ghp, 157, "latin1");
    tarSum(link);
    expect(artifactProblem("F_link.tar", tarOf(link))).toMatch(notShared);
    expect(artifactProblem("F_link.tgz", gzipSync(tarOf(link)))).toMatch(notShared);
    const owner = tarHead("a.txt", "0", "fine");
    owner.write(FAKE.xox, 265, "latin1");
    tarSum(owner);
    expect(artifactProblem("u.tar", tarOf(owner))).toMatch(/Slack token/);
    expect(artifactProblem("I_afterzero.tgz", gzipSync(Buffer.concat([tar({ "a.txt": GOOD }), tar({ "s.txt": SEC })])))).toMatch(notShared);
    const head = tarHead("a.txt", "0", GOOD).subarray(0, 512);
    const padded = Buffer.concat([GOOD, SEC, Buffer.alloc(512 - GOOD.length - SEC.length)]);
    expect(artifactProblem("J_pad.tgz", gzipSync(Buffer.concat([head, padded, Buffer.alloc(1024)])))).toMatch(notShared);
    expect(artifactProblem("rows.tar", tarOf(tarHead(`${FAKE.ghp}.txt`, "0", "fine")))).toMatch(/A file name in rows\.tar contains what looks like a GitHub token/);
  });

  it("refuses a GNU sparse entry with extension blocks", () => {
    const sparse = tarHead("a.txt", "S", "fine");
    sparse[482] = 1;
    tarSum(sparse);
    expect(artifactProblem("rows.tar", tarOf(sparse))).toMatch(/rows\.tar is not a tar Orchid can read/);
  });

  it("refuses a directory whose count disagrees with its records (B_count)", () => {
    const a = zEntry("a.txt", GOOD, 0);
    const s = zEntry("s.txt", SEC, a.local.length);
    const dir = Buffer.concat([a.central, s.central]);
    const at = a.local.length + s.local.length;
    expect(artifactProblem("B_count.zip", Buffer.concat([a.local, s.local, dir, zEnd(1, dir.length, at)]))).toMatch(unreadable);
    expect(artifactProblem("ok.zip", Buffer.concat([a.local, s.local, dir, zEnd(2, dir.length, at)]))).toMatch(notShared);
  });

  it("refuses zip64 and anything between the directory and the end record (C_zip64, C2_zip64)", () => {
    // C2: the 32-bit end record covers both directories and the zip64 records; the zip64 one lists the secret.
    const a = zEntry("a.txt", Buffer.from("hello\n"), 0);
    const s = zEntry("s.txt", SEC, a.local.length);
    let body = Buffer.concat([a.local, s.local]);
    const cd1At = body.length;
    body = Buffer.concat([body, a.central]);
    const cd2At = body.length;
    body = Buffer.concat([body, s.central]);
    const z64At = body.length;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeBigUInt64LE(1n, 24);
    z64.writeBigUInt64LE(1n, 32);
    z64.writeBigUInt64LE(BigInt(s.central.length), 40);
    z64.writeBigUInt64LE(BigInt(cd2At), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(z64At), 8);
    loc.writeUInt32LE(1, 16);
    body = Buffer.concat([body, z64, loc]);
    expect(artifactProblem("C2_zip64.zip", Buffer.concat([body, zEnd(1, body.length - cd1At, cd1At)]))).toMatch(/zip64|looks like a zip but Orchid can't read it/);
    // C: the 32-bit end record points at the first directory only, with the zip64 records between.
    expect(artifactProblem("C_zip64.zip", Buffer.concat([body, zEnd(1, a.central.length, cd1At)]))).toMatch(/zip64|looks like a zip but Orchid can't read it/);
  });

  it("refuses a local header that disagrees with its directory record, or data whose CRC is wrong (D_methodmix)", () => {
    const d = zEntry("s.txt", SEC, 0, { method: 8, dirMethod: 0 });
    expect(artifactProblem("D_methodmix.zip", Buffer.concat([d.local, d.central, zEnd(1, d.central.length, d.local.length)]))).toMatch(unreadable);
    const plain = Buffer.from("fine\n");
    const wrongCrc = zCentral("a.txt", 0, 1234, plain.length, plain.length, 0);
    const local = zLocal("a.txt", plain, 0, 1234, plain.length);
    expect(artifactProblem("crc.zip", Buffer.concat([local, wrongCrc, zEnd(1, wrongCrc.length, local.length)]))).toMatch(unreadable);
    const otherName = zEntry("a.txt", GOOD, 0);
    const renamed = Buffer.concat([zLocal("b.txt", deflateRawSync(GOOD), 8, crc32(GOOD), GOOD.length), otherName.central]);
    expect(artifactProblem("name.zip", Buffer.concat([renamed, zEnd(1, otherName.central.length, renamed.length - otherName.central.length)]))).toMatch(unreadable);
    const flags = zEntry("a.txt", GOOD, 0);
    flags.local.writeUInt16LE(1, 6);
    expect(artifactProblem("flags.zip", Buffer.concat([flags.local, flags.central, zEnd(1, flags.central.length, flags.local.length)]))).toMatch(unreadable);
  });

  it("refuses local headers the directory does not list (E_localonly)", () => {
    const hidden = zLocal("s.txt", deflateRawSync(SEC), 8, crc32(SEC), SEC.length);
    const a = zEntry("a.txt", GOOD, hidden.length);
    const files = Buffer.concat([hidden, a.local]);
    expect(artifactProblem("E_localonly.zip", Buffer.concat([files, a.central, zEnd(1, a.central.length, files.length)]))).toMatch(unreadable);
    // The same hidden entry as a "stub" in front, with offsets counted from after it.
    const b = zEntry("a.txt", GOOD, 0);
    expect(artifactProblem("E2.zip", Buffer.concat([hidden, b.local, b.central, zEnd(1, b.central.length, b.local.length)]))).toMatch(unreadable);
    // A gap between entries.
    const c = zEntry("a.txt", GOOD, 0);
    const gap = Buffer.alloc(7);
    const d = zEntry("b.txt", GOOD, c.local.length + gap.length);
    const dir = Buffer.concat([c.central, d.central]);
    const at = c.local.length + gap.length + d.local.length;
    expect(artifactProblem("gap.zip", Buffer.concat([c.local, gap, d.local, dir, zEnd(2, dir.length, at)]))).toMatch(unreadable);
    expect(artifactProblem("nogap.zip", zip({ "a.txt": "x", "b.txt": "y" }))).toBeUndefined();
  });

  it("reads data descriptors, with and without their signature", () => {
    for (const sig of [true, false]) {
      const data = deflateRawSync(GOOD);
      const local = zLocal("a.txt", data, 8, 0, 0, 8);
      const desc = Buffer.alloc(sig ? 16 : 12);
      let o = 0;
      if (sig) o = desc.writeUInt32LE(0x08074b50, 0);
      o = desc.writeUInt32LE(crc32(GOOD), o);
      o = desc.writeUInt32LE(data.length, o);
      desc.writeUInt32LE(GOOD.length, o);
      const central = zCentral("a.txt", 8, crc32(GOOD), data.length, GOOD.length, 0, 8);
      const files = Buffer.concat([local, desc]);
      expect(artifactProblem("dd.zip", Buffer.concat([files, central, zEnd(1, central.length, files.length)])), String(sig)).toBeUndefined();
    }
  });
});

describe("credential paths are judged after . and .. are resolved (#224 review)", () => {
  it("catches ./.git/config, a/../.git/x and ./.env", () => {
    for (const p of ["./.git/config", "a/../.git/x", ".//.orchid/ledger.db", "./.env", "a/./b/../.npmrc", "x/../../.git/HEAD"]) expect(secretFile(p), p).toBe(true);
    for (const p of ["./docs/report.md", "a/../b/index.html"]) expect(secretFile(p), p).toBe(false);
  });
});


/** An Info-ZIP Unicode extra field (0x7075 path, 0x6375 comment) naming `text` for the header field `orig`. */
function unicodeExtra(id: number, orig: string, text: string): Buffer {
  const t = Buffer.from(text);
  const h = Buffer.alloc(9);
  h.writeUInt16LE(id, 0);
  h.writeUInt16LE(5 + t.length, 2);
  h.writeUInt8(1, 4);
  h.writeUInt32LE(crc32(Buffer.from(orig)), 5);
  return Buffer.concat([h, t]);
}
/** A one-entry stored zip whose headers carry `extra` (local) and `centralExtra`. */
function zipWithExtra(name: string, data: Buffer, extra: Buffer, centralExtra: Buffer = extra): Buffer {
  const local = zLocal(name, data, 0, crc32(data), data.length, 0, extra);
  const central = zCentral(name, 0, crc32(data), data.length, data.length, 0, 0, centralExtra);
  return Buffer.concat([local, central, zEnd(1, central.length, local.length)]);
}
const desc = (crc: number, packed: number, size: number) => {
  const d = Buffer.alloc(16);
  d.writeUInt32LE(0x08074b50, 0);
  d.writeUInt32LE(crc, 4);
  d.writeUInt32LE(packed, 8);
  d.writeUInt32LE(size, 12);
  return d;
};

describe("names every extractor might use are checked (#224 second review)", () => {
  const data = Buffer.from("[remote]\n url = x\n");

  it("reads the Unicode Path extra field: a.txt that unzips as .git/config is refused (P3)", () => {
    expect(artifactProblem("P3.zip", zipWithExtra("a.txt", data, unicodeExtra(0x7075, "a.txt", ".git/config")))).toMatch(/\.git\/config in P3\.zip looks like it holds secrets/);
    expect(artifactProblem("u.zip", zipWithExtra("a.txt", data, unicodeExtra(0x7075, "a.txt", "notes/a.txt")))).toBeUndefined();
    // Only in the central header, or only in the local one.
    expect(artifactProblem("c.zip", zipWithExtra("a.txt", data, Buffer.alloc(0), unicodeExtra(0x7075, "a.txt", "keys/id_rsa")))).toMatch(/keys\/id_rsa in c\.zip looks like it holds secrets/);
    expect(artifactProblem("l.zip", zipWithExtra("a.txt", data, unicodeExtra(0x7075, "a.txt", ".env"), Buffer.alloc(0)))).toMatch(/\.env in l\.zip looks like it holds secrets/);
    expect(artifactProblem("n.zip", zipWithExtra("a.txt", data, unicodeExtra(0x7075, "a.txt", `${FAKE.ghp}.txt`)))).toMatch(/A file name in n\.zip contains what looks like a GitHub token/);
    expect(artifactProblem("m.zip", zipWithExtra("a.txt", data, unicodeExtra(0x6375, "", `x ${FAKE.ghp}`)))).toMatch(/GitHub token/);
  });

  it("refuses extra fields that are malformed or run past their bounds", () => {
    const over = Buffer.alloc(8);
    over.writeUInt16LE(0xcafe, 0);
    over.writeUInt16LE(40, 2);
    expect(artifactProblem("x.zip", zipWithExtra("a.txt", data, over))).toMatch(/looks like a zip but Orchid can't read it/);
    expect(artifactProblem("x.zip", zipWithExtra("a.txt", data, Buffer.from([0xfe, 0xca, 0])))).toMatch(/looks like a zip but Orchid can't read it/);
    const shortPath = Buffer.alloc(7);
    shortPath.writeUInt16LE(0x7075, 0);
    shortPath.writeUInt16LE(3, 2);
    expect(artifactProblem("x.zip", zipWithExtra("a.txt", data, shortPath))).toMatch(/looks like a zip but Orchid can't read it/);
    const ok = Buffer.alloc(8);
    ok.writeUInt16LE(0xcafe, 0);
    ok.writeUInt16LE(4, 2);
    expect(artifactProblem("x.zip", zipWithExtra("a.txt", data, ok))).toBeUndefined();
  });

  it("uses the ustar prefix only under POSIX magic: a GNU tar's time bytes there do not hide .git/config (P4)", () => {
    const gnu = tarHead(".git/config", "0", data);
    gnu.write("ustar  \0", 257, "latin1");
    gnu.write("x", 345, "latin1");
    tarSum(gnu);
    expect(artifactProblem("P4.tar", tarOf(gnu))).toMatch(/\.git\/config in P4\.tar looks like it holds secrets/);
    // Under POSIX magic the prefix joins, and the name without it is checked too.
    const posix = tarHead(".env", "0", "A=1");
    posix.write("app", 345, "latin1");
    tarSum(posix);
    expect(artifactProblem("p.tar", tarOf(posix))).toMatch(/\.env in p\.tar looks like it holds secrets|app\/\.env in p\.tar/);
  });

  it("judges names case-blind and as Windows stores them (P5)", () => {
    expect(artifactProblem("P5.tar", tarOf(tarHead(".GIT/config", "0", data)))).toMatch(/\.GIT\/config in P5\.tar looks like it holds secrets/);
    for (const p of [".GIT/config", ".Orchid/ledger.db", ".ENV", "Keys/ID_RSA", ".git./config", ".git /config", "id_rsa.", "./.Git/HEAD"]) expect(secretFile(p), p).toBe(true);
    expect(secretFile("docs/Readme.md")).toBe(false);
  });

  it("refuses a stored entry with a data descriptor, and deflate data that ends before its packed size (P1, P2)", () => {
    const secretPlain = Buffer.from("token=" + FAKE.ghp + "\n");
    const hd = deflateRawSync(secretPlain);
    const hidden = zLocal("hidden.txt", hd, 8, crc32(secretPlain), secretPlain.length);
    // P1: the deflate stream for a.txt ends early; the rest of the packed bytes hide a local header.
    const vd = deflateRawSync(GOOD);
    const packed = Buffer.concat([vd, desc(crc32(GOOD), vd.length, GOOD.length), hidden]);
    const body1 = Buffer.concat([zLocal("a.txt", packed, 8, 0, 0, 8).subarray(0, 30 + 5), packed, desc(crc32(GOOD), packed.length, GOOD.length)]);
    body1.writeUInt32LE(0, 18);
    const cd1 = zCentral("a.txt", 8, crc32(GOOD), packed.length, GOOD.length, 0, 8);
    expect(artifactProblem("P1.zip", Buffer.concat([body1, cd1, zEnd(1, cd1.length, body1.length)]))).toMatch(/looks like a zip but Orchid can't read it|GitHub token/);
    // P2: stored with a data descriptor.
    const inner = Buffer.concat([Buffer.from("plain text\n"), hidden]);
    const local2 = zLocal("b.txt", inner, 0, 0, 0, 8);
    local2.writeUInt32LE(0, 18);
    const body2 = Buffer.concat([local2, desc(crc32(inner), inner.length, inner.length)]);
    const cd2 = zCentral("b.txt", 0, crc32(inner), inner.length, inner.length, 0, 8);
    expect(artifactProblem("P2.zip", Buffer.concat([body2, cd2, zEnd(1, cd2.length, body2.length)]))).toMatch(/looks like a zip but Orchid can't read it/);
    // A deflated entry followed by stray bytes inside its packed size.
    const tail = Buffer.concat([deflateRawSync(GOOD), Buffer.from("junk")]);
    const l3 = zLocal("c.txt", tail, 8, crc32(GOOD), GOOD.length);
    const c3 = zCentral("c.txt", 8, crc32(GOOD), tail.length, GOOD.length, 0);
    expect(artifactProblem("t.zip", Buffer.concat([l3, c3, zEnd(1, c3.length, l3.length)]))).toMatch(/looks like a zip but Orchid can't read it/);
  });
});


describe("formats sniffed by their bytes, so no names go unchecked (#224 third review)", () => {
  const data = Buffer.from("[remote]\n url = x\n");
  /** A v7 tar: no magic, so no prefix, found by its checksum. */
  const v7 = (name: string, body: Buffer = data) => {
    const t = tarOf(tarHead(name, "0", body));
    t.fill(0, 257, 265);
    return tarSum(t);
  };

  it("reads a v7 tar (no magic) by its checksum, plain and gzipped (Q9)", () => {
    expect(artifactProblem("Q9_v7.tar", v7(".git/config"))).toMatch(/\.git\/config in Q9_v7\.tar looks like it holds secrets/);
    expect(artifactProblem("Q9.tgz", gzipSync(v7(".git/config")))).toMatch(/\.git\/config in Q9\.tgz looks like it holds secrets/);
    expect(artifactProblem("old.dat", v7("notes.txt", Buffer.from(FAKE.key)))).toMatch(/notes\.txt in old\.dat contains what looks like a private key/);
    expect(artifactProblem("old.tar", v7("notes.txt", Buffer.from("fine")))).toBeUndefined();
  });

  it("accepts a signed checksum, and refuses a tar header whose checksum is wrong or a v7 tar it cannot read", () => {
    const signed = tarHead("a\xe9.txt", "0", "fine");
    signed.write("a", 0, "latin1");
    signed[1] = 0xe9;
    signed.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += signed[i]! > 127 ? signed[i]! - 256 : signed[i]!;
    signed.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    expect(artifactProblem("s.tar", tarOf(signed))).toBeUndefined();
    const wrong = tarHead("a.txt", "0", "fine");
    wrong.write("000001\0 ", 148, "latin1");
    expect(artifactProblem("w.tar", tarOf(wrong))).toMatch(/w\.tar is not a tar Orchid can read/);
    // A second header with a bad checksum: GNU tar would skip ahead looking for one.
    const second = tarHead("b.txt", "0", "fine");
    second.write("000001\0 ", 148, "latin1");
    expect(artifactProblem("w2.tar", tarOf(tarHead("a.txt", "0", "fine"), second))).toMatch(/not a tar Orchid can read/);
    // A v7 tar that runs past its end.
    expect(artifactProblem("cut.tar", v7("a.txt", Buffer.alloc(3000, 0x61)).subarray(0, 1024))).toMatch(/cut\.tar is not a tar Orchid can read/);
  });

  it("refuses compress, pack, lzip, lzop and other archives by their bytes, whatever the name (Q10)", () => {
    const lzw = Buffer.from([0x1f, 0x9d, 0x90, 0x74, 0xde, 0x58, 0x2b, 0x67]);
    expect(artifactProblem("Q10_secret.txt.Z", lzw)).toMatch(/cannot look inside/);
    expect(artifactProblem("Q10b_renamed.dat", lzw)).toMatch(/cannot look inside/);
    const magics: [string, Buffer][] = [
      ["pack", Buffer.from([0x1f, 0xa0, 1, 2])],
      ["lzip", Buffer.from("LZIP\x01\x0c", "latin1")],
      ["lzop", Buffer.from("\x89LZO\0\r\n\x1a\n", "latin1")],
      ["lz4", Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60])],
      ["cab", Buffer.from("MSCF\0\0\0\0", "latin1")],
      ["arj", Buffer.from([0x60, 0xea, 0x26, 0])],
      ["ar", Buffer.from("!<arch>\ndebian-binary   ", "latin1")],
      ["cpio newc", Buffer.from("070701000000", "latin1")],
      ["cpio crc", Buffer.from("070702000000", "latin1")],
      ["cpio odc", Buffer.from("070707000000", "latin1")],
      ["cpio binary", Buffer.from([0xc7, 0x71, 0, 0])],
      ["cpio binary swapped", Buffer.from([0x71, 0xc7, 0, 0])],
      ["rar5", Buffer.from("Rar!\x1a\x07\x01\x00", "latin1")],
      ["rpm", Buffer.from([0xed, 0xab, 0xee, 0xdb, 3, 0])],
      ["iso", Buffer.concat([Buffer.alloc(0x8001), Buffer.from("CD001")])],
    ];
    for (const [what, bytes] of magics) expect(artifactProblem("blob.dat", bytes), what).toMatch(/cannot look inside/);
    // A ustar tar whose first file's name looks like a magic is still a tar.
    expect(artifactProblem("names.tar", tarOf(tarHead("070707.txt", "0", "fine"), tarHead("BZh.txt", "0", "fine")))).toBeUndefined();
    for (const n of ["a.Z", "a.lz", "a.lzo", "a.lz4", "a.cab", "a.arj", "a.cpio", "a.rpm", "a.deb"]) expect(artifactProblem(n, Buffer.from("x")), n).toMatch(/cannot look inside/);
  });

  it("scans a Unicode comment as the UTF-8 it is", () => {
    const comment = unicodeExtra(0x6375, "", `é ${FAKE.ghp}`);
    expect(artifactProblem("m.zip", zipWithExtra("a.txt", data, comment))).toMatch(/GitHub token/);
  });
});


describe("a tar anywhere in the file is found and read strictly (#224 fourth review)", () => {
  const data = Buffer.from("[remote]\n url = x\n");
  const unreadable = /is not a tar Orchid can read/;

  it("refuses junk blocks before the first header (T1); an unaligned stub no tool unpacks is a plain file, raw-scanned (T3)", () => {
    const readme = Buffer.alloc(512, 0x20);
    readme.write("hello this is a readme\n");
    expect(artifactProblem("T1.tar", Buffer.concat([readme, tar({ ".git/config": data })]))).toMatch(unreadable);
    expect(artifactProblem("T1.txt", Buffer.concat([readme, tar({ "a.txt": "fine" })]))).toMatch(unreadable);
    const stub = Buffer.alloc(100, 0x23);
    stub.write("#!/bin/sh\n");
    expect(artifactProblem("T3.tar", Buffer.concat([stub, tar({ ".git/config": data })]))).toBeUndefined();
    expect(artifactProblem("T3.tar", Buffer.concat([stub, tar({ "a.txt": FAKE.key })]))).toMatch(/T3\.tar contains what looks like a private key/);
    expect(artifactProblem("T1.tgz", gzipSync(Buffer.concat([readme, tar({ ".git/config": data })])))).toMatch(unreadable);
  });

  it("refuses a first header with a bad checksum, junk between headers, and an empty name (T1b, T2)", () => {
    const bad = tarHead("a.txt", "0", data);
    bad.write("77", 148, "latin1");
    expect(artifactProblem("T1b.tar", tarOf(bad, tarHead(".git/config", "0", data)))).toMatch(unreadable);
    expect(artifactProblem("mid.tar", tarOf(tarHead("a.txt", "0", "fine"), Buffer.alloc(512, 0x41), tarHead("b.txt", "0", "fine")))).toMatch(unreadable);
    const empty = tarHead("", "0", data);
    empty.fill(0, 257, 265);
    tarSum(empty);
    const next = tarHead(".git/config", "0", data);
    next.fill(0, 257, 265);
    tarSum(next);
    expect(artifactProblem("T2.tar", tarOf(empty, next))).toMatch(unreadable);
    expect(artifactProblem("e.tar", tarOf(tarHead("", "0", "fine")))).toMatch(unreadable);
  });

  it("reads entries after the end blocks, as tar -i does", () => {
    expect(artifactProblem("two.tar", Buffer.concat([tar({ "a.txt": "fine" }), tar({ ".git/config": data })]))).toMatch(/\.git\/config in two\.tar looks like it holds secrets/);
    expect(artifactProblem("junk.tar", Buffer.concat([tar({ "a.txt": "fine" }), Buffer.from("trailing")]))).toBeUndefined();
    expect(artifactProblem("junk2.tar", Buffer.concat([tar({ "a.txt": "fine" }), Buffer.alloc(512, 0x41)]))).toMatch(unreadable);
  });

  it("leaves ordinary files alone", () => {
    let seed = 7;
    const random = Buffer.alloc(200_000);
    for (let i = 0; i < random.length; i++) random[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
    const files: [string, Buffer][] = [
      ["README.md", Buffer.from("# Notes\n\nA tar header has ustar at offset 257 and a checksum at 148.\n".repeat(400))],
      ["rows.csv", Buffer.from(Array.from({ length: 5000 }, (_, i) => `${i},${i * 7},0000644,00000000017\n`).join(""))],
      ["data.json", Buffer.from(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, mode: "0755", size: "00000001750" }))))],
      ["noise.bin", random],
      ["zeros.bin", Buffer.alloc(50_000)],
      ["spaces.txt", Buffer.alloc(50_000, 0x20)],
      ["octal.txt", Buffer.alloc(50_000, 0x30)],
      ["logo.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), random.subarray(0, 4000)])],
    ];
    for (const [name, bytes] of files) expect(artifactProblem(name, bytes), name).toBeUndefined();
  });
});


describe("tar headers are looked for in 512-byte blocks only (#224 fifth review)", () => {
  const data = Buffer.from("[remote]\n url = x\n");
  const unreadable = /is not a tar Orchid can read/;
  const v7 = (size: Buffer) => {
    const h = tarHead(".git/config", "0", data);
    h.fill(0, 257, 265);
    size.copy(h, 124);
    return tarOf(tarSum(h));
  };

  it("finds a v7 header by its checksum whatever its size field, and refuses what it cannot read (T4, T5)", () => {
    const b256 = Buffer.alloc(12);
    b256[0] = 0x80;
    b256.writeUInt32BE(data.length, 8);
    expect(artifactProblem("T4.tar", v7(b256))).toMatch(unreadable);
    expect(artifactProblem("T5.tar", v7(Buffer.alloc(12)))).toMatch(unreadable);
    expect(artifactProblem("T4.tgz", gzipSync(v7(b256)))).toMatch(unreadable);
  });

  it("leaves ustar text at an unaligned offset alone, plain or in a zip", () => {
    const text = Buffer.concat([Buffer.alloc(300, 0x78), Buffer.from("the magic is ustar\0 at 257\n", "latin1")]);
    expect(artifactProblem("notes.txt", text)).toBeUndefined();
    expect(artifactProblem("notes.zip", zip({ "notes.txt": text }))).toBeUndefined();
    const binary = Buffer.alloc(40_000, 0x90);
    binary.write("ustar\0", 12_345, "latin1");
    binary.write("ustar  \0", 30_001, "latin1");
    expect(artifactProblem("tool.bin", binary)).toBeUndefined();
  });
});


describe("tar headers are detected at least as loosely as GNU tar reads checksums (#224 sixth review)", () => {
  const data = Buffer.from("[remote]\n url = x\n");
  const unreadable = /is not a tar Orchid can read/;
  /** A junk block, then a header for .git/config whose checksum field is written by `write`. */
  const odd = (write: (sum: number) => Buffer) => {
    const h = tarHead(".git/config", "0", data);
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i]!;
    write(sum).copy(h, 148);
    const junk = Buffer.alloc(512, 0x20);
    junk.write("hello this is a readme\n");
    return tarOf(junk, h);
  };
  const cases: [string, (sum: number) => Buffer][] = [
    ["V1 eight digits", (n) => Buffer.from(n.toString(8).padStart(8, "0"), "latin1")],
    ["V2 tab", (n) => Buffer.from(n.toString(8).padStart(6, "0") + "\t ", "latin1")],
    ["V4 leading NUL", (n) => Buffer.from("\0" + n.toString(8).padStart(6, "0") + "\0", "latin1")],
    ["V5 leading tab", (n) => Buffer.from("\t" + n.toString(8).padStart(6, "0") + "\0", "latin1")],
    ["newline", (n) => Buffer.from(" " + n.toString(8).padStart(6, "0") + "\n", "latin1")],
    ["digits then junk", (n) => Buffer.from(n.toString(8).padStart(6, "0") + "\0x", "latin1")],
    [
      "base-256",
      (n) => {
        const b = Buffer.alloc(8);
        b[0] = 0x80;
        b.writeUInt32BE(n, 4);
        return b;
      },
    ],
  ];

  it("refuses the files GNU tar extracts, plain and gzipped (V1, V2, V4, V5)", () => {
    for (const [what, write] of cases) {
      expect(artifactProblem("v.tar", odd(write)), what).toMatch(unreadable);
      expect(artifactProblem("v.tgz", gzipSync(odd(write))), what).toMatch(unreadable);
    }
  });

  it("leaves a block GNU tar itself rejects as plain (V3: digits then a letter)", () => {
    expect(artifactProblem("v3.tar", odd((n) => Buffer.from(n.toString(8).padStart(6, "0") + "x ", "latin1")))).toBeUndefined();
  });
});
