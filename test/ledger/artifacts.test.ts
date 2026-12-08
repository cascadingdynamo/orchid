import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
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
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(o.declare ?? data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(o.encrypted ? 1 : 0, 8);
    central.writeUInt16LE(o.stored ? 0 : 8, 10);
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
    parts.push(head, data, Buffer.alloc((512 - (data.length % 512)) % 512));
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
  it("reads it once inside the roots, and refuses a link out of them and a credential path", () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(path.join(outside, "report.md"), "# Findings\n");
    mkdirSync(path.join(root, "out"), { recursive: true });
    writeFileSync(path.join(root, "out", "report.md"), "# Findings\n");
    const rel = (real: string) => path.relative(root, real).split(path.sep).join("/");
    expect(readArtifact(path.join(root, "out", "report.md"), [root], rel).bytes.toString()).toBe("# Findings\n");
    symlinkSync(path.join(outside, "report.md"), path.join(root, "out", "linked.md"));
    expect(() => readArtifact(path.join(root, "out", "linked.md"), [root], rel)).toThrow(/outside the project/);
    mkdirSync(path.join(root, "secrets"));
    writeFileSync(path.join(root, "secrets", "notes.txt"), "nothing real");
    expect(() => readArtifact(path.join(root, "secrets", "notes.txt"), [root], rel)).toThrow(/looks like it holds secrets/);
    writeFileSync(path.join(root, ".env"), "FAKE=1");
    expect(() => readArtifact(path.join(root, ".env"), [root], rel)).toThrow(/looks like it holds secrets/);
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
    expect(artifactProblem("bomb.zip", zip({ "a.txt": big }, { declare: 10 }), 100_000)).toMatch(/unpacks to more than/);
    // Each entry fits; together they do not.
    const parts = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`p${i}.txt`, Buffer.alloc(30_000, 0x42)]));
    expect(artifactProblem("parts.zip", zip(parts), 100_000)).toMatch(/unpacks to more than/);
    expect(artifactProblem("parts.zip", zip(parts), 200_000)).toBeUndefined();
    expect(artifactProblem("big.csv.gz", gzipSync(big), 100_000)).toMatch(/unpacks to more than/);
    expect(artifactProblem("stored.zip", zip({ "a.txt": big }, { stored: true, declare: 10 }), 100_000)).toMatch(/unpacks to more than/);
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
  return Buffer.concat([head, data, Buffer.alloc((512 - (data.length % 512)) % 512), Buffer.alloc(1024)]);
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
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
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
    expect(artifactProblem("data.bin", Buffer.concat([stub, brokenDir, trailing]))).toMatch(/data\.bin is not a zip Orchid can read/);
    expect(artifactProblem("notes.txt", Buffer.from("PK\x05\x06 is how a zip ends"))).toMatch(/notes\.txt is not a zip Orchid can read/);
    // A local header at the start and no end record.
    expect(artifactProblem("a.zip", good.subarray(0, 40))).toMatch(/not a zip Orchid can read/);
    // An end record pointing nowhere, after a real zip: both are checked, so it is refused.
    const bogus = Buffer.alloc(22);
    bogus.writeUInt32LE(0x06054b50, 0);
    bogus.writeUInt16LE(1, 10);
    bogus.writeUInt32LE(46, 12);
    bogus.writeUInt32LE(9_999_999, 16);
    expect(artifactProblem("a.zip", Buffer.concat([good, bogus]))).toMatch(/not a zip Orchid can read/);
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
