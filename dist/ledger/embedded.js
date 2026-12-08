import { crc32 } from "node:zlib";
import { OverBudget } from "./scan-budget.js";
/**
 * Compressed and encoded text inside a plain file (#229). A PDF's Flate streams and a PNG's zTXt,
 * iTXt, iCCP and pixel chunks are deflated, and a PDF string may be written in hex or with escapes,
 * so a token stored there is not in the file's raw bytes, yet anyone who opens the file can read it.
 * `embeddedStreams` returns what those hold, for the share check to scan like the file itself.
 *
 * The check exists to stop secrets leaving, so it fails closed: a stream Orchid cannot read with
 * certainty is refused with a plain reason, never skipped, and nothing is skipped on a claim the file
 * makes about itself (an image subtype, an IEND chunk, where a header sits). Every decoder here takes
 * the artifact's ScanBudget (scan-budget.ts) and charges it before it allocates or loops: unpacking
 * reads each stream whole (a stream that unpacks only in part, or has data after its end, is refused),
 * and sizes come from the data, never from a header's claim.
 *
 * Left out on purpose: unpacking the picture codecs DCT (JPEG), JPX, JBIG2 and CCITT, whose bytes
 * are compressed pictures (their strings are still read, and an object hidden in them is refused). Not covered: text a PDF draws as glyph IDs (subset or CID fonts), where
 * what the reader sees depends on the font's own tables (#297). See docs/guide/building-well.md.
 */
/** PDF white space. */
const isWs = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
/**
 * What the file's compressed streams and encoded strings hold; none for a file that is neither a PNG
 * nor holds a PDF. `spans` are the ranges of the files an archive holds, when `data` is the archive's
 * own bytes: each is a document of its own, and the bytes around them one more.
 */
export function embeddedStreams(data, label, budget, spans = []) {
    const out = [];
    if (isPng(data))
        out.push(...pngStreams(data, label, budget).map((d) => ({ data: d })));
    // A reader finds a PDF wherever its header sits, and rebuilds one from its objects without a header
    // or an endstream: an object header (`N G obj`) anywhere runs the pass. A bare `stream`, `endstream`
    // or `%PDF-` is no PDF to a reader (notes, code and logs that talk about PDFs are not read as one).
    if (new RegExp(OBJ_HEADER.source).test(budget.text(data)))
        out.push(...pdfStreams(data, label, budget, spans));
    return out;
}
// ---------------------------------------------------------------------------------------------
// PNG
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (data) => data.length >= 8 && data.subarray(0, 8).equals(PNG_SIG);
const PNG_TEXT = new Set(["zTXt", "iTXt", "iCCP"]);
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/**
 * The PNG's compressed text (zTXt, compressed iTXt, iCCP) and its pixels (IDAT, and each APNG frame's
 * fdAT), unpacked. Chunks are read past IEND to the end of their structure, and a text chunk with a
 * good checksum is found wherever it sits (after bytes that are not chunks, too). At most
 * PNG_FRAMES_MAX frames are read; more is refused.
 */
function pngStreams(data, label, budget) {
    const inflate = (raw) => budget.inflate(raw);
    const out = [];
    const seen = new Set();
    const text = (type, body) => {
        const nul = body.indexOf(0);
        if (nul < 0)
            return;
        // zTXt and iCCP: name, NUL, method (0 is zlib), data. iTXt: keyword, NUL, flag, method, language, NUL, keyword, NUL, text.
        if ((type === "zTXt" || type === "iCCP") && body[nul + 1] === 0)
            out.push(inflate(body.subarray(nul + 2)));
        if (type === "iTXt" && body[nul + 1] === 1 && body[nul + 2] === 0) {
            const lang = body.indexOf(0, nul + 3);
            const kw = lang >= 0 ? body.indexOf(0, lang + 1) : -1;
            if (kw >= 0)
                out.push(inflate(body.subarray(kw + 1)));
        }
    };
    let ihdr;
    const idat = [];
    const frames = [];
    let at = 8;
    while (at + 12 <= data.length) {
        const len = data.readUInt32BE(at);
        const type = data.toString("latin1", at + 4, at + 8);
        if (!/^[A-Za-z]{4}$/.test(type) || at + 12 + len > data.length)
            break;
        seen.add(at + 4);
        const body = data.subarray(at + 8, at + 8 + len);
        if (type === "IHDR")
            ihdr = body;
        else if (type === "IDAT")
            idat.push(body);
        else if (type === "fcTL") {
            if (frames.length >= PNG_FRAMES_MAX)
                throw new Error(`${label} is an animated PNG with more than ${PNG_FRAMES_MAX} frames, which Orchid does not check.`);
            frames.push([]);
        }
        else if (type === "fdAT") {
            if (!frames.length)
                frames.push([]);
            frames.at(-1).push(body.subarray(4));
        }
        else if (PNG_TEXT.has(type))
            text(type, body);
        at += 12 + len;
    }
    // Where the chunks stop (a cut-short file, or bytes after IEND) a reader shows no more pixels, but a
    // text chunk with a good checksum is still found wherever it sits, as a metadata reader finds it.
    for (const type of PNG_TEXT) {
        for (let i = data.indexOf(type, 8); i >= 0; i = data.indexOf(type, i + 1)) {
            if (i < 4 || seen.has(i))
                continue;
            const len = data.readUInt32BE(i - 4);
            if (i + 4 + len + 4 > data.length)
                continue;
            budget.work(len);
            if (crc32(data.subarray(i, i + 4 + len)) >>> 0 !== data.readUInt32BE(i + 4 + len))
                continue;
            text(type, data.subarray(i + 4, i + 4 + len));
        }
    }
    const plte = paletteOf(data);
    const bad = () => new Error(`${label} has PNG pixel rows Orchid cannot read, so it cannot check it.`);
    for (const group of [idat, ...frames]) {
        if (!group.length)
            continue;
        const pixels = inflate(Buffer.concat(group));
        out.push(pixels);
        if (!ihdr || ihdr.length < 13)
            continue;
        // The pixels as they are drawn: rows unfiltered (each Adam7 pass on its own, then put in place),
        // and palette indices looked up in PLTE, so text drawn in any of those forms is scanned in order.
        // Drawing is what a big picture spends the budget on: that refusal says so.
        try {
            const drawn = drawnPixels(pixels, ihdr, budget, bad);
            if (!drawn)
                continue;
            out.push(drawn);
            if (ihdr[9] === 3 && plte)
                out.push(throughPalette(drawn, ihdr[8], ihdr.readUInt32BE(0), plte, budget));
        }
        catch (err) {
            if (err instanceof OverBudget)
                throw new OverBudget(PICTURE_TOO_BIG);
            throw err;
        }
    }
    return out;
}
/** The refusal when drawing a picture runs out of budget (about 30 million pixels, by the work limit). */
export const PICTURE_TOO_BIG = "The picture is over about 30 million pixels, too large to check. Scale it down or share a JPEG.";
/** APNG frames read at most: each is unpacked and drawn on its own. */
export const PNG_FRAMES_MAX = 256;
/** The PNG's PLTE chunk body, when it has one. */
function paletteOf(data) {
    for (let at = 8; at + 12 <= data.length;) {
        const len = data.readUInt32BE(at);
        const type = data.toString("latin1", at + 4, at + 8);
        if (!/^[A-Za-z]{4}$/.test(type) || at + 12 + len > data.length)
            return undefined;
        if (type === "PLTE")
            return data.subarray(at + 8, at + 8 + len);
        at += 12 + len;
    }
    return undefined;
}
/** Adam7: each pass's first column and row, and its column and row steps. */
const ADAM7 = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
];
/**
 * The image's rows unfiltered, packed as a non-interlaced PNG packs them (no filter bytes). An
 * interlaced image's seven passes are unfiltered each with its own width, then every pixel is put
 * where it is drawn. Undefined for a colour type or depth PNG does not define. Sizes come from the
 * unpacked data: rows are unfiltered as far as the data goes (a row it cuts short is refused), and
 * an interlaced image is drawn only when its passes hold it.
 */
