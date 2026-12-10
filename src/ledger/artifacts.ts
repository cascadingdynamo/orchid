import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { readRegularBytes } from "../fs/regular-file.js";
import path from "node:path";
import { crc32, gzipSync } from "node:zlib";
import { credentialPath } from "./agent-images.js";
import { readInsideOnce } from "./images.js";
import type { Ledger } from "./ledger.js";
import { embeddedStreams, type Span } from "./embedded.js";
import { SCAN_LIMITS, ScanBudget, type ScanLimits } from "./scan-budget.js";
import { inScanTurn, type ScanOptions } from "./artifact-scan.js";

/**
 * Spike artifacts (#136): `orchid share` posts a file a spike made (an HTML prototype, a zip, a
 * diagram, a report, data) to the spike's Discord thread with a note on what to evaluate. It reuses
 * the picture path (images.ts): one open of the file, inside the project or a worktree, links
 * resolved on the opened file. On top of that, because the file leaves this machine, it refuses:
 *
 * - a file whose path looks like it holds secrets (credentialPath, the rule for pictures, plus
 *   key and settings files such as .env, *.pem, id_rsa, .npmrc), or one in .git or .orchid;
 * - content with a secret in it: a private-key header or a common token prefix (ghp_, github_pat_,
 *   sk-, xox., glpat-, AKIA), in the file, inside a zip, or inside a gzip (and a tar in it);
 * - HTML or SVG that reaches other hosts in a common way (best effort, externalIn): src, href,
 *   srcset or url() to another host, @import, <base>, a meta refresh, or a network call (fetch,
 *   XMLHttpRequest, WebSocket, EventSource, sendBeacon);
 * - an archive Orchid cannot look inside (encrypted, zip64, an unknown method, nested, 7z, rar...).
 *
 * The copy lives in `.orchid/artifacts`, so it outlives the worktree; the Discord bot uploads it
 * (src/discord/control.ts), compressing it once when it is over the server's upload limit.
 */

export const ARTIFACT_POSTED = "artifact.posted";
/** Read and checked whole up to this size; a bigger file stays on this machine, posted by path and size. */
export const ARTIFACT_READ_MAX = 100 * 1024 * 1024;

export interface ArtifactFile {
  /** The copy under `.orchid/artifacts`, or the original when it is kept here only. */
  file: string;
  name: string;
  bytes: number;
}

export interface ArtifactPost extends ArtifactFile {
  id: number;
  /** What to evaluate and its limits, in the sharer's words. */
  note: string;
  stream: string;
  task: string;
  agent: string | null;
  /** Too big to read and check: only its path and size are posted. */
  kept: boolean;
  /** A smaller preview or subset to upload when the file itself does not fit. */
  preview: ArtifactFile | null;
  /** 1 for the first post of this name in the stream, then 2, 3... */
  revision: number;
}

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, "a private key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token (gh*_)"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token (github_pat_)"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "an API key (sk-)"],
  [/\b[sr]k_live_[A-Za-z0-9]{20,}/, "an API key (sk_live_)"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token (xox)"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "a GitLab token (glpat-)"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
];

/** What secret the text holds, if any. */
export function secretIn(text: string): string | undefined {
  return SECRETS.find(([re]) => re.test(text))?.[1];
}

