import { constants, inflateSync } from "node:zlib";
/**
 * Compressed text inside a plain file (#229). A PDF's Flate streams and a PNG's zTXt, iTXt and
 * iCCP chunks are deflated, so a token stored there is not in the file's raw bytes, yet anyone who
 * opens the file can read it. `embeddedStreams` returns what those streams unpack to, for the share
 * check to scan like the file itself. Unpacking goes through the caller's `inflate`, which counts
 * against the artifact's unpack limit (against bombs) and throws when a stream cannot be unpacked:
 * a stream Orchid cannot read is refused, never skipped.
 *
 * Left out on purpose, because their bytes are pictures, not text a reader sees: a PNG's pixel
 * data (IDAT) and a PDF's image streams (`/Subtype /Image`, and the DCT, JPX, JBIG2 and CCITT
 * codecs).
 */
/** Zlib inflate that keeps what a truncated stream holds, as a viewer would show it. */
export function inflateLenient(raw, o) {
    return inflateSync(raw, { ...o, finishFlush: constants.Z_SYNC_FLUSH });
}
/** What the file's compressed streams unpack to; none for a file that is neither a PDF nor a PNG. */
export function embeddedStreams(data, label, inflate) {
    if (isPng(data))
        return pngStreams(data, inflate);
    if (isPdf(data))
        return pdfStreams(data, label, inflate);
    return [];
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (data) => data.length >= 8 && data.subarray(0, 8).equals(PNG_SIG);
/** The unpacked text of the PNG's zTXt, compressed iTXt and iCCP chunks, up to IEND as viewers read it. */
function pngStreams(data, inflate) {
    const out = [];
    for (let at = 8; at + 8 <= data.length;) {
        const len = data.readUInt32BE(at);
        const type = data.toString("latin1", at + 4, at + 8);
        const body = data.subarray(at + 8, Math.min(data.length, at + 8 + len));
        if (type === "IEND")
            break;
        const nul = body.indexOf(0);
        if (nul >= 0) {
            // zTXt and iCCP: name, NUL, method (0 is zlib), data. iTXt: keyword, NUL, flag, method, language, NUL, keyword, NUL, text.
            if ((type === "zTXt" || type === "iCCP") && body[nul + 1] === 0)
                out.push(inflate(body.subarray(nul + 2)));
            if (type === "iTXt" && body[nul + 1] === 1 && body[nul + 2] === 0) {
                const lang = body.indexOf(0, nul + 3);
                const kw = lang >= 0 ? body.indexOf(0, lang + 1) : -1;
                if (kw >= 0)
                    out.push(inflate(body.subarray(kw + 1)));
            }
        }
        at += 12 + len;
    }
    return out;
}
/** Viewers accept the header anywhere in the first 1024 bytes. */
const isPdf = (data) => data.subarray(0, 1024).includes("%PDF-");
/** Picture codecs: their streams are image data, left alone like a PNG's pixels. */
const PDF_PICTURES = new Set(["DCTDecode", "DCT", "JPXDecode", "JBIG2Decode", "CCITTFaxDecode", "CCF"]);
const PDF_FLATE = new Set(["FlateDecode", "Fl"]);
const NAME = String.raw `\/[^\s/<>\[\]()]+`;
/** The unpacked bytes of every Flate stream in the PDF that is not a picture. */
function pdfStreams(data, label, inflate) {
    const text = data.toString("latin1");
    if (/\/Encrypt\b/.test(text))
        throw new Error(`${label} is an encrypted PDF, which Orchid cannot check. Save it without a password or permissions, then share it again.`);
    const out = [];
    const STREAM = /(?<![A-Za-z])stream(?:\r\n|\n|\r)/g;
    for (let m = STREAM.exec(text); m; m = STREAM.exec(text)) {
        const start = m.index + m[0].length;
        const end = text.indexOf("endstream", start);
        // The next stream keyword is looked for after this stream's data, never inside it.
        STREAM.lastIndex = end < 0 ? text.length : end;
        // The stream's dictionary: back to the object's `obj` keyword, which is never far.
        const objAt = text.lastIndexOf("obj", m.index);
        const dict = text.slice(objAt >= 0 && m.index - objAt < 65_536 ? objAt : Math.max(0, m.index - 4096), m.index);
        if (/\/Subtype\s*\/Image\b/.test(dict))
            continue;
        const filters = pdfFilters(dict, label);
        if (filters.length === 0 || (filters.length === 1 && PDF_PICTURES.has(filters[0])))
            continue;
        if (filters.length !== 1 || !PDF_FLATE.has(filters[0]))
            throw unreadablePdf(label, filters.join(" "));
        const inflated = inflate(data.subarray(start, end < 0 ? data.length : end));
        out.push(unpredict(inflated, dict, label));
    }
    return out;
}
const unreadablePdf = (label, what) => new Error(`${label} has a PDF stream Orchid cannot read (${what}), so it cannot check it. Save the PDF with ordinary (Flate) compression, then share it again.`);
/** The filter names of a stream's dictionary; throws when /Filter is there but not a name or a list of names. */
function pdfFilters(dict, label) {
    if (!/\/Filter\b/.test(dict))
        return [];
    const m = new RegExp(String.raw `\/Filter\s*(\[(?:\s*${NAME})*\s*\]|${NAME})`).exec(dict);
    if (!m)
        throw unreadablePdf(label, "a /Filter that is not a name");
    return [...m[1].matchAll(new RegExp(NAME, "g"))].map((n) => n[0].slice(1));
}
/** Undo a Flate stream's predictor (/DecodeParms /Predictor): PNG row filters (10 and up) or TIFF 2 at 8 bits. */
function unpredict(data, dict, label) {
    const num = (key, fallback) => Number(new RegExp(String.raw `\/${key}\s+(\d+)`).exec(dict)?.[1] ?? fallback);
    const predictor = num("Predictor", 1);
    if (predictor === 1)
        return data;
    const colors = num("Colors", 1);
    const bits = num("BitsPerComponent", 8);
    const columns = num("Columns", 1);
    const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
    const rowLen = Math.ceil((colors * bits * columns) / 8);
    if (rowLen <= 0 || rowLen > data.length + 1)
        return data;
    if (predictor === 2) {
        if (bits !== 8)
            throw unreadablePdf(label, `TIFF predictor at ${bits} bits`);
        const out = Buffer.from(data);
        for (let row = 0; row < out.length; row += rowLen)
            for (let i = row + bpp; i < Math.min(row + rowLen, out.length); i++)
                out[i] = (out[i] + out[i - bpp]) & 0xff;
        return out;
    }
    if (predictor < 10)
        throw unreadablePdf(label, `predictor ${predictor}`);
    const rows = [];
    let prior = Buffer.alloc(rowLen);
    for (let at = 0; at + 1 < data.length; at += rowLen + 1) {
        const type = data[at];
        const row = Buffer.alloc(rowLen);
        data.copy(row, 0, at + 1, Math.min(at + 1 + rowLen, data.length));
        for (let i = 0; i < rowLen; i++) {
            const a = i >= bpp ? row[i - bpp] : 0;
            const b = prior[i];
            const c = i >= bpp ? prior[i - bpp] : 0;
            const add = type === 1 ? a : type === 2 ? b : type === 3 ? (a + b) >> 1 : type === 4 ? paeth(a, b, c) : 0;
            row[i] = (row[i] + add) & 0xff;
        }
        rows.push(row);
        prior = row;
    }
    return Buffer.concat(rows);
}
function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