function drawnPixels(pixels, ihdr, budget, bad) {
    const channels = PNG_CHANNELS[ihdr[9]];
    const bits = ihdr[8];
    const width = ihdr.readUInt32BE(0);
    const height = ihdr.readUInt32BE(4);
    if (!channels || ![1, 2, 4, 8, 16].includes(bits) || width === 0)
        return undefined;
    if (ihdr[12] === 0)
        return unfilterRows(pixels, channels, bits, width, budget, bad);
    if (ihdr[12] !== 1)
        throw bad();
    const pixelBits = channels * bits;
    const rowLen = Math.ceil((pixelBits * width) / 8);
    // Every pixel is in some pass, so the passes hold at least the image (less a byte a row of rounding).
    if (rowLen * height > pixels.length + height)
        throw bad();
    // Every pixel is copied once, bit by bit at small depths.
    budget.work(width * height);
    const image = budget.buffer(rowLen * height);
    let at = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
        const w = width > x0 ? Math.ceil((width - x0) / dx) : 0;
        const h = height > y0 ? Math.ceil((height - y0) / dy) : 0;
        if (!w || !h)
            continue;
        const passRow = Math.ceil((pixelBits * w) / 8);
        const size = (passRow + 1) * h;
        const pass = unfilterRows(pixels.subarray(at, at + size), channels, bits, w, budget, bad);
        at += size;
        for (let py = 0; py < h; py++) {
            for (let px = 0; px < w; px++) {
                const from = py * passRow * 8 + px * pixelBits;
                const to = (y0 + py * dy) * rowLen * 8 + (x0 + px * dx) * pixelBits;
                copyBits(pass, from, image, to, pixelBits);
            }
        }
    }
    return image;
}
/** Copy `n` bits from bit `from` of `src` to bit `to` of `dst` (most significant bit first, as PNG packs them). */
function copyBits(src, from, dst, to, n) {
    if (from % 8 === 0 && to % 8 === 0 && n % 8 === 0) {
        src.copy(dst, to / 8, from / 8, from / 8 + n / 8);
        return;
    }
    for (let k = 0; k < n; k++) {
        const bit = ((src[(from + k) >> 3] ?? 0) >> (7 - ((from + k) & 7))) & 1;
        const i = (to + k) >> 3;
        if (bit)
            dst[i] = dst[i] | (0x80 >> ((to + k) & 7));
    }
}
/** Palette indices looked up in PLTE: the RGB a viewer draws, three bytes a pixel, for the whole rows `image` holds. */
function throughPalette(image, bits, width, plte, budget) {
    const rowLen = Math.ceil((bits * width) / 8);
    const rows = rowLen > 0 ? Math.floor(image.length / rowLen) : 0;
    const pixels = rows * width;
    budget.work(3 * pixels);
    const out = budget.buffer(3 * pixels);
    let o = 0;
    for (let row = 0; row < rows * rowLen; row += rowLen) {
        for (let x = 0; x < width; x++) {
            const bit = x * bits;
            const idx = (image[row + (bit >> 3)] >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
            out[o++] = plte[idx * 3] ?? 0;
            out[o++] = plte[idx * 3 + 1] ?? 0;
            out[o++] = plte[idx * 3 + 2] ?? 0;
        }
    }
    return out;
}
// ---------------------------------------------------------------------------------------------
// PDF
const unreadablePdf = (label, what) => new Error(`${label} has a PDF stream Orchid cannot read (${what}), so it cannot check it. Save the PDF with ordinary (Flate) compression, then share it again.`);
const uncertainPdf = (label, what) => new Error(`${label} is a PDF Orchid cannot read with certainty (${what}), so it cannot check it. Save it again from a PDF app, then share it again.`);
/** Picture codecs: their streams hold compressed pictures, left alone. */
const PDF_PICTURES = new Set(["DCTDecode", "DCT", "JPXDecode", "JBIG2Decode", "CCITTFaxDecode", "CCF"]);
const PDF_FLATE = new Set(["FlateDecode", "Fl"]);
const PDF_ASCII_HEX = new Set(["ASCIIHexDecode", "AHx"]);
const PDF_ASCII_85 = new Set(["ASCII85Decode", "A85"]);
const isDelim = (c) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
const isRegular = (c) => c !== undefined && !isWs(c) && !isDelim(c);
const hexVal = (c) => (c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1);
const ESCAPES = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
class ParseError extends Error {
}
/**
 * A literal string `( ... )` from `at` (its open paren), decoded, and where it ends. One that never
 * closes is undefined, or with `toEnd` runs to the end of the bytes, as a reader would take it. The
 * bytes walked are charged as work and the output grows in the budget.
 */
function literalAt(b, at, budget, toEnd = false) {
    const out = budget.sink();
    let depth = 1;
    let i = at + 1;
    const done = (end) => {
        budget.work(end - at);
        return { bytes: out.bytes(), end };
    };
    while (i < b.length) {
        const c = b[i];
        if (c === 0x5c) {
            const n = b[i + 1];
            if (n === undefined)
                break;
            if (ESCAPES[n] !== undefined) {
                out.byte(ESCAPES[n]);
                i += 2;
            }
            else if (n >= 0x30 && n <= 0x37) {
                let v = 0;
                let k = 1;
                while (k <= 3 && b[i + k] >= 0x30 && b[i + k] <= 0x37)
                    v = v * 8 + (b[i + k++] - 0x30);
                out.byte(v & 0xff);
                i += k;
            }
            else if (n === 13)
                i += b[i + 2] === 10 ? 3 : 2;
            else if (n === 10)
                i += 2;
            else {
                // An unknown escape is the character itself.
                out.byte(n);
                i += 2;
            }
            continue;
        }
        if (c === 0x28)
            depth++;
        if (c === 0x29 && --depth === 0)
            return done(i + 1);
        if (c === 13) {
            out.byte(10);
            i += b[i + 1] === 10 ? 2 : 1;
            continue;
        }
        out.byte(c);
        i++;
    }
    if (toEnd)
        return done(b.length);
    budget.work(i - at);
    return undefined;
}
/** A hex string `< ... >` from `at`, decoded; undefined when it holds anything but hex digits and white space. */
function hexAt(b, at, budget) {
    const out = budget.sink();
    let high = -1;
    for (let i = at + 1; i < b.length; i++) {
        const c = b[i];
        if (c === 0x3e) {
            if (high >= 0)
                out.byte(high * 16);
            budget.work(i + 1 - at);
            return { bytes: out.bytes(), end: i + 1 };
        }
        if (isWs(c))
            continue;
        const v = hexVal(c);
        if (v < 0) {
            budget.work(i + 1 - at);
            return undefined;
        }
        if (high < 0)
            high = v;
        else {
            out.byte(high * 16 + v);
            high = -1;
        }
    }
    budget.work(b.length - at);
    return undefined;
}
/** About what one parsed token (a Value) holds in memory, with the garbage parsing it leaves. */
const TOKEN_BYTES = 128;
/** About what one kept object definition, or one stream's record, holds beyond its tokens. */
const OBJECT_BYTES = 512;
/** A small PDF tokenizer: values with balanced dictionaries and arrays, strings and comments read as PDF readers read them. */
class Lexer {
    b;
    pos;
    budget;
    constructor(b, pos, budget) {
        this.b = b;
        this.pos = pos;
        this.budget = budget;
    }
    skip() {
        const b = this.b;
        while (this.pos < b.length) {
            const c = b[this.pos];
            if (isWs(c))
                this.pos++;
            else if (c === 0x25)
                while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13)
                    this.pos++;
            else
                break;
        }
    }
    regular() {
        const start = this.pos;
        while (isRegular(this.b[this.pos]))
            this.pos++;
        return this.b.toString("latin1", start, this.pos);
    }
    /** Moves past `word` when it is the next token. */
    keyword(word) {
        this.skip();
        if (this.b.toString("latin1", this.pos, this.pos + word.length) !== word || isRegular(this.b[this.pos + word.length]))
            return false;
        this.pos += word.length;
        return true;
    }
    /**
     * The next value. Every token is charged as work, and the bytes the whole value spans once more,
     * so parsing the same bytes again and again (an object stream whose objects all sit at one offset)
     * runs out of budget instead of time.
     */
    value() {
        const start = this.pos;
        const v = this.parse(0);
        this.budget.work(this.pos - start);
        return v;
    }
    parse(depth) {
        if (depth > 64)
            throw new ParseError("objects nested too deep");
        // A token's value is an object Orchid may keep (every object's definitions are kept): charged as
        // memory too, about what V8 holds for one.
        this.budget.work(1);
        this.budget.alloc(TOKEN_BYTES);
        this.skip();
        const b = this.b;
        const c = b[this.pos];
        if (c === undefined)
            throw new ParseError("an object that never ends");
        if (c === 0x3c && b[this.pos + 1] === 0x3c) {
            this.pos += 2;
            const map = new Map();
            for (;;) {
                this.skip();
                if (b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e) {
                    this.pos += 2;
                    return { t: "dict", v: map };
                }
                const key = this.parse(depth + 1);
                if (key.t !== "name")
                    throw new ParseError("a dictionary key that is not a name");
                // Readers differ on which of two same keys wins: refused rather than guessed.
                if (map.has(key.v))
                    throw new ParseError(`a dictionary with /${key.v} twice`);
                map.set(key.v, this.parse(depth + 1));
            }
        }
        if (c === 0x3c || c === 0x28) {
            const s = c === 0x3c ? hexAt(b, this.pos, this.budget) : literalAt(b, this.pos, this.budget);
            if (!s)
                throw new ParseError(c === 0x3c ? "a hex string that is not hex" : "a string that never closes");
            this.pos = s.end;
            return { t: "str", v: s.bytes };
        }
        if (c === 0x5b) {
            this.pos++;
            const arr = [];
            for (;;) {
                this.skip();
                if (b[this.pos] === 0x5d) {
                    this.pos++;
                    return { t: "arr", v: arr };
                }
                arr.push(this.parse(depth + 1));
            }
        }
        if (c === 0x2f) {
            this.pos++;
            // A name may escape any byte as #xx: /Fl#61teDecode is /FlateDecode.
            return { t: "name", v: this.regular().replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
        }
        const word = this.regular();
        if (!word)
            throw new ParseError(`an unexpected "${String.fromCharCode(c)}"`);
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
            if (/^\d+$/.test(word)) {
                const back = this.pos;
                this.skip();
                const gen = this.regular();
                if (/^\d+$/.test(gen) && this.keyword("R"))
                    return { t: "ref", n: Number(word), g: Number(gen) };
                this.pos = back;
            }
            return { t: "num", v: Number(word) };
        }
        return { t: "kw", v: word };
    }
}
const WS = "[\\0\\t\\n\\f\\r ]";
/** A regular character: neither white space nor a delimiter, so it joins the token next to it. */
const REGULAR = "[^\\0\\t\\n\\f\\r ()<>\\[\\]{}/%]";
const OBJ_HEADER = new RegExp(`(?<![0-9])([0-9]{1,10})${WS}+([0-9]{1,5})${WS}+obj(?![^\\0\\t\\n\\f\\r ()<>\\[\\]{}/%])`, "g");
const INT_OBJ = new RegExp(`(?<![0-9])([0-9]{1,10})${WS}+([0-9]{1,5})${WS}+obj${WS}*([0-9]+)${WS}*endobj`, "g");
const decodeNames = (text) => text.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
/**
 * The PDF's streams, unpacked and decoded, and the text of its strings. Every `N G obj` is parsed with
 * the tokenizer (top-level keys only, so a nested dictionary is no decoy); a stream's data is found by
 * its /Length (resolved when indirect), and every `stream` and `endstream` keyword in the file must
 * belong to a stream that was parsed, or the file is refused: a reader could take one Orchid did not.
 */