const SCHEME = String.raw`(?:[a-z][a-z0-9+.-]*:)?//`;
const EXTERNAL: [RegExp, string][] = [
  [new RegExp(String.raw`\b(?:src|href|action|formaction|poster|data|srcset|background|xlink:href|ping|manifest)\s*=\s*["']?\s*${SCHEME}`, "i"), "a link or source on another host"],
  [new RegExp(String.raw`url\(\s*["']?\s*${SCHEME}`, "i"), "a CSS url() on another host"],
  [new RegExp(String.raw`@import\s+(?:url\(\s*)?["']?\s*${SCHEME}`, "i"), "a CSS @import from another host"],
  [/<base\b/i, "a <base> element"],
  [/http-equiv\s*=\s*["']?\s*refresh/i, "a meta refresh"],
  [/\bfetch\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource|Worker|SharedWorker)\b|\bsendBeacon\s*\(|\bimportScripts\s*\(/, "a network call"],
  [new RegExp(String.raw`\bimport\s*(?:\(\s*)?["'\`]${SCHEME}`, "i"), "a script import from another host"],
  [new RegExp(String.raw`\blocation(?:\.href)?\s*=\s*["'\`]\s*${SCHEME}`, "i"), "a redirect to another host"],
];

const PAGE = /\.(?:html?|xhtml|svg)$/i;

const NAMED: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, { colon: ":", sol: "/", bsol: "\\", period: ".", lpar: "(", rpar: ")", quot: '"', apos: "'", amp: "&", lt: "<", gt: ">", tab: "\t", newline: "\n", nbsp: " " });

/** The page with character references decoded (`&#x2F;`, `&#47`, `&colon;`...), as a browser reads attribute values. */
function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (hex || dec) {
      const code = parseInt(hex ?? dec!, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const key = name!.toLowerCase();
    return Object.hasOwn(NAMED, key) ? NAMED[key]! : m;
  });
}

/** Quoted attribute values with whitespace and control characters taken out: browsers skip them in a URL (`h t\ttps://`). */
function squeezeValues(text: string): string {
  return text.replace(/(=\s*)(["'])([\s\S]*?)\2/g, (_m, eq: string, q: string, v: string) => `${eq}${q}${v.replace(/[\s\u0000-\u001f]+/g, "")}${q}`);
}

/** A srcset with a candidate on another host, after the first one too (`a.png 1x, https://x/b.png 2x`). */
function srcsetExternal(text: string): boolean {
  for (const m of text.matchAll(/\b(?:srcset|imagesrcset)\s*=\s*(["'])([\s\S]*?)\1/gi)) {
    for (const candidate of m[2]!.split(",")) {
      const url = candidate.trim().split(/\s+/)[0] ?? "";
      if (new RegExp(`^${SCHEME}`, "i").test(url.replace(/[\u0000-\u001f]/g, ""))) return true;
    }
  }
  return false;
}

/**
 * Why an HTML or SVG page reaches another host, or undefined. Best effort: it catches the common
 * ways (src/href/srcset/url()/@import to another host, <base>, a meta refresh, network calls),
 * after decoding character references and taking whitespace out of attribute values. It is not a
 * sandbox; a page written to hide a fetch can get past it.
 */
export function externalIn(page: string): string | undefined {
  const decoded = decodeEntities(page);
  if (srcsetExternal(decoded)) return "a srcset image on another host";
  for (const text of [decoded, squeezeValues(decoded)]) {
    const hit = EXTERNAL.find(([re]) => re.test(text))?.[1];
    if (hit) return hit;
  }
  return undefined;
}

/** Archive formats Orchid cannot look inside, by name. */
const OPAQUE = /\.(?:7z|rar|xz|bz2|zst|lz|lzma|lzo|lz4|z|tbz2?|txz|tz|dmg|iso|cab|arj|cpio|rpm|deb)$/i;

/**
 * Archive and compression formats Orchid cannot look inside, by their bytes: [offset, magic].
 * cpio and ar are archives whose file names would otherwise go unchecked.
 */
const OPAQUE_MAGIC: [number, Buffer][] = (
  [
    [0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]], // 7z
    [0, "Rar!\x1a\x07"], // rar 4 and 5
    [0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]], // xz
    [0, "BZh"], // bzip2
    [0, [0x28, 0xb5, 0x2f, 0xfd]], // zstd
    [0, [0x1f, 0x9d]], // compress (.Z)
    [0, [0x1f, 0xa0]], // compress, LZH variant
    [0, [0x1f, 0x1e]], // pack (.z)
    [0, "LZIP"], // lzip
    [0, "\x89LZO\0\r\n\x1a\n"], // lzop
    [0, [0x04, 0x22, 0x4d, 0x18]], // lz4
    [0, "MSCF"], // cab
    [0, [0x60, 0xea]], // arj
    [0, "!<arch>\n"], // ar (.deb, .a)
    [0, "070701"], // cpio newc
    [0, "070702"], // cpio crc
    [0, "070707"], // cpio odc
    [0, [0xc7, 0x71]], // cpio binary
    [0, [0x71, 0xc7]], // cpio binary, other byte order
    [0, [0xed, 0xab, 0xee, 0xdb]], // rpm
    [0x8001, "CD001"], // ISO 9660
  ] as [number, string | number[]][]
).map(([at, m]) => [at, typeof m === "string" ? Buffer.from(m, "latin1") : Buffer.from(m)]);

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const isSpaceOrNul = (b: number | undefined) => b === 0 || b === 0x20 || (b !== undefined && b >= 0x09 && b <= 0x0d);

/**
 * A checksum field read the way GNU tar's from_header reads it, or a little looser: leading NULs
 * and whitespace skipped, then octal digits up to any whitespace, NUL or the end of the field;
 * or GNU base-64 (`+`/`-` then base-64 digits); or base-256 (high bit set). Undefined when none fits.
 */
function looseChecksum(field: Buffer): number | undefined {
  let i = 0;
  while (i < field.length && isSpaceOrNul(field[i])) i++;
  if (i === field.length) return undefined;
  const c = field[i]!;
  if (c >= 0x30 && c <= 0x37) {
    let v = 0;
    for (; i < field.length && field[i]! >= 0x30 && field[i]! <= 0x37; i++) v = v * 8 + (field[i]! - 0x30);
    return i === field.length || isSpaceOrNul(field[i]) ? v : undefined;
  }
  if (c === 0x2b || c === 0x2d) {
    let v = 0;
    let n = 0;
    for (i++; i < field.length && BASE64.includes(String.fromCharCode(field[i]!)); i++, n++) v = v * 64 + BASE64.indexOf(String.fromCharCode(field[i]!));
    return n > 0 && (i === field.length || isSpaceOrNul(field[i])) ? (c === 0x2d ? -v : v) : undefined;
  }
  if (c & 0x80) {
    // Base-256, two's complement: 0x40 in the first byte marks a negative number.
    let v = BigInt(c & 0x3f);
    const bits = 6n + 8n * BigInt(field.length - 1 - i);
    for (i++; i < field.length; i++) v = v * 256n + BigInt(field[i]!);
    if (c & 0x40) v -= 1n << bits;
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined;
  }
  return undefined;
}

/**
 * A tar header's checksum field matches its bytes, summed unsigned or signed as POSIX allows.
 * Strict (`loose` false, for reading): plain octal digits, as tar writes them. Loose (for
 * detecting): as GNU tar's from_header reads the field, or looser. Detection must be at least as
 * loose as GNU tar, or a header GNU tar extracts from would leave the file classed as plain.
 */
function tarChecksumOk(head: Buffer, loose = false): boolean {
  let want: number | undefined;
  if (loose) want = looseChecksum(head.subarray(148, 156));
  else {
    const digits = head.subarray(148, 156).toString("latin1").replace(/[\0 ]+$/, "").replace(/^ +/, "");
    if (/^[0-7]{1,7}$/.test(digits)) want = parseInt(digits, 8);
  }
  if (want === undefined) return false;
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : head[i]!;
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return want === unsigned || want === signed;
}

/**
 * Whether a tar header sits in any 512-byte block: one with a valid checksum, whatever its magic
 * or size field says (a v7 header has no magic). tar reads in blocks and skips junk blocks to find
 * later headers, so a header after other blocks counts; such a file is then read strictly, and
 * junk or a size Orchid cannot read refuses it. A block whose checksum is wrong is a header to no
 * tool, `ustar` or not, and bytes at other offsets are never read as one, so a program or a note
 * mentioning `ustar` stays a plain file (sniff still takes `ustar` in the first block as a tar).
 * One pass over the data.
 */
function looksLikeTar(data: Buffer): boolean {
  for (let at = 0; at + 512 <= data.length; at += 512) if (tarChecksumOk(data.subarray(at, at + 512), true)) return true;
  return false;
}

type Kind = "zip" | "gzip" | "tar" | "opaque" | "file";

/** More end records than this in one file is not a zip Orchid reads (it bounds the work, too). */
const ZIP_ENDS_MAX = 8;

/**
 * Where every end-of-central-directory record in the last 64 KB plus 22 bytes starts, nearest the
 * end first: the window unzip searches. Bytes after a record (unzip tolerates them) do not hide it,
 * and since tools differ on which record they use, every one found is read.
 */
function zipEnds(data: Buffer): number[] {
  // budget-exempt: offsets in the last 64 KB, so at most 65,557 of them.
  const out: number[] = [];
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) out.push(i);
  }
  return out;
}

/**
 * The end records that point at zip structure (#229): a central directory header where an
 * extractor looks for one (at the recorded offset, or right before the record, as for a
 * self-extracting zip), or a zip64 locator in front. A record that points at neither is four stray
 * bytes: no extractor can list or unpack a file through it, so it is not read.
 */
function zipStructureEnds(data: Buffer): number[] {
  const centralAt = (i: number) => i >= 0 && i + 4 <= data.length && data.readUInt32LE(i) === 0x02014b50;
  return zipEnds(data).filter((e) => (e >= 20 && data.readUInt32LE(e - 20) === 0x07064b50) || centralAt(e - data.readUInt32LE(e + 12)) || centralAt(data.readUInt32LE(e + 16)));
}

/**
 * What the bytes are, by their magic numbers, not their name: a renamed archive, a .docx or an
 * .svgz is still read, and so is a zip with a stub in front (a self-extracting zip) or bytes after
 * it, found by its end record. A file that starts with a local file header, or has an end record
 * that points at zip structure, or has both an end record and a local file header anywhere (a zip
 * whose directory is broken), is a zip: read as one or refused, never scanned as a plain file. An
 * end record alone is stray bytes in a plain file (#229).
 */
function sniff(name: string, data: Buffer): Kind {
  const at = (i: number, ...b: number[]) => b.every((x, k) => data[i + k] === x);
  if (at(0, 0x50, 0x4b, 0x03, 0x04)) return "zip";
  if (zipEnds(data).length > 0 && (zipStructureEnds(data).length > 0 || data.includes(LOCAL_SIG))) return "zip";
  if (at(0, 0x1f, 0x8b)) return "gzip";
  // A ustar header first: its file name sits at offset 0, where it could look like another magic.
  if (data.length >= 512 && data.subarray(257, 262).toString("latin1") === "ustar") return "tar";
  if (OPAQUE_MAGIC.some(([i, m]) => data.length >= i + m.length && data.subarray(i, i + m.length).equals(m))) return "opaque";
  if (looksLikeTar(data)) return "tar";
  return OPAQUE.test(name) ? "opaque" : "file";
}

/** Bytes or text outside the listed files that leave with the archive and are scanned too. */
type Layer = Buffer | string;

interface Entry {
  name: string;
  data: Buffer;
}

const unreadableZip = (label: string) => new Error(`${label} looks like a zip but Orchid can't read it, so it isn't shared.`);
const zip64 = (label: string) => new Error(`${label} is a zip64 archive, which Orchid cannot check. Zip it without zip64.`);
const LOCAL_SIG = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * The files in a zip, unpacked, by every end record in it; throws when there is none, too many, or
 * one that cannot be read and checked.
 */
function zipEntries(zip: Buffer, label: string, budget: ScanBudget, layers: Layer[], spans: Span[]): Entry[] {
  // Stray end records (in an entry's data, say) are skipped: an extractor that picks one finds no files.
  const ends = zipStructureEnds(zip);
  if (ends.length === 0 || ends.length > ZIP_ENDS_MAX) throw unreadableZip(label);
  return ends.flatMap((eocd) => zipEntriesAt(zip, eocd, label, budget, layers, spans));
}

/**
 * The Info-ZIP Unicode Path (0x7075) and Unicode Comment (0x6375) fields in a header's extra
 * data: unzip, 7z and bsdtar extract under that path instead of the header's name. Every field
 * must fit inside the extra data; throws `bad()` when one does not or a Unicode field is malformed.
 */
function zipExtras(extra: Buffer, bad: () => Error): { paths: string[]; comments: string[] } {
  const paths: string[] = [];
  const comments: string[] = [];
  for (let at = 0; at < extra.length; ) {
    if (at + 4 > extra.length) throw bad();
    const id = extra.readUInt16LE(at);
    const end = at + 4 + extra.readUInt16LE(at + 2);
    if (end > extra.length) throw bad();
    if (id === 0x7075 || id === 0x6375) {
      if (end - at < 9 || extra[at + 4] !== 1) throw bad();
      (id === 0x7075 ? paths : comments).push(extra.subarray(at + 9, end).toString("utf8"));
    }
    at = end;
  }
  return { paths, comments };
}

interface Listed {
  name: string;
  /** Every name an extractor may give it: the header's, and any Unicode Path in either header. */
  names: string[];
  nameRaw: Buffer;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  local: number;
  start: number;
}

/**
 * The files in a zip by the end record at `eocd`, unpacked. Read strictly, so no other tool can
 * read the same bytes differently: the directory must sit right before the end record (no zip64
 * records between) and its records must fill it exactly, as many as the end record says; each
 * local header must match its record (flags, method, name, and sizes and CRC unless a data
 * descriptor carries them); the listed entries must fill the space from the zip's start to the
 * directory with no gaps, and no local header may sit in a stub in front; each file's CRC and size
 * must match once unpacked. Anything else throws.
 */
/** `spans` gets the byte range of each entry's data in the zip. */
function zipEntriesAt(zip: Buffer, eocd: number, label: string, budget: ScanBudget, layers: Layer[], spans: Span[]): Entry[] {
  const bad = () => unreadableZip(label);
  if (eocd >= 20 && zip.readUInt32LE(eocd - 20) === 0x07064b50) throw zip64(label);
  const disk = zip.readUInt16LE(eocd + 4);
  const dirDisk = zip.readUInt16LE(eocd + 6);
  const onDisk = zip.readUInt16LE(eocd + 8);
  const count = zip.readUInt16LE(eocd + 10);
  const dirSize = zip.readUInt32LE(eocd + 12);
  const dirAt = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || onDisk === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) throw zip64(label);
  if (disk !== 0 || dirDisk !== 0 || onDisk !== count) throw bad();
  // Offsets count from the start of the zip; a stub in front (a self-extracting zip) shifts them all.
  const shift = eocd - dirSize - dirAt;
  if (shift < 0) throw bad();
  if (zip.subarray(0, shift).includes(LOCAL_SIG)) throw bad();
  const dirStart = dirAt + shift;
  const listed: Listed[] = [];
  // Walk the directory record by record; every step moves forward and stays inside it.
  for (let at = dirStart; at < eocd; ) {
    if (at + 46 > eocd || zip.readUInt32LE(at) !== 0x02014b50) throw bad();
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const next = at + 46 + nameLen + extraLen + zip.readUInt16LE(at + 32);
    if (next > eocd || zip.readUInt16LE(at + 34) !== 0) throw bad();
    const nameRaw = zip.subarray(at + 46, at + 46 + nameLen);
    const extras = zipExtras(zip.subarray(at + 46 + nameLen, at + 46 + nameLen + extraLen), bad);
    layers.push(...extras.comments);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const offset = zip.readUInt32LE(at + 42);
    if (packed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw zip64(label);
    // Each entry is a record with its names, kept: charged as a piece.
    budget.piece();
    listed.push({ name: nameRaw.toString("utf8"), names: [nameRaw.toString("utf8"), ...extras.paths], nameRaw, flags: zip.readUInt16LE(at + 8), method: zip.readUInt16LE(at + 10), crc: zip.readUInt32LE(at + 16), packed, size, local: offset + shift, start: 0 });
    at = next;
  }
  if (listed.length !== count) throw bad();
  // The entries, in file order, must fill [shift, dirStart) exactly.
  let pos = shift;
  for (const e of [...listed].sort((a, b) => a.local - b.local)) {
    if (e.local !== pos || pos + 30 > dirStart || zip.readUInt32LE(pos) !== 0x04034b50) throw bad();
    const nameLen = zip.readUInt16LE(pos + 26);
    const extraLen = zip.readUInt16LE(pos + 28);
    if (pos + 30 + nameLen + extraLen > dirStart) throw bad();
    const extras = zipExtras(zip.subarray(pos + 30 + nameLen, pos + 30 + nameLen + extraLen), bad);
    e.names.push(...extras.paths);
    layers.push(...extras.comments);
    if (zip.readUInt16LE(pos + 6) !== e.flags || zip.readUInt16LE(pos + 8) !== e.method || !zip.subarray(pos + 30, pos + 30 + nameLen).equals(e.nameRaw)) throw bad();
    const described = (e.flags & 8) !== 0;
    // A stored entry's end is only its size: with a descriptor, a streaming reader looks for one in the data.
    if (described && e.method === 0) throw bad();
    if (!described && (zip.readUInt32LE(pos + 14) !== e.crc || zip.readUInt32LE(pos + 18) !== e.packed || zip.readUInt32LE(pos + 22) !== e.size)) throw bad();
    e.start = pos + 30 + nameLen + extraLen;
    let end = e.start + e.packed;
    spans.push([e.start, end]);
    if (end > dirStart) throw bad();
    if (described) {
      const d = end + 4 <= dirStart && zip.readUInt32LE(end) === 0x08074b50 ? end + 4 : end;
      if (d + 12 > dirStart || zip.readUInt32LE(d) !== e.crc || zip.readUInt32LE(d + 4) !== e.packed || zip.readUInt32LE(d + 8) !== e.size) throw bad();
      end = d + 12;
    }
    pos = end;
  }
  if (pos !== dirStart) throw bad();
  const out: Entry[] = [];
  for (const e of listed) {
    const names = [...new Set(e.names)];
    const folders = names.filter((n) => n.endsWith("/")).length;
    if (folders > 0) {
      if (folders !== names.length || e.packed !== 0 || e.size !== 0) throw bad();
      continue;
    }
    if (e.flags & 1) throw new Error(`${label} has an encrypted file (${e.name}), which Orchid cannot check.`);
    const raw = zip.subarray(e.start, e.start + e.packed);
    let data: Buffer;
    if (e.method === 0) data = budget.copy(raw);
    else if (e.method === 8) {
      // The deflate stream must use up exactly its packed bytes: nothing may hide after its end.
      const unpacked = budget.inflateRawExact(raw);
      if (!unpacked) throw bad();
      data = unpacked;
    } else throw new Error(`${label} stores ${e.name} in a way Orchid cannot read (method ${e.method}). Use ordinary zip compression.`);
    if (data.length !== e.size || crc32(data) !== e.crc) throw bad();
    for (const name of names) out.push({ name, data });
  }
  return out;
}

/** Tar types with no content: hard and symbolic links, character and block devices, folders, fifos. */
const TAR_NO_DATA = new Set(["1", "2", "3", "4", "5", "6"]);

/**
 * Tar types read as files: regular ("0", NUL), contiguous ("7"), and the letters POSIX leaves to
 * implementations (GNU sparse "S", Solaris "X"...), which a tar that does not know them extracts
 * as regular files. Metadata types (pax "x"/"g", GNU "L"/"K") are handled before this.
 */
const tarFile = (type: string) => type === "" || type === "0" || type === "7" || /^[A-Z]$/.test(type);

/** The records of a pax extended header (`<length> <key>=<value>\n` each); throws `unreadable()` on a malformed one. */
function paxRecords(data: Buffer, unreadable: () => Error): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const digits = space < 0 ? "" : data.subarray(at, space).toString("latin1");
    if (!/^[1-9][0-9]{0,8}$/.test(digits)) throw unreadable();
    const end = at + Number(digits);
    // The record ends in a newline after its key, past the length and the space: always forward.
    if (end > data.length || end <= space + 1 || data[end - 1] !== 0x0a) throw unreadable();
    const record = data.subarray(space + 1, end - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq <= 0) throw unreadable();
    out.set(record.slice(0, eq), record.slice(eq + 1));
    at = end;
  }
  return out;
}

/**
 * The files in a tar, by the names in their headers and in the pax or GNU long-name headers before
 * them. A size that is not plain octal digits (a sign, other digits, base-256 for files over 8 GB,
 * empty) or that runs past the end of the data is refused, and each step must move forward, so a
 * crafted header cannot loop or skip the check. Every entry that carries data is checked,
 * metadata headers included; a type Orchid cannot classify, a link, device or folder that claims
 * data, or a pax size that differs from the header's (tar would read the archive differently) is
 * refused.
 */
function tarEntries(tar: Buffer, label: string, budget: ScanBudget, layers: Layer[], spans: Span[] = []): Entry[] {
  const unreadable = () => new Error(`${label} is not a tar Orchid can read.`);
  const out: Entry[] = [];
  // What the pax and GNU long-name headers say about the next entry.
  let names: string[] = [];
  let paxSize: number | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    budget.work(512);
    // End-of-archive blocks; tar -i reads on past them, so headers after them are read too.
    if (head.every((b) => b === 0)) {
      at += 512;
      continue;
    }
    // Every header's checksum must hold: GNU tar skips ahead past a bad one, reading the archive differently.
    if (!tarChecksumOk(head)) throw unreadable();
    const field = (from: number, len: number) => head.subarray(from, from + len).toString("latin1").replace(/\0.*$/s, "");
    // The text fields on their own lines (name, link target, owner, group, prefix): in the raw
    // header the type flag sits right before the link target, so a secret there has no word start.
    budget.alloc(512);
    layers.push(Buffer.from([field(0, 100), field(157, 100), field(265, 32), field(297, 32), field(345, 155)].join("\n"), "latin1"));
    const utf8 = (f: string) => Buffer.from(f, "latin1").toString("utf8");
    // The prefix field exists only under POSIX magic; under GNU magic (`ustar  \0`) those bytes are times.
    const posix = head.subarray(257, 263).equals(Buffer.from("ustar\0", "latin1"));
    const bare = utf8(field(0, 100));
    // Tools disagree on an entry with no name (skip it, or take the next): refused.
    if (!bare) throw unreadable();
    const name = [posix ? field(345, 155) : "", field(0, 100)].filter(Boolean).map(utf8).join("/");
    const digits = field(124, 12).trim();
    if (!/^[0-7]+$/.test(digits)) throw unreadable();
    const size = parseInt(digits, 8);
    if (at + 512 + size > tar.length) throw unreadable();
    const type = field(156, 1);
    const data = tar.subarray(at + 512, at + 512 + size);
    if (size) spans.push([at + 512, at + 512 + size]);
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      // Metadata, checked as content too (a comment or a link target can hold a secret).
      out.push({ name, data });
      if (type === "L") {
        const end = data.indexOf(0);
        names.push(data.subarray(0, end < 0 ? data.length : end).toString("utf8"));
      } else if (type !== "K") {
        const records = paxRecords(data, unreadable);
        // A global path or size would apply to every entry after it: not something Orchid reads.
        if (type === "g" && (records.has("path") || records.has("size"))) throw unreadable();
        const p = records.get("path");
        if (p) names.push(p);
        const s = records.get("size");
        if (s !== undefined) {
          if (!/^[0-9]{1,15}$/.test(s)) throw unreadable();
          paxSize = Number(s);
        }
      }
    } else if (TAR_NO_DATA.has(type)) {
      if (size !== 0 || (paxSize ?? 0) !== 0) throw unreadable();
      names = [];
      paxSize = undefined;
    } else if (tarFile(type)) {
      // GNU sparse extension blocks (isextended) hold more of the map after the header: not read here.
      if (type === "S" && head[482] !== 0) throw unreadable();
      if (paxSize !== undefined && paxSize !== size) throw unreadable();
      for (const n of new Set([name, bare, ...names])) out.push({ name: n, data });
      names = [];
      paxSize = undefined;
    } else throw unreadable();
    const next = at + 512 + Math.ceil(size / 512) * 512;
    if (!(next > at)) throw unreadable();
    at = next;
  }
  return out;
}

