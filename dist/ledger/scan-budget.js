import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
export const SCAN_LIMITS = { bytes: 200 * 1024 * 1024, work: 128 * 1024 * 1024 };
const zlib = (raw, o) => {
    const r = inflateSync(raw, { ...o, info: true });
    return { buffer: r.buffer, used: r.engine.bytesWritten };
};
const rawDeflate = (raw, o) => {
    const r = inflateRawSync(raw, { ...o, info: true });
    return { buffer: r.buffer, used: r.engine.bytesWritten };
};
const gzip = (raw, o) => {
    const buffer = gunzipSync(raw, o);
    return { buffer, used: raw.length };
};
/** PDF white space, the only bytes allowed after a Flate stream's end. */
const isPdfWs = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
export class ScanBudget {
    label;
    limits;
    bytesLeft;
    workLeft;
    constructor(label, limits = SCAN_LIMITS) {
        this.label = label;
        this.limits = limits;
        this.bytesLeft = limits.bytes;
        this.workLeft = limits.work;
    }
    overBytes() {
        return new Error(`${this.label} unpacks to more than ${+(this.limits.bytes / 1048576).toFixed(3)} MB, which Orchid will not check.`);
    }
    overWork() {
        return new Error(`${this.label} takes more work to check than Orchid allows (a picture or document that decodes to far more than it holds), so it isn't shared. Share a smaller file.`);
    }
    /** Charge `n` bytes before allocating them. */
    alloc(n) {
        if (!Number.isFinite(n) || n < 0)
            throw this.overBytes();
        this.bytesLeft -= n;
        if (this.bytesLeft < 0)
            throw this.overBytes();
    }
    /** A zeroed buffer of `n` bytes, charged first. */
    buffer(n) {
        this.alloc(n);
        return Buffer.alloc(n);
    }
    /** A copy of `data`, charged first. */
    copy(data) {
        this.alloc(data.length);
        return Buffer.from(data);
    }
    /** Charge `n` units of work before doing it. */
    work(n) {
        if (!Number.isFinite(n) || n < 0)
            throw this.overWork();
        this.workLeft -= n;
        if (this.workLeft < 0)
            throw this.overWork();
    }
    unpack(fn, raw) {
        if (this.bytesLeft <= 0)
            throw this.overBytes();
        let r;
        try {
            r = fn(raw, { maxOutputLength: this.bytesLeft });
        }
        catch (err) {
            if (err instanceof RangeError || /maxOutputLength|larger than/i.test(err.message))
                throw this.overBytes();
            throw new Error(`${this.label} could not be unpacked to check it: ${err.message}`);
        }
        // Unpacking is zlib's own fast loop, bounded by the bytes: charged as bytes, not work.
        this.alloc(r.buffer.length);
        return r;
    }
    /** A whole zlib stream (a PDF's Flate, a PNG's chunks): refused when cut short or with anything but PDF white space after its end. */
    inflate(raw) {
        const r = this.unpack(zlib, raw);
        if (raw.subarray(r.used).some((c) => !isPdfWs(c)))
            throw new Error(`${this.label} could not be unpacked to check it: it has data after the end of a compressed stream`);
        return r.buffer;
    }
    /** A raw deflate stream that must use exactly its bytes (a zip entry); undefined when it does not. */
    inflateRawExact(raw) {
        const r = this.unpack(rawDeflate, raw);
        return r.used === raw.length ? r.buffer : undefined;
    }
    /** A gzip stream. */
    gunzip(raw) {
        return this.unpack(gzip, raw).buffer;
    }
}