function pdfStreams(data, label, budget, spans) {
    const inflate = (raw) => budget.inflate(raw);
    const text = budget.text(data);
    budget.alloc(text.length);
    if (/\/Encrypt\b/.test(decodeNames(text)))
        throw new Error(`${label} is an encrypted PDF, which Orchid cannot check. Save it without a password or permissions, then share it again.`);
    // A file is one document, whatever it holds (a %PDF- in a comment starts nothing): references
    // resolve across all of it. Only an archive's own files, by the ranges the archive gives them, are
    // documents of their own; region 0 is the bytes around them.
    const regionOf = (at) => {
        budget.work(spans.length + 1);
        return spans.findIndex(([a, b]) => at >= a && at < b) + 1;
    };
    // Whole-number objects, for an indirect /Length: its stream's data can't be walked past without it.
    const ints = new Map();
    for (const m of text.matchAll(INT_OBJ)) {
        const key = `${regionOf(m.index)}:${Number(m[1])} ${Number(m[2])}`;
        if (!ints.has(key))
            ints.set(key, new Set());
        ints.get(key).add(Number(m[3]));
    }
    // Every definition of an object is kept: an incremental update (an editor's or a signer's) defines
    // objects again, and every stream and string in the file is read whichever definition counts. Only
    // where Orchid follows a reference to decode (a /Filter, /DecodeParms, /Type, an object stream's
    // keys) must the definitions agree (resolve), and an indirect /Length must end at the endstream.
    const objects = new Map();
    const define = (region, key, value, raw) => {
        // A definition is kept with its text, key and entry: charged as memory (its tokens are charged as parsed).
        budget.alloc(OBJECT_BYTES + raw.length);
        const id = `${region}:${key}`;
        if (!objects.has(id))
            objects.set(id, []);
        objects.get(id).push({ value, raw: raw.trim() });
    };
    const streams = [];
    const streamStarts = new Set();
    const streamEnds = new Set();
    const regex = new RegExp(OBJ_HEADER.source, "g");
    for (let m = regex.exec(text); m; m = regex.exec(text)) {
        const region = regionOf(m.index);
        const key = `${Number(m[1])} ${Number(m[2])}`;
        const lex = new Lexer(data, m.index + m[0].length, budget);
        let value = { t: "kw", v: "null" };
        // An object with nothing in it (a freed number) is null.
        const empty = lex.keyword("endobj");
        if (!empty)
            value = parsed(() => lex.value(), label, `object ${key}`);
        const valueEnd = lex.pos;
        if (!empty && lex.keyword("stream")) {
            if (value.t !== "dict")
                throw uncertainPdf(label, `object ${key} has a stream without a dictionary`);
            const kwAt = lex.pos - "stream".length;
            // The keyword, any spaces, then an end of line: the data starts after it.
            let at = lex.pos;
            while (data[at] === 0x20 || data[at] === 0x09)
                at++;
            if (data[at] === 13 && data[at + 1] === 10)
                at += 2;
            else if (data[at] === 10 || data[at] === 13)
                at++;
            else
                throw uncertainPdf(label, `object ${key}'s stream keyword is not followed by an end of line`);
            const lengthValue = value.v.get("Length");
            const lengths = streamLength(lengthValue, `${region}:`, ints, label, key);
            let end;
            let after;
            if (lengths !== undefined) {
                // Each length a definition gives, kept when its data ends at an endstream: one endstream for all.
                const fits = lengths.flatMap((length) => {
                    const e = at + length;
                    if (e > data.length)
                        return [];
                    let a = e;
                    while (a < data.length && isWs(data[a]))
                        a++;
                    return text.slice(a, a + 9) === "endstream" ? [{ end: e, after: a }] : [];
                });
                if (!fits.length)
                    throw uncertainPdf(label, lengths.length === 1 && at + lengths[0] > data.length ? `object ${key}'s /Length runs past the end of the file` : `object ${key}'s /Length does not end where its endstream is`);
                if (new Set(fits.map((f) => f.after)).size > 1)
                    throw uncertainPdf(label, `object ${key}'s /Length is defined more than once, ending its data at different endstreams`);
                // The longest: the bytes between the lengths are white space, read as the stream's.
                ({ end, after } = fits.reduce((x, y) => (y.end > x.end ? y : x)));
            }
            else {
                // A /Length held in an object stream (Ghostscript writes them so): the data is taken to the
                // next endstream for now, and checked against that /Length once the object stream is read.
                after = text.indexOf("endstream", at);
                if (after < 0)
                    throw uncertainPdf(label, `object ${key}'s stream never ends`);
                end = after;
            }
            streamStarts.add(kwAt);
            streamEnds.add(after);
            budget.alloc(OBJECT_BYTES);
            streams.push({ key, region, dict: value.v, start: at, end, pending: lengths === undefined ? lengthValue : undefined, endstream: after });
            lex.pos = after + "endstream".length;
        }
        else
            lex.pos = valueEnd;
        if (!empty && !lex.keyword("endobj"))
            throw uncertainPdf(label, `object ${key} does not end with endobj`);
        define(region, key, value, text.slice(m.index + m[0].length, valueEnd));
        regex.lastIndex = lex.pos;
    }
    // Every stream keyword a reader could act on must be one Orchid parsed: one inside a string, a
    // comment, another stream's data or bytes outside any object would start or end a stream it never read.
    // An endstream is any `endstream`; a `stream` starts one only right after a dictionary's `>>`
    // (white space and comments between), so the word in text ("Live stream notes" in Ghostscript's
    // XMP) is no keyword. A `stream` is one when it has no regular character on either side (`stream%` too).
    for (let i = text.indexOf("endstream"); i >= 0; i = text.indexOf("endstream", i + 1))
        if (!streamEnds.has(i))
            throw uncertainPdf(label, `an endstream at byte ${i} that ends no stream Orchid read`);
    for (const m of text.matchAll(new RegExp(`(?<!${REGULAR})stream(?!${REGULAR})`, "g")))
        if (!streamStarts.has(m.index) && afterDictEnd(text, m.index, budget))
            throw uncertainPdf(label, `a stream keyword at byte ${m.index} that starts no stream Orchid read`);
    // An object header inside a stream's data is an object to a reader that the xref sends there (or
    // that rebuilds the xref), but Orchid reads that data only as the stream's: a picture's bytes it
    // leaves packed, or a stream packed inside another. Refused whatever the stream's filter.
    // Streams' data never overlap (each is walked past before the next object), so the one a header
    // could be in is the last that starts at or before it: found by halving, not by a walk per header.
    const byStart = [...streams].sort((a, b) => a.start - b.start);
    for (const m of text.matchAll(new RegExp(OBJ_HEADER.source, "g"))) {
        let lo = 0;
        let hi = byStart.length - 1;
        let last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (byStart[mid].start <= m.index) {
                last = mid;
                lo = mid + 1;
            }
            else
                hi = mid - 1;
        }
        const inside = last >= 0 && m.index < byStart[last].endstream ? byStart[last] : undefined;
        if (inside)
            throw uncertainPdf(label, `an object header at byte ${m.index} inside the data of object ${inside.key}`);
    }
    const resolve = (v, region, what, hops = 0) => {
        if (v?.t !== "ref")
            return v;
        const defs = objects.get(`${region}:${v.n} ${v.g}`) ?? [];
        if (!defs.length)
            throw uncertainPdf(label, `${what} points at object ${v.n} ${v.g}, which Orchid cannot find`);
        if (new Set(defs.map((d) => d.raw)).size > 1)
            throw uncertainPdf(label, `${what} points at object ${v.n} ${v.g}, which the file defines more than once`);
        if (hops > 8)
            throw uncertainPdf(label, `${what} points through too many objects`);
        return resolve(defs[0].value, region, what, hops + 1);
    };
    const typeOf = (s) => {
        const t = resolve(s.dict.get("Type"), s.region, `object ${s.key}'s /Type`);
        return t?.t === "name" ? t.v : undefined;
    };
    /** The stream's data, decoded; undefined for picture codec data, which is left alone. */
    const decodedOf = new Map();
    const decode = (s) => {
        if (decodedOf.has(s))
            return decodedOf.get(s);
        const what = (k) => `object ${s.key}'s /${k}`;
        const names = filterNames(resolve(s.dict.get("Filter"), s.region, what("Filter")), (f) => resolve(f, s.region, what("Filter")), label);
        const parmsValue = resolve(s.dict.get("DecodeParms"), s.region, what("DecodeParms"));
        const parmsList = parmsValue?.t === "arr" ? parmsValue.v.map((p) => resolve(p, s.region, what("DecodeParms"))) : names.map(() => parmsValue);
        if (parmsList.length !== names.length)
            throw uncertainPdf(label, `${what("DecodeParms")} does not match its filters`);
        let bytes = data.subarray(s.start, s.end);
        names.forEach((name, i) => {
            if (bytes === undefined)
                return;
            if (PDF_PICTURES.has(name) && i === names.length - 1 && typeOf(s) !== "EmbeddedFile")
                bytes = undefined;
            else if (PDF_ASCII_HEX.has(name))
                bytes = asciiHex(bytes, budget, () => unreadablePdf(label, `${name} data that is not hex`));
            else if (PDF_ASCII_85.has(name))
                bytes = ascii85(bytes, budget, () => unreadablePdf(label, `${name} data that is not base-85`));
            else if (PDF_FLATE.has(name)) {
                const parms = parmsList[i];
                if (parms !== undefined && parms.t !== "dict" && !(parms.t === "kw" && parms.v === "null"))
                    throw uncertainPdf(label, `${what("DecodeParms")} is not a dictionary`);
                const param = (k, fallback) => {
                    const v = parms?.t === "dict" ? resolve(parms.v.get(k), s.region, what(k)) : undefined;
                    if (v === undefined)
                        return fallback;
                    if (v.t !== "num" || !Number.isInteger(v.v) || v.v < 0)
                        throw uncertainPdf(label, `${what(k)} is not a whole number`);
                    return v.v;
                };
                bytes = unpredict(inflate(bytes), param("Predictor", 1), param("Colors", 1), param("BitsPerComponent", 8), param("Columns", 1), budget, label);
            }
            else
                throw unreadablePdf(label, names.join(" "));
        });
        decodedOf.set(s, bytes);
        return bytes;
    };
    // Object streams first: the objects packed in them (a /Length, a /DecodeParms) are needed to read the rest.
    for (const s of streams) {
        if (s.pending || typeOf(s) !== "ObjStm")
            continue;
        const body = decode(s);
        if (body)
            for (const o of objStmObjects(body, (k) => resolve(s.dict.get(k), s.region, `object ${s.key}'s /${k}`), label, s.key, budget))
                define(s.region, `${o.n} 0`, o.value, o.raw);
    }
    // A /Length that was waiting on an object stream must end the data where the endstream is: of its
    // definitions, those that do are taken (the longest), and none is refused.
    for (const s of streams) {
        if (!s.pending)
            continue;
        const what = `object ${s.key}'s /Length`;
        const defs = s.pending.t === "ref" ? (objects.get(`${s.region}:${s.pending.n} ${s.pending.g}`) ?? []) : [];
        if (!defs.length)
            throw uncertainPdf(label, `${what} points at an object Orchid cannot find`);
        const ends = defs.flatMap((d) => {
            const length = resolve(d.value, s.region, what);
            if (length?.t !== "num" || !Number.isInteger(length.v) || length.v < 0)
                return [];
            const end = s.start + length.v;
            return end > s.endstream || data.subarray(end, s.endstream).some((c) => !isWs(c)) ? [] : [end];
        });
        if (!ends.length)
            throw uncertainPdf(label, `${what} does not end where its endstream is`);
        s.end = Math.max(...ends);
        s.pending = undefined;
    }
    const out = [];
    const decoded = [];
    /** Picture codec data, left packed: its strings are still read, as a reader sent there reads them. */
    const pictures = [];
    for (const s of streams) {
        const bytes = decode(s);
        if (bytes === undefined) {
            pictures.push(data.subarray(s.start, s.end));
            continue;
        }
        if (typeOf(s) === "EmbeddedFile")
            out.push({ data: bytes, attachment: true });
        else {
            out.push({ data: bytes });
            decoded.push(bytes);
        }
    }
    // An inline picture packed with a filter holds bytes Orchid does not unpack: every one is checked.
    for (const d of decoded)
        if (d.length && inlineFiltered(d, budget))
            throw unreadablePdf(label, "a compressed inline picture");
    // Strings, decoded (escapes, hex, UTF-16), from the file and every unpacked stream: one per line,
    // and run together, so text split across strings (a TJ array) reads as it is drawn.
    // The file's own bytes are read around the streams' data, which is read decoded.
    const around = [];
    let from = 0;
    for (const s of [...streams].sort((a, b) => a.start - b.start)) {
        if (s.start > from)
            around.push(data.subarray(from, s.start));
        from = Math.max(from, s.end);
    }
    around.push(data.subarray(from));
    for (const src of [...around, ...decoded, ...pictures]) {
        const strings = pdfStrings(src, budget);
        if (!strings.length)
            continue;
        // Two strings and two buffers of the strings' length: one per line and run together.
        budget.alloc(4 * strings.reduce((n, t) => n + t.length + 1, 0));
        out.push({ data: Buffer.from(strings.join("\n"), "latin1") }, { data: Buffer.from(strings.join(""), "latin1") });
    }
    return out;
}
/** Every `BI` operator: no regular character on either side, so `(x)BI` is one too. */
const INLINE_BI = new RegExp(`(?<!${REGULAR})BI(?!${REGULAR})`, "g");
/**
 * Whether any inline picture in a content stream names a filter (/F or /Filter, written any way a
 * name may be). The picture's dictionary runs from BI to its ID, read with the tokenizer; where the
 * tokenizer cannot read it, the bytes up to the next ID are searched for the name instead.
 */