/**
 * The files to check inside an archive, or the file itself. Nested archives are refused. `layers`
 * collects the whole archive and, for a gzip, the whole unpacked stream: they are scanned too, so
 * nothing outside the listed files (a stub, trailing bytes, header fields, comments, padding,
 * entries after a tar's end blocks) leaves unchecked.
 */
function contents(name: string, data: Buffer, label: string, budget: ScanBudget, layers: Layer[], depth = 0): Entry[] {
  const kind = sniff(name, data);
  if (kind === "opaque") throw new Error(`${label}: Orchid cannot look inside ${path.basename(name)} to check it. Share a zip instead.`);
  // A plain file's compressed text (a PDF's Flate streams, a PNG's zTXt) is scanned as the file (#229).
  if (kind === "file") return [{ name, data }, ...embedded(name, data, label, budget, layers, depth)];
  if (depth > 0) throw new Error(`${label} holds another archive (${name}), which Orchid does not unpack to check. Put its files in the zip directly.`);
  layers.push(data);
  const inside = (e: Entry) => contents(e.name, e.data, label, budget, layers, depth + 1);
  // An archive's own bytes are read as a picture or PDF too: a PNG or PDF with a zip after it (a
  // polyglot) opens as either, and a stored PDF's streams are in the zip's bytes as they are. Each
  // file the archive holds is a document of its own there, by the range the archive gives it.
  if (kind === "zip" || kind === "tar") {
    const spans: Span[] = [];
    const files = kind === "zip" ? zipEntries(data, label, budget, layers, spans) : tarEntries(data, label, budget, layers, spans);
    const outer = embedded(name, data, label, budget, layers, depth, spans);
    // The files inside first, so a secret found in one is named by its file.
    return [...files.flatMap(inside), ...outer];
  }
  const outer = embedded(name, data, label, budget, layers, depth);
  const inner = budget.gunzip(data);
  layers.push(inner);
  const unzipped = name.replace(/\.svgz$/i, ".svg").replace(/\.tgz$/i, ".tar").replace(/\.gz$/i, "");
  // A gzip holds one file; a tar inside it is read as part of the same archive.
  return [...(sniff(unzipped, inner) === "tar" ? tarEntries(inner, label, budget, layers).flatMap(inside) : inside({ name: unzipped, data: inner })), ...outer];
}

