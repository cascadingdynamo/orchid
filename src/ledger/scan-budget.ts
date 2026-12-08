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
    return new Error(`${this.label} unpacks to more than ${+(this.limits.bytes / 1048576).toFixed(3)} MB, which Orchid will not check.`);
  }

  private overWork(): Error {
    return new Error(`${this.label} takes more work to check than Orchid allows (a picture or document that decodes to far more than it holds), so it isn't shared. Share a smaller file.`);
  }

  /** Charge `n` bytes before allocating them. */
  alloc(n: number): void {
    if (!Number.isFinite(n) || n < 0) throw this.overBytes();
    this.bytesLeft -= n;
    if (this.bytesLeft < 0) throw this.overBytes();
  }

  /** A zeroed buffer of `n` bytes, charged first. */
  buffer(n: number): Buffer {
    this.alloc(n);
    return Buffer.alloc(n);
  }

  /** A copy of `data`, charged first. */
  copy(data: Buffer): Buffer {
    this.alloc(data.length);
    return Buffer.from(data);
  }

  /** Charge `n` units of work before doing it. */
  work(n: number): void {
    if (!Number.isFinite(n) || n < 0) throw this.overWork();
    this.workLeft -= n;
    if (this.workLeft < 0) throw this.overWork();
  }

  private unpack(fn: Unpack, raw: Buffer): { buffer: Buffer; used: number } {
    if (this.bytesLeft <= 0) throw this.overBytes();
    let r: { buffer: Buffer; used: number };
    try {
      r = fn(raw, { maxOutputLength: this.bytesLeft });
    } catch (err) {
      if (err instanceof RangeError || /maxOutputLength|larger than/i.test((err as Error).message)) throw this.overBytes();
      throw new Error(`${this.label} could not be unpacked to check it: ${(err as Error).message}`);
    }
    // Unpacking is zlib's own fast loop, bounded by the bytes: charged as bytes, not work.
    this.alloc(r.buffer.length);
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