function inlineFiltered(d, budget) {
    const text = budget.text(d);
    budget.work(d.length);
    for (const m of text.matchAll(INLINE_BI)) {
        const lex = new Lexer(d, m.index + 2, budget);
        try {
            for (let n = 0; n < 256; n++) {
                if (lex.keyword("ID"))
                    break;
                const key = lex.value();
                if (key.t !== "name")
                    throw new ParseError("not a key");
                if (key.v === "F" || key.v === "Filter")
                    return true;
                lex.value();
            }
        }
        catch (err) {
            if (!(err instanceof ParseError))
                throw err;
            budget.work(text.length - m.index);
            const end = new RegExp(`${WS}ID${WS}`).exec(text.slice(m.index));
            const dict = decodeNames(text.slice(m.index, end ? m.index + end.index : undefined));
            if (new RegExp(`/(?:F|Filter)(?!${REGULAR})`).test(dict))
                return true;
        }
    }
    return false;
}
/** A parse that throws a plain reason for the share check. */
function parsed(fn, label, what) {
    try {
        return fn();
    }
    catch (err) {
        if (err instanceof ParseError)
            throw uncertainPdf(label, `${what} has ${err.message}`);
        throw err;
    }
}
/** The objects packed in an object stream: N pairs of object number and offset, then the objects from /First. */
function objStmObjects(body, get, label, key, budget) {
    const n = get("N");
    const first = get("First");
    if (n?.t !== "num" || first?.t !== "num" || !Number.isInteger(n.v) || !Number.isInteger(first.v) || n.v < 0 || first.v < 0 || first.v > body.length)
        throw uncertainPdf(label, `object stream ${key} has no /N or /First Orchid can read`);
    const lex = new Lexer(body, 0, budget);
    const pairs = [];
    for (let i = 0; i < n.v; i++) {
        budget.work(1);
        const num = parsed(() => lex.value(), label, `object stream ${key}`);
        const off = parsed(() => lex.value(), label, `object stream ${key}`);
        if (num.t !== "num" || off.t !== "num" || !Number.isInteger(num.v) || !Number.isInteger(off.v) || num.v < 0 || off.v < 0)
            throw uncertainPdf(label, `object stream ${key} has an index Orchid cannot read`);
        pairs.push([num.v, off.v]);
    }
    return pairs.map(([num, off]) => {
        budget.work(1);
        const at = new Lexer(body, first.v + off, budget);
        const value = parsed(() => at.value(), label, `object ${num} in object stream ${key}`);
        return { n: num, value, raw: body.toString("latin1", first.v + off, at.pos) };
    });
}
/** ASCIIHexDecode: hex digit pairs, white space ignored, ended by `>`. */
function asciiHex(b, budget, bad) {
    // Half the bytes at most, and a copy with the brackets to read it.
    budget.alloc(b.length + Math.ceil(b.length / 2) + 2);
    budget.work(b.length);
    const end = b.indexOf(0x3e);
    const s = hexAt(Buffer.concat([Buffer.from("<"), end >= 0 ? b.subarray(0, end + 1) : Buffer.concat([b, Buffer.from(">")])]), 0, budget);
    if (!s || (end >= 0 && b.subarray(end + 1).some((c) => !isWs(c))))
        throw bad();
    return s.bytes;
}
/** ASCII85Decode: groups of five characters `!` to `u` for four bytes, `z` for four zeros, ended by `~>`. */
function ascii85(b, budget, bad) {
    budget.work(b.length);
    // The output grows in the budget, four bytes a group or `z`: never a number[] (#288 review, round 4).
    const out = budget.sink();
    let v = 0;
    let n = 0;
    const put = (value, count) => {
        if (value > 0xffffffff)
            throw bad();
        for (let k = 0; k < count; k++)
            out.byte((value >>> (24 - 8 * k)) & 0xff);
    };
    let i = 0;
    for (; i < b.length; i++) {
        const c = b[i];
        if (isWs(c))
            continue;
        if (c === 0x7e) {
            if (b[i + 1] !== 0x3e)
                throw bad();
            i += 2;
            break;
        }
        if (c === 0x7a && n === 0) {
            put(0, 4);
            continue;
        }
        if (c < 0x21 || c > 0x75)
            throw bad();
        v = v * 85 + (c - 0x21);
        if (++n === 5) {
            put(v, 4);
            v = 0;
            n = 0;
        }
    }
    if (b.subarray(i).some((c) => !isWs(c)))
        throw bad();
    if (n === 1)
        throw bad();
    if (n) {
        // A last group of n characters, padded with `u`, gives n - 1 bytes.
        for (let k = n; k < 5; k++)
            v = v * 85 + 84;
        put(v, n - 1);
    }
    return out.bytes();
}
/** A stream's filter names; throws when /Filter is there but not a name, null or a list of names. */
function filterNames(v, resolve, label) {
    if (v === undefined || (v.t === "kw" && v.v === "null"))
        return [];
    const list = v.t === "name" ? [v] : v.t === "arr" ? v.v.map(resolve) : undefined;
    if (!list || list.some((f) => f?.t !== "name"))
        throw unreadablePdf(label, "a /Filter that is not a name");
    return list.map((f) => f.v);
}
/**
 * A direct /Length, or every value an indirect one's definitions give (an incremental update may
 * define it again); undefined for one in no plain object (it may be in an object stream).
 */