/** PDF attachments inside one another past this are refused (each is smaller, but the work is bounded). */
const MAX_ATTACHMENT_DEPTH = 8;

/**
 * What a file holds in compressed streams and encoded strings (src/ledger/embedded.ts), scanned as
 * the file; a PDF's attachment is checked as a file of its own, one level down.
 */
function embedded(name: string, data: Buffer, label: string, budget: ScanBudget, layers: Layer[], depth: number, spans: Span[] = []): Entry[] {
  return embeddedStreams(data, label, budget, spans).flatMap((e) => {
    if (!e.attachment) return [{ name, data: e.data }];
    if (depth >= MAX_ATTACHMENT_DEPTH) throw new Error(`${label} has PDF attachments nested too deep for Orchid to check.`);
    return contents(`${name} (attachment)`, e.data, label, budget, layers, depth + 1);
  });
}

/**
 * Why `bytes` (a file called `name`) must not leave this machine, or undefined. Checks the name and
 * content of the file, of every file inside a zip, gzip or tar, and the raw bytes of the archive
 * and of an unpacked gzip stream as a whole.
 */
export function artifactProblem(name: string, bytes: Buffer, limits: number | Partial<ScanLimits> = {}): string | undefined {
  const label = path.basename(name);
  // Everything in the try, reading the results too: an error anywhere (a string too long to make,
  // say) refuses the file, never escapes the check.
  try {
    return problemIn(name, bytes, label, new ScanBudget(label, { ...SCAN_LIMITS, ...(typeof limits === "number" ? { bytes: limits } : limits) }));
  } catch (err) {
    return (err as Error).message;
  }
}

