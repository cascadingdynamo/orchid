import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

/**
 * The one resource budget for checking an artifact before it is shared (#317: untrusted decoding with
 * no budget). A file that leaves this machine is decoded first (zip, gzip, tar, a PDF's streams, a
 * PNG's pixels and frames), and what it decodes to is the sender's choice: a 67-byte PNG can claim a
 * row half a gigabyte wide, and a 35 KB one unpacks to a 6000 x 6000 picture. Every decoder charges
 * this budget before it allocates or loops: bytes for what it allocates (unpacked data included,
 * counted on what is really unpacked, never on a size a header claims), work for the bytes and pixels
 * it walks. Over either limit the artifact is refused with a plain reason, never half checked.
 *
 * The decompressors live here and nowhere else in the share check, so unpacking always goes through
 * the budget (a test holds every decoder to it). The whole check also runs in a worker with a heap
 * limit and a timeout (artifact-scan.ts): this budget makes refusals fast and plain, the worker keeps
 * a decoder this budget misses from taking the daemon down.
 */

export interface ScanLimits {
  /** Bytes the check may allocate in all: unpacked data, decoded pixels and streams. */
  bytes: number;
  /** Work units (a byte or pixel walked is one) the check may spend in all. */
  work: number;
}

export const SCAN_LIMITS: ScanLimits = { bytes: 200 * 1024 * 1024, work: 128 * 1024 * 1024 };

/**
 * About how much a file may unpack to under `limits`, in MB, for the refusal: each unpacked byte is
 * charged about three times (zlib's pieces, the joined output, the text read from it), so the
 * 200 MB of bytes is about 60 MB unpacked. Rounded down to ten MB from ten up.
 */
export function unpackedLimitMb(limits: ScanLimits): number {
  const mb = limits.bytes / 3 / 1048576;
  return mb >= 10 ? Math.floor(mb / 10) * 10 : +mb.toFixed(2);
}

/**
 * About what V8 holds for one small piece beside its bytes: a Buffer or a view of one, a parsed
 * token, a chunk or entry record. Charged for each Buffer the budget makes and each piece a decoder
 * keeps (piece()), so millions of tiny pieces (13 million one-byte PDF strings, 3 million empty PNG
 * chunks: #288 review, round 5) run out of budget well before the child's memory bound.
 */
export const PIECE_BYTES = 256;

/** Zlib or raw deflate with a hard output limit, read whole: throws when cut short, or with data after its end other than `trailing`. */
type Unpack = (raw: Buffer, o: { maxOutputLength: number }) => { buffer: Buffer; used: number };