function streamLength(v, region, ints, label, key) {
    if (v?.t === "num" && Number.isInteger(v.v) && v.v >= 0)
        return [v.v];
    if (v?.t === "ref") {
        const found = ints.get(`${region}${v.n} ${v.g}`);
        return found?.size ? [...found] : undefined;
    }
    throw uncertainPdf(label, `object ${key} has no /Length Orchid can read`);
}
/**
 * Whether `>>` comes right before `at` (a `stream`), skipping white space and comments: only there
 * does a reader start a stream. Where a `%` on a line may start a comment, every reading counts, so
 * a doubt reads as a keyword (and the stream must be one Orchid read).
 */
function afterDictEnd(text, at, budget) {
    const ws = (i) => isWs(text.charCodeAt(i));
    const dictEndBefore = (i) => i >= 2 && text[i - 1] === ">" && text[i - 2] === ">";
    let end = at;
    for (let lines = 0; lines < 4096; lines++) {
        let j = end;
        while (j > 0 && ws(j - 1))
            j--;
        budget.work(end - j + 1);
        if (dictEndBefore(j))
            return true;
        // The line `j` ends: a `%` on it may start a comment that hides the rest of the line.
        const lineStart = Math.max(text.lastIndexOf("\n", j - 1), text.lastIndexOf("\r", j - 1)) + 1;
        budget.work(j - lineStart);
        let onlyComment = false;
        for (let p = text.indexOf("%", lineStart); p >= 0 && p < j; p = text.indexOf("%", p + 1)) {
            let k = p;
            while (k > lineStart && ws(k - 1))
                k--;
            if (dictEndBefore(k))
                return true;
            if (k === lineStart)
                onlyComment = true;
        }
        if (!onlyComment || lineStart === 0)
            return false;
        end = lineStart;
    }
    return true;
}
/**
 * Every literal and hex string in the bytes, decoded; UTF-16 text turned into plain characters. A
 * literal string's own text is read for strings too: an object a reader is sent to inside a string
 * holds its hex strings there as plain characters.
 */