function problemIn(name: string, bytes: Buffer, label: string, budget: ScanBudget): string | undefined {
  const layers: Layer[] = [];
  const entries = contents(name, bytes, label, budget, layers);
  for (const e of entries) {
    const where = e.name === name ? label : `${e.name} in ${label}`;
    // The name itself is not repeated: it is what holds the secret.
    const named = secretIn(e.name);
    if (named) return `${e.name === name ? "The file's name" : `A file name in ${label}`} contains what looks like ${named}, so it is not shared. Rename it (and rotate the secret if it is real).`;
    if (e.name !== name && secretFile(e.name)) return `${where} looks like it holds secrets (its name or folder), so it is not shared.`;
    // The secret patterns walk every byte: charged as work, the text once per buffer.
    budget.work(e.data.length);
    const secret = secretIn(budget.text(e.data));
    if (secret) return `${where} contains what looks like ${secret}, so it is not shared. Take it out (and rotate it if it is real).`;
    if (PAGE.test(e.name)) {
      budget.work(3 * e.data.length);
      const ext = externalIn(e.data.toString("utf8"));
      if (ext) return `${where} is not self-contained: it has ${ext}. Inline its styles, scripts and pictures so it works offline, then share it again.`;
    }
  }
  for (const layer of layers) {
    budget.work(layer.length);
    const secret = secretIn(typeof layer === "string" ? layer : budget.text(layer));
    if (secret) return `${label} contains what looks like ${secret} outside the files in it (in a header, a comment, padding or bytes around them), so it is not shared. Take it out (and rotate it if it is real).`;
  }
  return undefined;
}