const zlib: Unpack = (raw, o) => {
  const r = inflateSync(raw, { ...o, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  return { buffer: r.buffer, used: r.engine.bytesWritten };
};
const rawDeflate: Unpack = (raw, o) => {
  const r = inflateRawSync(raw, { ...o, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  return { buffer: r.buffer, used: r.engine.bytesWritten };
};
const gzip: Unpack = (raw, o) => {
  const buffer = gunzipSync(raw, o);
  return { buffer, used: raw.length };
};

/** PDF white space, the only bytes allowed after a Flate stream's end. */
const isPdfWs = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;

/** The budget ran out (bytes or work): a decoder may name the cause in its own words. */
export class OverBudget extends Error {}

export class ScanBudget {
  private bytesLeft: number;
  private workLeft: number;

  constructor(
    readonly label: string,
    readonly limits: ScanLimits = SCAN_LIMITS,
  ) {
    this.bytesLeft = limits.bytes;
    this.workLeft = limits.work;
  }

  private overBytes(): Error {
    return new OverBudget(`${this.label} is too large to check (over about ${unpackedLimitMb(this.limits)} MB unpacked), so it isn't shared. Share a smaller file.`);
  }

  private overWork(): Error {
    return new OverBudget(`${this.label} takes more work to check than Orchid allows (a picture or document that decodes to far more than it holds), so it isn't shared. Share a smaller file.`);
  }

  /** Charge `n` bytes before allocating them. */
  alloc(n: number): void {
    if (!Number.isFinite(n) || n < 0) throw this.overBytes();
    this.bytesLeft -= n;
    if (this.bytesLeft < 0) throw this.overBytes();
  }

  /** A zeroed buffer of `n` bytes, charged first (with what the Buffer holds beside them). */
  buffer(n: number): Buffer {
    this.alloc(n + PIECE_BYTES);
    return Buffer.alloc(n);
  }

  /** A copy of `data`, charged first. */
  copy(data: Buffer): Buffer {
    this.alloc(data.length + PIECE_BYTES);
    return Buffer.from(data);
  }

  /** Charge `n` small pieces a decoder keeps or makes (tokens, chunks, entries): memory and work, before it does. */
  piece(n = 1): void {
    this.work(n);
    this.alloc(n * PIECE_BYTES);
  }

  /** Bytes grown one at a time (a decoder's output), into a Buffer charged as it grows: never a `number[]`. */
  sink(): ByteSink {
    return new ByteSink(this);
  }

  private readonly texts = new WeakMap<Buffer, string>();

  /** `data` read as Latin-1 text, charged once per buffer (a string as big as the data). */
  text(data: Buffer): string {
    let t = this.texts.get(data);
    if (t === undefined) {
      this.alloc(data.length);
      t = data.toString("latin1");
      this.texts.set(data, t);
    }
    return t;
  }

  /** Charge `n` units of work before doing it. */
  work(n: number): void {
    if (!Number.isFinite(n) || n < 0) throw this.overWork();
    this.workLeft -= n;
    if (this.workLeft < 0) throw this.overWork();
  }

  private unpack(fn: Unpack, raw: Buffer): { buffer: Buffer; used: number } {
    if (this.bytesLeft <= 1) throw this.overBytes();
    let r: { buffer: Buffer; used: number };
    try {
      // zlib gathers its output in pieces and joins them at the end: twice the output for a moment.
      r = fn(raw, { maxOutputLength: Math.floor(this.bytesLeft / 2) });
    } catch (err) {
      if (err instanceof RangeError || /maxOutputLength|larger than/i.test((err as Error).message)) throw this.overBytes();
      throw new Error(`${this.label} could not be unpacked to check it: ${(err as Error).message}`);
    }
    // Unpacking is zlib's own fast loop, bounded by the bytes: charged as bytes (the pieces and the
    // joined output), not work, and a kilobyte at least for what each stream keeps beside its bytes.
    this.alloc(Math.max(2 * r.buffer.length, 1024));
    return r;
  }

  /** A whole zlib stream (a PDF's Flate, a PNG's chunks): refused when cut short or with anything but PDF white space after its end. */
  inflate(raw: Buffer): Buffer {
    const r = this.unpack(zlib, raw);
    if (raw.subarray(r.used).some((c) => !isPdfWs(c))) throw new Error(`${this.label} could not be unpacked to check it: it has data after the end of a compressed stream`);
    return r.buffer;
  }

  /** A raw deflate stream that must use exactly its bytes (a zip entry); undefined when it does not. */
  inflateRawExact(raw: Buffer): Buffer | undefined {
    const r = this.unpack(rawDeflate, raw);
    return r.used === raw.length ? r.buffer : undefined;
  }

  /** A gzip stream. */
  gunzip(raw: Buffer): Buffer {
    return this.unpack(gzip, raw).buffer;
  }
}

/**
 * A growing output buffer charged to a ScanBudget: capacity doubles, and each growth is charged
 * before it is allocated, so a decoder's output is bounded like any other allocation (a `number[]`
 * holds eight bytes or more per byte and escapes the budget).
 */
export class ByteSink {
  private buf: Buffer;
  length = 0;

  constructor(private readonly budget: ScanBudget) {
    this.buf = budget.buffer(64);
  }

  private grow(need: number): void {
    if (this.length + need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + need) size *= 2;
    const next = this.budget.buffer(size);
    this.buf.copy(next, 0, 0, this.length);
    this.buf = next;
  }

  /** One byte. */
  byte(b: number): void {
    if (this.length === this.buf.length) this.grow(1);
    this.buf[this.length++] = b;
  }

  /** Bytes copied from `data`. */
  append(data: Buffer): void {
    this.grow(data.length);
    data.copy(this.buf, this.length);
    this.length += data.length;
  }

  /** The bytes written, as a Buffer of exactly that length (a view, not a copy). */
  bytes(): Buffer {
    return this.buf.subarray(0, this.length);
  }
}
