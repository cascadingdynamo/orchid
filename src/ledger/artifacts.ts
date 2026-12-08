import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import { credentialPath } from "./agent-images.js";
import { readInsideOnce } from "./images.js";
import type { Ledger } from "./ledger.js";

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
 * - HTML or SVG that reaches outside itself: src/href/url() to another host, @import, <base>,
 *   a meta refresh, or a network call (fetch, XMLHttpRequest, WebSocket, EventSource, sendBeacon);
 * - an archive Orchid cannot look inside (encrypted, zip64, an unknown method, nested, 7z, rar...).
 *
 * The copy lives in `.orchid/artifacts`, so it outlives the worktree; the Discord bot uploads it
 * (src/discord/control.ts), compressing it once when it is over the server's upload limit.
 */

export const ARTIFACT_POSTED = "artifact.posted";
/** Read and checked whole up to this size; a bigger file stays on this machine, posted by path and size. */
export const ARTIFACT_READ_MAX = 100 * 1024 * 1024;
/** What one archive may unpack to while it is checked, against zip bombs. */
const UNPACK_MAX = 200 * 1024 * 1024;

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

/** Why an HTML or SVG page is not self-contained, or undefined when it is. */
export function externalIn(page: string): string | undefined {
  return EXTERNAL.find(([re]) => re.test(page))?.[1];
}

/** Archives Orchid cannot look inside. */
const OPAQUE = /\.(?:7z|rar|xz|bz2|zst|lz|lzma|tbz2?|txz|jar|apk|dmg|iso)$/i;
const ARCHIVE = /\.(?:zip|gz|tgz|tar)$/i;

interface Entry {
  name: string;
  data: Buffer;
}

/** The files in a zip, unpacked; throws when one cannot be read and checked. */
function zipEntries(zip: Buffer, label: string): Entry[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`${label} is not a zip Orchid can read.`);
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error(`${label} is a zip64 archive, which Orchid cannot check. Zip it without zip64.`);
  const out: Entry[] = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw new Error(`${label} is not a zip Orchid can read.`);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    at += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error(`${label} has an encrypted file (${name}), which Orchid cannot check.`);
    if (packed === 0xffffffff || size === 0xffffffff) throw new Error(`${label} is a zip64 archive, which Orchid cannot check. Zip it without zip64.`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`${label} is not a zip Orchid can read.`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + packed);
    total += size;
    if (total > UNPACK_MAX) throw new Error(`${label} unpacks to more than ${UNPACK_MAX / 1048576} MB, which Orchid will not check.`);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: UNPACK_MAX });
    else throw new Error(`${label} stores ${name} in a way Orchid cannot read (method ${method}). Use ordinary zip compression.`);
    out.push({ name, data });
  }
  return out;
}