/** Files that hold keys or settings with secrets, by name, beyond credentialPath's rule. `s`: a CR in a name is part of it (#317, class 5). */
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.htpasswd|known_hosts|authorized_keys)$/is;

/** Whether a path (relative to its worktree or the project) must never be shared: credentials, git's and Orchid's own state. */
export function secretFile(rel: string): boolean {
  // `.` and `..` resolved first, so `./.git/config` and `a/../.git/x` are judged as what they name;
  // each part compared as a case-blind file system (Windows, macOS) and Windows store it: NFC,
  // lower case, no trailing dots or spaces, nothing after a `:` (an NTFS stream name).
  const parts: string[] = [];
  for (const raw of rel.split(/[\\/]+/)) {
    const p = raw.normalize("NFC").toLowerCase().replace(/:.*$/s, "").replace(/[. ]+$/, (m) => (raw === "." || raw === ".." ? m : ""));
    if (p === "" || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  if (parts[0] === ".git" || parts[0] === ".orchid") return true;
  return credentialPath(parts.join("/")) || SECRET_FILE.test(parts.at(-1) ?? "") || parts.slice(0, -1).some((p) => SECRET_FILE.test(p));
}

/** The file too big to read: kept here, posted by path and size. */
export class TooBigToCheck extends Error {
  constructor(
    readonly file: string,
    readonly bytes: number,
  ) {
    super(`${file} is ${(bytes / 1048576).toFixed(1)} MB, over the ${ARTIFACT_READ_MAX / 1048576} MB Orchid reads to check.`);
  }
}

/**
 * Read `file` once inside `roots` and check it may be shared, the check in a worker (artifact-scan.ts).
 * Returns its real path and bytes; throws the refusal, TooBigToCheck for a file over ARTIFACT_READ_MAX,
 * or ScanBusy when too many shares already wait for their check.
 */
export function readArtifact(file: string, roots: string[], rel: (real: string) => string, scan: ScanOptions = {}): Promise<{ real: string; bytes: Buffer }> {
  // The file is read when the check's turn comes, so a share waiting in the queue holds none of it.
  return inScanTurn(file, async (check) => {
    const r = readInsideOnce(file, roots, ARTIFACT_READ_MAX, (n) => new TooBigToCheck(file, n), "Save the file inside the worktree you are working in.");
    const relative = rel(r.real);
    if (secretFile(relative)) throw new Error(`${relative} looks like it holds secrets (its name or folder), so it is not shared.`);
    const { problem } = await check(path.basename(r.real), r.bytes, scan);
    if (problem) throw new Error(problem);
    return r;
  });
}

/** The next artifact number, taken before writing so two processes never write the same file. */
function nextId(ledger: Ledger): number {
  return ledger.db.transaction(() => {
    const next = Number(ledger.getSetting("artifacts.next") ?? "1");
    ledger.setSetting("artifacts.next", String(next + 1));
    return next;
  }).immediate();
}

/** Write a copy into `.orchid/artifacts` under the next artifact number. */
function keep(ledger: Ledger, orchidDir: string, real: string, bytes: Buffer): ArtifactFile & { id: number } {
  const name = path.basename(real).replace(/[^\w.-]+/g, "_");
  const dir = path.join(orchidDir, "artifacts");
  mkdirSync(dir, { recursive: true });
  const id = nextId(ledger);
  const file = path.join(dir, `${id}-${name}`);
  writeFileSync(file, bytes);
  return { id, file, name, bytes: bytes.length };
}

export interface ShareInput {
  file: string;
  note: string;
  stream: string;
  task: string;
  agent?: string;
  preview?: string;
}

/**
 * Check and copy a spike's artifact (and its preview), and log `artifact.posted` for the Discord
 * bot. `roots` are the places a shared file may come from; `rel` names a path for people and for
 * the credential check. A file too big to check is not copied: it is posted by path and size.
 */
export async function shareArtifact(ledger: Ledger, orchidDir: string, roots: string[], rel: (real: string) => string, input: ShareInput, actor?: string): Promise<ArtifactPost> {
  const note = input.note.replace(/\s+/g, " ").trim();
  if (!note) throw new Error("--note is needed: what to look at or try, and any limits, in a sentence or two.");
  let post: Omit<ArtifactPost, "preview" | "revision">;
  try {
    const { real, bytes } = await readArtifact(input.file, roots, rel);
    post = { ...keep(ledger, orchidDir, real, bytes), note: note.slice(0, 800), stream: input.stream, task: input.task, agent: input.agent ?? null, kept: false };
  } catch (err) {
    if (!(err instanceof TooBigToCheck)) throw err;
    let real = input.file;
    try {
      real = realpathSync.native(input.file);
    } catch {
      // The path as given.
    }
    if (secretFile(rel(real))) throw new Error(`${rel(real)} looks like it holds secrets (its name or folder), so it is not shared.`);
    post = { id: nextId(ledger), file: real, name: path.basename(real), bytes: err.bytes, note: note.slice(0, 800), stream: input.stream, task: input.task, agent: input.agent ?? null, kept: true };
  }
  let preview: ArtifactFile | null = null;
  if (input.preview) {
    const p = await readArtifact(input.preview, roots, rel);
    const kept = keep(ledger, orchidDir, p.real, p.bytes);
    preview = { file: kept.file, name: kept.name, bytes: kept.bytes };
  }
  const revision = 1 + ledger.eventsSince(0, ARTIFACT_POSTED).filter((e) => e.payload.stream === input.stream && e.payload.name === post.name).length;
  const full: ArtifactPost = { ...post, preview, revision };
  ledger.logEvent(ARTIFACT_POSTED, { ...full }, actor);
  return full;
}

/** The most gzipCopy reads: an upload far over any chat limit still fits. */
const UPLOAD_READ_MAX = 1 << 30;

/**
 * A gzip copy of `file` next to it, for an upload that is over the limit. The file is an agent's,
 * so only a regular file is read (#514): a named pipe there must not block the daemon.
 */
export function gzipCopy(file: string): { file: string; bytes: number } {
  const out = `${file}.gz`;
  const data = gzipSync(readRegularBytes(file, UPLOAD_READ_MAX), { level: 9 });
  writeFileSync(out, data);
  return { file: out, bytes: data.length };
}

/** Formats that are compressed already: gzip would not shrink them. */
export const COMPRESSED = /\.(?:zip|gz|tgz|png|jpe?g|gif|webp|mp4|webm|mov|mp3|ogg|pdf|woff2?)$/i;
