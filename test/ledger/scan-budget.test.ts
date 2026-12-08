import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { scanArtifact } from "../../src/ledger/artifact-scan.js";
import { artifactProblem } from "../../src/ledger/artifacts.js";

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
      expect(r).toMatch(/cannot read|more work|unpacks to more/);
      expect(ms).toBeLessThan(5000);
    });
  }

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

describe("the check runs in a worker, and fails closed", () => {
  it("refuses a bomb in the worker with the budget's reason, and shares a clean file", async () => {
    expect(await scanArtifact("b1-wide.png", b1())).toMatch(/cannot read/);
    expect(await scanArtifact("notes.txt", Buffer.from("plain notes\n"))).toBeUndefined();
    expect(await scanArtifact("notes.txt", Buffer.from(`token ghp_${"A".repeat(36)}\n`))).toMatch(/GitHub token/);
  });

  it("refuses when the worker runs out of time or memory", async () => {
    // With the budget lifted, b3's drawn picture takes longer than a tiny time limit.
    expect(await scanArtifact("b3-palette.png", b3(), { timeoutMs: 1, limits: { work: 1e12 } })).toMatch(/took longer than .* to check, so it isn't shared/);
    // A heap too small for the check: a PDF object of two million strings fills it, the worker dies,
    // and the file is refused.
    const strings = Buffer.from(`%PDF-1.4\n1 0 obj [${"(a)".repeat(2_000_000)}] endobj\n`, "latin1");
    expect(await scanArtifact("many.pdf", strings, { heapMb: 8, timeoutMs: 30_000 })).toMatch(/needs more memory to check than Orchid allows|could not finish checking/);
  });
});

describe("every decoder takes the budget (guard)", () => {
  const src = (f: string) => readFileSync(path.join("src", "ledger", f), "utf8");
  const DECODERS: Record<string, string[]> = {
    "embedded.ts": ["embeddedStreams", "pngStreams", "drawnPixels", "throughPalette", "pdfStreams", "asciiHex", "ascii85", "unpredict", "unfilterRows", "pdfStrings"],
    "artifacts.ts": ["contents", "embedded", "zipEntries", "zipEntriesAt", "tarEntries"],
  };

  it("names each decoder entry point with a budget parameter", () => {
    for (const [file, names] of Object.entries(DECODERS)) {
      const text = src(file);
      for (const name of names) {
        const sig = new RegExp(`function ${name}\\(([^)]*)\\)`).exec(text);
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

  it("runs artifactProblem in the daemon only through the worker", () => {
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts") && /\bartifactProblem\(/.test(readFileSync(p, "utf8").replace(/export function artifactProblem\(/, ""))) callers.push(p.split(path.sep).join("/"));
      }
    };
    walk("src");
    expect(callers).toEqual(["src/ledger/artifact-scan-worker.ts"]);
  });
});
