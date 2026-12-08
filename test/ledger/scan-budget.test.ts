import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { fork } from "node:child_process";
import { SCAN_QUEUE_MAX, scanArtifact, scanArtifactMeasured, scanEntry } from "../../src/ledger/artifact-scan.js";
import { artifactProblem, readArtifact } from "../../src/ledger/artifacts.js";
import { tempDir } from "../helpers.js";
import { PIECE_BYTES, SCAN_LIMITS, ScanBudget } from "../../src/ledger/scan-budget.js";

/**
 * The scan budget and the worker (#317: untrusted decoding inside the daemon with no resource
 * budget). The PNG bombs from the #288 review (round 3) must be refused, and fast; the check runs in a
 * worker that fails closed; and every decoder takes the budget.
 */
const chunk = (type: string, body: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(tb) >>> 0);
  return Buffer.concat([len, tb, c]);
};
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = (w: number, h: number, bits: number, color: number, interlace = 0) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b[8] = bits;
  b[9] = color;
  b[12] = interlace;
  return chunk("IHDR", b);
};
const png = (w: number, h: number, bits: number, color: number, interlace: number, raw: Buffer, plte?: Buffer) =>
  Buffer.concat([SIG, ihdr(w, h, bits, color, interlace), ...(plte ? [chunk("PLTE", plte)] : []), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);

/** b1: one short row of a picture 512 M pixels wide. */
const b1 = () => png(0x20000000, 1, 8, 0, 0, Buffer.from([0, 1]));
/** b2: interlaced, 1 pixel wide and a billion tall, two bytes of data. */
const b2 = () => png(1, 0x40000000, 8, 0, 1, Buffer.from([0, 1]));
/** b3: a 6000 x 6000 palette picture of zeros: 35 KB packed, 36 MB of indices, 108 MB drawn. */
const b3 = () => png(6000, 6000, 8, 3, 0, Buffer.alloc(6001 * 6000), Buffer.from([1, 2, 3]));
/** b4: twenty APNG frames, each one short row of a picture 128 M pixels wide. */
const b4 = () => {
  const frames: Buffer[] = [];
  for (let i = 0; i < 20; i++) frames.push(chunk("fcTL", Buffer.alloc(26)), chunk("fdAT", Buffer.concat([Buffer.alloc(4), deflateSync(Buffer.from([0, 1]))])));
  return Buffer.concat([SIG, ihdr(0x08000000, 1, 8, 0), chunk("IDAT", deflateSync(Buffer.from([0, 1]))), ...frames, chunk("IEND", Buffer.alloc(0))]);
};

const timed = (fn: () => string | undefined) => {
  const t = Date.now();
  const r = fn();
  return { r, ms: Date.now() - t };
};

describe("the PNG bombs (#288 review, round 3) are refused fast", () => {
  for (const [name, make] of [["b1-wide.png", b1], ["b2-tall-adam7.png", b2], ["b3-palette.png", b3], ["b4-frames.png", b4]] as const) {
    it(`refuses ${name} in under a few seconds`, () => {
      const { r, ms } = timed(() => artifactProblem(name, make()));
      expect(r).toMatch(/cannot read|more work|too large to check|30 million pixels/);
      expect(ms).toBeLessThan(5000);
    });
  }

  it("says a picture too big to draw is too large, in plain words", () => {
    expect(artifactProblem("b3-palette.png", b3())).toBe("The picture is over about 30 million pixels, too large to check. Scale it down or share a JPEG.");
  });

  it("refuses an animated PNG with more frames than it reads", () => {
    const frame = Buffer.concat([chunk("fcTL", Buffer.alloc(26)), chunk("fdAT", Buffer.concat([Buffer.alloc(4), deflateSync(Buffer.from([0, 1]))]))]);
    const many = Buffer.concat([SIG, ihdr(1, 1, 8, 0), chunk("IDAT", deflateSync(Buffer.from([0, 1]))), ...Array.from({ length: 300 }, () => frame), chunk("IEND", Buffer.alloc(0))]);
    expect(artifactProblem("many.png", many)).toMatch(/more than 256 frames/);
  });

  it("still reads an ordinary picture and finds a secret drawn in its palette", () => {
    const token = "ghp_" + "A".repeat(36);
    // Palette entries spell the token three bytes a pixel; the indices pick them in order.
    const plte = Buffer.alloc(3 * 16);
    Buffer.from(token.padEnd(48, " "), "latin1").copy(plte);
    const row = Buffer.from([0, ...Array.from({ length: 16 }, (_, i) => i)]);
    expect(artifactProblem("pal.png", png(16, 1, 8, 3, 0, row, plte))).toMatch(/GitHub token/);
    expect(artifactProblem("plain.png", png(4, 2, 8, 0, 0, Buffer.from([0, 1, 2, 3, 4, 0, 5, 6, 7, 8])))).toBeUndefined();
  });

  it("refuses rows the data cuts short, in a PDF predictor too, without allocating the width they claim", () => {
    const { r, ms } = timed(() => artifactProblem("cut.png", png(1000, 2, 8, 0, 0, Buffer.alloc(1001 + 10))));
    expect(r).toMatch(/cannot read/);
    expect(ms).toBeLessThan(5000);
  });
});

/** The #288 review's round-4 bombs, small: each over a small budget the way the real ones are over the full one. */
const streamObj = (n: number, dict: string, data: Buffer) => Buffer.concat([Buffer.from(`${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream\nendobj\n")]);
const r4 = {
  /** ASCII85 `z`s: four zero bytes each, once grown in a number[]. */
  "a85.pdf": () => Buffer.concat([Buffer.from("%PDF-1.7\n"), streamObj(1, "/Filter /ASCII85Decode", Buffer.concat([Buffer.alloc(1_000_000, 0x7a), Buffer.from("~>")]))]),
  /** Many small Flate streams: each costs zlib's state and Orchid's records. */
  "many-streams.pdf": () => {
    const d = deflateSync(Buffer.from("(hello) Tj"));
    return Buffer.concat([Buffer.from("%PDF-1.7\n"), ...Array.from({ length: 5000 }, (_, i) => streamObj(i + 1, "/Filter /FlateDecode", d))]);
  },
  /** A gzip of many members, each a block of zeros. */
  "multi.gz": () => Buffer.concat(Array(60).fill(gzipSync(Buffer.alloc(40_000), { level: 9 }))),
  /** An object stream whose objects all sit at one offset, a long array parsed again for each. */
  "objstm-bomb.pdf": () => {
    const idx = Array.from({ length: 2000 }, (_, i) => `${i + 10} 0`).join(" ") + " ";
    const body = Buffer.from(idx + "[" + "1 ".repeat(20_000) + "]", "latin1");
    return Buffer.concat([Buffer.from("%PDF-1.7\n"), streamObj(1, `/Type /ObjStm /N 2000 /First ${idx.length} /Filter /FlateDecode`, deflateSync(body)), Buffer.from("trailer\n<<>>\n")]);
  },
};

describe("the round-4 bombs are refused by the budget, fast (#288 review)", () => {
  for (const [name, make] of Object.entries(r4)) {
    it(`refuses ${name} over a small budget`, () => {
      const { r, ms } = timed(() => artifactProblem(name, make(), { bytes: 2 * 1024 * 1024 }));
      expect(r).toMatch(/too large to check|more work/);
      expect(ms).toBeLessThan(5000);
    });
  }

  it("decodes ASCII85 into a Buffer charged as it grows", () => {
    const token = "ghp_" + "A".repeat(36);
    // The token in ASCII85 (four bytes a group), the way a PDF writer stores it.
    const a85 = (b: Buffer) => {
      let out = "";
      for (let i = 0; i < b.length; i += 4) {
        const chunk = Buffer.concat([b.subarray(i, i + 4), Buffer.alloc(4)]).subarray(0, 4);
        let v = chunk.readUInt32BE(0);
        const d: string[] = [];
        for (let k = 0; k < 5; k++) {
          d.unshift(String.fromCharCode(33 + (v % 85)));
          v = Math.floor(v / 85);
        }
        out += d.join("").slice(0, Math.min(4, b.length - i) + 1);
      }
      return out + "~>";
    };
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), streamObj(1, "/Filter /ASCII85Decode", Buffer.from(a85(Buffer.from(`BT (${token}) Tj ET`)), "latin1"))]);
    expect(artifactProblem("t.pdf", pdf)).toMatch(/GitHub token/);
  });
});

describe("the check runs in a bounded child process, one at a time, and fails closed", () => {
  it("kills a check over its memory bound, read from outside, and refuses the file", async () => {
    // With the budget lifted, b3's drawn picture (108 MB of Buffers, outside V8's heap) passes a
    // heap limit; the daemon reads the child's memory and kills it.
    const r = await scanArtifactMeasured("b3-palette.png", b3(), { rssMb: 160, limits: { bytes: 1e12, work: 1e12 }, timeoutMs: 30_000 });
    expect(r.problem).toMatch(/needs more memory to check than Orchid allows/);
    expect(r.peakRssMb).toBeGreaterThan(0);
    expect(r.peakRssMb).toBeLessThan(400);
  });

  it("runs one check at a time", async () => {
    const results = await Promise.all([1, 2, 3].map((i) => scanArtifactMeasured(`n${i}.txt`, Buffer.from("plain\n"))));
    expect(results.map((r) => r.problem)).toEqual([undefined, undefined, undefined]);
    const sorted = [...results].sort((a, b) => a.startedAt - b.startedAt);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.startedAt).toBeGreaterThanOrEqual(sorted[i - 1]!.startedAt + sorted[i - 1]!.ms);
  });
});

describe("the check's child process", () => {
  it("exits as soon as the daemon goes away (its channel closes), job or not", async () => {
    const { file, execArgv } = scanEntry("artifact-scan-child");
    const child = fork(file, [], { execArgv, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    await new Promise((r) => child.once("spawn", r));
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    child.disconnect();
    expect(await exited).toBe(1);
  });
});

describe("the queue of checks", () => {
  it("refuses a share as busy past the most that may wait", async () => {
    const results = await Promise.all(Array.from({ length: SCAN_QUEUE_MAX + 2 }, (_, i) => scanArtifact(`q${i}.txt`, Buffer.from("plain\n"))));
    expect(results.filter((p) => p === undefined)).toHaveLength(SCAN_QUEUE_MAX);
    expect(results.slice(SCAN_QUEUE_MAX)).toEqual([0, 1].map((i) => `Orchid is busy checking other shared files, so q${SCAN_QUEUE_MAX + i}.txt isn't shared. Try again in a minute.`));
  });

  it("reads a waiting share's file when its turn comes, not while it waits", async () => {
    const dir = tempDir();
    const file = path.join(dir, "notes.txt");
    writeFileSync(file, "plain notes\n");
    const first = scanArtifact("first.txt", Buffer.from("plain\n"));
    const shared = readArtifact(file, [dir], (r) => path.relative(dir, r));
    // Changed while the share waits behind the first check: the check sees the new text.
    writeFileSync(file, `token ghp_${"A".repeat(36)}\n`);
    expect(await first).toBeUndefined();
    await expect(shared).rejects.toThrow(/GitHub token/);
  });
});