/** The files in a tar, by the names in their headers. */
function tarEntries(tar: Buffer): Entry[] {
  const out: Entry[] = [];
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    const field = (from: number, len: number) => head.subarray(from, from + len).toString("utf8").replace(/\0.*$/s, "");
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join("/");
    const size = parseInt(field(124, 12).trim() || "0", 8) || 0;
    out.push({ name, data: tar.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** The files to check inside an archive, or the file itself. Nested archives are refused. */
function contents(name: string, data: Buffer, label: string, depth = 0): Entry[] {
  if (OPAQUE.test(name)) throw new Error(`${label}: Orchid cannot look inside ${path.basename(name)} to check it. Share a zip instead.`);
  if (!ARCHIVE.test(name)) return [{ name, data }];
  if (depth > 0) throw new Error(`${label} holds another archive (${name}), which Orchid does not unpack to check. Put its files in the zip directly.`);
  if (/\.zip$/i.test(name)) return zipEntries(data, label).flatMap((e) => contents(e.name, e.data, label, depth + 1));
  if (/\.tar$/i.test(name)) return tarEntries(data).flatMap((e) => contents(e.name, e.data, label, depth + 1));
  const inner = gunzipSync(data, { maxOutputLength: UNPACK_MAX });
  const unzipped = name.replace(/\.tgz$/i, ".tar").replace(/\.gz$/i, "");
  return /\.tar$/i.test(unzipped) ? tarEntries(inner).flatMap((e) => contents(e.name, e.data, label, depth + 1)) : contents(unzipped, inner, label, depth + 1);
}

/**
 * Why `bytes` (a file called `name`) must not leave this machine, or undefined. Checks the name and
 * content of the file, and of every file inside a zip, gzip or tar.
 */
export function artifactProblem(name: string, bytes: Buffer): string | undefined {
  const label = path.basename(name);
  let entries: Entry[];
  try {
    entries = contents(name, bytes, label);
  } catch (err) {
    return (err as Error).message;
  }
  for (const e of entries) {
    const where = e.name === name ? label : `${e.name} in ${label}`;
    if (e.name !== name && secretFile(e.name)) return `${where} looks like it holds secrets (its name or folder), so it is not shared.`;
    const text = e.data.toString("latin1");
    const secret = secretIn(text);
    if (secret) return `${where} contains what looks like ${secret}, so it is not shared. Take it out (and rotate it if it is real).`;
    if (PAGE.test(e.name)) {
      const ext = externalIn(e.data.toString("utf8"));
      if (ext) return `${where} is not self-contained: it has ${ext}. Inline its styles, scripts and pictures so it works offline, then share it again.`;
    }
  }
  return undefined;
}

/** Files that hold keys or settings with secrets, by name, beyond credentialPath's rule. */
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.htpasswd|known_hosts|authorized_keys)$/i;

/** Whether a path (relative to its worktree or the project) must never be shared: credentials, git's and Orchid's own state. */
export function secretFile(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts[0] === ".git" || parts[0] === ".orchid") return true;
  return credentialPath(rel) || SECRET_FILE.test(parts.at(-1) ?? "") || parts.slice(0, -1).some((p) => SECRET_FILE.test(p));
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
 * Read `file` once inside `roots` and check it may be shared. Returns its real path and bytes;
 * throws the refusal, or TooBigToCheck for a file over ARTIFACT_READ_MAX.
 */
export function readArtifact(file: string, roots: string[], rel: (real: string) => string): { real: string; bytes: Buffer } {
  const r = readInsideOnce(file, roots, ARTIFACT_READ_MAX, (n) => new TooBigToCheck(file, n), "Save the file inside the worktree you are working in.");
  const relative = rel(r.real);
  if (secretFile(relative)) throw new Error(`${relative} looks like it holds secrets (its name or folder), so it is not shared.`);
  const problem = artifactProblem(path.basename(r.real), r.bytes);
  if (problem) throw new Error(problem);
  return r;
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
export function shareArtifact(ledger: Ledger, orchidDir: string, roots: string[], rel: (real: string) => string, input: ShareInput, actor?: string): ArtifactPost {
  const note = input.note.replace(/\s+/g, " ").trim();
  if (!note) throw new Error("--note is needed: what to look at or try, and any limits, in a sentence or two.");
  let post: Omit<ArtifactPost, "preview" | "revision">;
  try {
    const { real, bytes } = readArtifact(input.file, roots, rel);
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
    const p = readArtifact(input.preview, roots, rel);
    const kept = keep(ledger, orchidDir, p.real, p.bytes);
    preview = { file: kept.file, name: kept.name, bytes: kept.bytes };
  }
  const revision = 1 + ledger.eventsSince(0, ARTIFACT_POSTED).filter((e) => e.payload.stream === input.stream && e.payload.name === post.name).length;
  const full: ArtifactPost = { ...post, preview, revision };
  ledger.logEvent(ARTIFACT_POSTED, { ...full }, actor);
  return full;
}

/** A gzip copy of `file` next to it, for an upload that is over the limit. */
export function gzipCopy(file: string): { file: string; bytes: number } {
  const out = `${file}.gz`;
  const data = gzipSync(readFileSync(file), { level: 9 });
  writeFileSync(out, data);
  return { file: out, bytes: data.length };
}

/** Formats that are compressed already: gzip would not shrink them. */
export const COMPRESSED = /\.(?:zip|gz|tgz|png|jpe?g|gif|webp|mp4|webm|mov|mp3|ogg|pdf|woff2?)$/i;