function pdfStrings(b, budget, depth = 0) {
    budget.work(b.length);
    const out = [];
    for (let i = 0; i < b.length; i++) {
        const c = b[i];
        if (c !== 0x28 && c !== 0x3c)
            continue;
        if (c === 0x3c && b[i + 1] === 0x3c) {
            i++;
            continue;
        }
        // A string that never closes runs to the end, so every byte is read once.
        const s = c === 0x28 ? literalAt(b, i, budget, true) : hexAt(b, i, budget);
        if (!s)
            continue;
        const bytes = s.bytes;
        if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
            let t = "";
            for (let k = 2; k + 1 < bytes.length; k += 2)
                t += String.fromCharCode(bytes.readUInt16BE(k));
            out.push(t);
        }
        else
            out.push(bytes.toString("latin1"));
        if (c === 0x28 && depth < 4 && (bytes.includes(0x28) || bytes.includes(0x3c)))
            out.push(...pdfStrings(bytes, budget, depth + 1));
        i = s.end - 1;
    }
    return out;
}
/** Undo a Flate stream's predictor: PNG row filters (10 to 15) or TIFF 2 at 8 bits. */
function unpredict(data, predictor, colors, bits, columns, budget, label) {
    if (predictor === 1)
        return data;
    if (columns < 1 || colors < 1 || ![1, 2, 4, 8, 16].includes(bits))
        throw unreadablePdf(label, `a predictor with ${colors} colors, ${bits} bits and ${columns} columns`);
    if (predictor === 2) {
        if (bits !== 8)
            throw unreadablePdf(label, `TIFF predictor at ${bits} bits`);
        const rowLen = colors * columns;
        budget.work(data.length);
        const out = budget.copy(data);
        for (let row = 0; row < out.length; row += rowLen)
            for (let i = row + colors; i < Math.min(row + rowLen, out.length); i++)
                out[i] = (out[i] + out[i - colors]) & 0xff;
        return out;
    }
    if (predictor < 10 || predictor > 15)
        throw unreadablePdf(label, `predictor ${predictor}`);
    return unfilterRows(data, colors, bits, columns, budget, () => unreadablePdf(label, "a PNG predictor row of an unknown type, or a row cut short"));
}
/**
 * PNG row filters undone: each row is a filter type byte, then the row. Sized by the data, never by
 * the width it claims: only the rows the data holds are unfiltered, into one buffer of that size,
 * and data that ends inside a row is refused (what a reader draws for the missing bytes is its own).
 */
function unfilterRows(data, colors, bits, columns, budget, bad) {
    const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
    const rowLen = Math.ceil((colors * bits * columns) / 8);
    if (!(rowLen > 0))
        throw bad();
    if (data.length % (rowLen + 1) !== 0)
        throw bad();
    const rows = data.length / (rowLen + 1);
    budget.work(rows * rowLen);
    const out = budget.buffer(rows * rowLen);
    for (let r = 0; r < rows; r++) {
        const at = r * (rowLen + 1);
        const type = data[at];
        if (type > 4)
            throw bad();
        const row = r * rowLen;
        const prior = row - rowLen;
        data.copy(out, row, at + 1, at + 1 + rowLen);
        for (let i = 0; i < rowLen; i++) {
            const a = i >= bpp ? out[row + i - bpp] : 0;
            const b = r > 0 ? out[prior + i] : 0;
            const c = r > 0 && i >= bpp ? out[prior + i - bpp] : 0;
            const add = type === 1 ? a : type === 2 ? b : type === 3 ? (a + b) >> 1 : type === 4 ? paeth(a, b, c) : 0;
            out[row + i] = (out[row + i] + add) & 0xff;
        }
    }
    return out;
}
function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