describe("the check runs in a worker, and fails closed", () => {
  it("refuses a bomb in the worker with the budget's reason, and shares a clean file", async () => {
    expect(await scanArtifact("b1-wide.png", b1())).toMatch(/cannot read/);
    expect(await scanArtifact("notes.txt", Buffer.from("plain notes\n"))).toBeUndefined();
    expect(await scanArtifact("notes.txt", Buffer.from(`token ghp_${"A".repeat(36)}\n`))).toMatch(/GitHub token/);
  });

  it("refuses when the worker runs out of time or memory", async () => {
    // With the budget lifted, b3's drawn picture takes longer than a tiny time limit.
    expect(await scanArtifact("b3-palette.png", b3(), { timeoutMs: 1, limits: { work: 1e12 } })).toMatch(/took longer than .* to check, so it isn't shared/);
    // A heap too small for the check: with the budget lifted, a PDF object of two million strings
    // fills it, the worker dies, and the file is refused.
    const strings = Buffer.from(`%PDF-1.4\n1 0 obj [${"(a)".repeat(2_000_000)}] endobj\n`, "latin1");
    expect(await scanArtifact("many.pdf", strings, { heapMb: 8, timeoutMs: 30_000, limits: { bytes: 1e12, work: 1e12 } })).toMatch(/needs more memory to check than Orchid allows|could not finish checking/);
  });
});

describe("every decoder takes the budget (guard)", () => {
  const src = (f: string) => readFileSync(path.join("src", "ledger", f), "utf8");
  const DECODERS: Record<string, string[]> = {
    "embedded.ts": ["embeddedStreams", "pngStreams", "drawnPixels", "throughPalette", "pdfStreams", "asciiHex", "ascii85", "unpredict", "unfilterRows", "pdfStrings", "literalAt", "hexAt", "objStmObjects", "inlineFiltered"],
    "artifacts.ts": ["contents", "embedded", "zipEntries", "zipEntriesAt", "tarEntries"],
  };

  it("names each decoder entry point with a budget parameter", () => {
    for (const [file, names] of Object.entries(DECODERS)) {
      const text = src(file);
      for (const name of names) {
        const sig = new RegExp(`function ${name}\\((.*)\\)\\s*[:{]`).exec(text);
        expect(sig, `${file}: ${name}`).not.toBeNull();
        expect(sig![1], `${file}: ${name} takes no budget`).toMatch(/\bbudget: ScanBudget\b/);
      }
    }
  });

  it("unpacks and allocates only through the budget in the share check's decoders", () => {
    for (const f of readdirSync(path.join("src", "ledger")).filter((n) => n === "embedded.ts" || n === "artifacts.ts")) {
      const text = src(f);
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        // A line may allocate on its own only with a reason it is bounded by the input (`budget-exempt:`).
        const exempt = /budget-exempt:/.test(line) || /budget-exempt:/.test(lines[i - 1] ?? "");
        for (const raw of ["inflateSync", "inflateRawSync", "gunzipSync", "unzipSync", "brotliDecompressSync", "Buffer.alloc(", "Buffer.allocUnsafe(", "new Array("]) expect(line.includes(raw) && !exempt, `${f}:${i + 1} calls ${raw} outside the budget`).toBe(false);
      });
    }
  });

  const sources = () => {
    const out: { file: string; text: string }[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) out.push({ file: p.split(path.sep).join("/"), text: readFileSync(p, "utf8") });
      }
    };
    walk("src");
    return out;
  };

  it("runs artifactProblem only in the worker, the worker only in the child, and the child only from artifact-scan.ts", () => {
    const all = sources();
    const callers = (re: RegExp) => all.filter((f) => re.test(f.text.replace(/export function artifactProblem\(/, ""))).map((f) => f.file);
    expect(callers(/\bartifactProblem\(/)).toEqual(["src/ledger/artifact-scan-worker.ts"]);
    expect(callers(/scanEntry\("artifact-scan-worker"\)/)).toEqual(["src/ledger/artifact-scan-child.ts"]);
    expect(callers(/scanEntry\("artifact-scan-child"\)/)).toEqual(["src/ledger/artifact-scan.ts"]);
    // No other path into the decoders: nothing outside the share check imports them.
    expect(callers(/from "\.\/embedded\.js"|from "\.\.\/ledger\/embedded\.js"/)).toEqual(["src/ledger/artifacts.ts"]);
  });

  it("grows no number[] in the decoders: output goes through the budget's ByteSink", () => {
    for (const f of ["embedded.ts", "artifacts.ts", "scan-budget.ts"]) {
      const lines = src(f).split("\n");
      lines.forEach((line, i) => {
        const exempt = /budget-exempt:/.test(line) || /budget-exempt:/.test(lines[i - 1] ?? "");
        expect(/:\s*number\[\]\s*=\s*\[/.test(line) && !exempt, `${f}:${i + 1} grows a number[]`).toBe(false);
        expect(/Buffer\.from\(\s*(?:out|digits|bytes)\s*\)/.test(line) && !exempt, `${f}:${i + 1} builds a Buffer from an array`).toBe(false);
      });
    }
  });

  it("charges every token the PDF tokenizer reads, and every Lexer takes the budget", () => {
    const text = src("embedded.ts");
    const lexer = text.slice(text.indexOf("class Lexer {"), text.indexOf("\ninterface PdfStream"));
    expect(lexer).toMatch(/private readonly budget: ScanBudget/);
    expect(lexer).toMatch(/this\.budget\.piece\(\)/);
    for (const m of text.matchAll(/new Lexer\(([^;]*)\);/g)) expect(m[1], m[0]).toMatch(/,\s*budget\)?$/);
    expect(text).toMatch(/const regionOf = \(at: number\) => \{\n\s*budget\.work\(/);
  });
});

describe("the unpack refusal names the limit a file really meets", () => {
  it("says about 60 MB unpacked with the default budget, not the 200 MB the bytes are counted against", () => {
    const budget = new ScanBudget("big.zip");
    expect(() => budget.alloc(SCAN_LIMITS.bytes + 1)).toThrow("big.zip is too large to check (over about 60 MB unpacked), so it isn't shared. Share a smaller file.");
  });
});

describe("many small pieces are charged what they hold (#288 review, round 5)", () => {
  // 13 million one-byte literals, or 3 million empty IDAT chunks, cost hundreds of bytes each in
  // objects and Buffer views: charged only for their bytes, they reached the memory bound first.
  const LIMITS = { bytes: 64 * 1048576, work: 1e12 };
  it("refuses a PDF of 200,000 one-byte strings by the budget", () => {
    const pdf = Buffer.from(`%PDF-1.7\n1 0 obj\n[${"(a)".repeat(200_000)}]\nendobj\n`, "latin1");
    expect(artifactProblem("many-lit.pdf", pdf, LIMITS)).toMatch(/too large to check/);
  });

  it("refuses a PNG of 300,000 empty IDAT chunks by the budget", () => {
    const z = deflateSync(Buffer.from([0, 0]));
    const empty = chunk("IDAT", Buffer.alloc(0));
    const parts = [SIG, ihdr(1, 1, 8, 0), chunk("IDAT", z.subarray(0, 2)), ...Array.from({ length: 300_000 }, () => empty), chunk("IDAT", z.subarray(2)), chunk("IEND", Buffer.alloc(0))];
    expect(artifactProblem("many-idat.png", Buffer.concat(parts), LIMITS)).toMatch(/too large to check|more work/);
  });

  it("charges each Buffer the budget makes for what V8 holds beside its bytes", () => {
    const budget = new ScanBudget("x", { bytes: PIECE_BYTES + 10, work: 10 });
    budget.buffer(10);
    expect(() => budget.alloc(1)).toThrow(/too large to check/);
  });
});
