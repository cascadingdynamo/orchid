import { closeSync, constants, fstatSync, mkdirSync, openSync, readlinkSync, readSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fdIdentity, fileIdentity, sameIdentity } from "../fs/identity.js";
import type { Ledger } from "./ledger.js";

/**
 * Pictures from agents (Marc: "make it possible for an agent to pass a picture to discord"),
 * such as a UI screenshot. `orchid image` checks the file, copies it into `.orchid/images` so
 * it outlives the worktree, and logs `image.posted`; the Discord bot uploads it with a caption
 * Orchid formats, in the stream's thread, in #inbox next to a question, or in #orchestrator.
 */

export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const SIGNATURES: { type: string; ext: string[]; test: (b: Buffer) => boolean }[] = [
  { type: "png", ext: [".png"], test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "jpeg", ext: [".jpg", ".jpeg"], test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "gif", ext: [".gif"], test: (b) => b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a" },
  { type: "webp", ext: [".webp"], test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

export interface ImagePost {
  id: number;
  /** The copy under `.orchid/images`. */
  file: string;
  name: string;
  caption: string | null;
  stream: string | null;
  task: string | null;
  question: number | null;
  agent: string | null;
}

function within(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The path a file opened as `fd` really has. Linux names it in /proc; elsewhere the path is
 * resolved again and must be the very file that was opened (same device and inode), so a link
 * swapped in between is caught.
 */
function openedPath(fd: number, file: string): string {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    const real = realpathSync.native(file);
    // Compared exactly (bigint): on Windows a number inode loses digits, so another file could match.
    if (!sameIdentity(fileIdentity(real), fdIdentity(fd))) throw new Error(`${file} changed while Orchid read it.`);
    return real;
  }
}

/**
 * Open `file` once, check it is a regular file inside one of `roots` (after links are resolved, on
 * the opened file itself), and read at most `max` bytes of it. Everything is judged on the one
 * opened file and its bytes are returned, so swapping the file or a link in its path after the
 * check changes nothing (no second open). `tooBig` is the refusal for a file over `max`.
 * Shared by pictures (`orchid image`) and spike artifacts (`orchid share`, artifacts.ts).
 */
export function readInsideOnce(file: string, roots: string[], max: number, tooBig: (bytes: number) => Error, outside = "Save it inside the worktree you are working in."): { real: string; bytes: Buffer } {
  let fd: number;
  try {
    // Non-blocking, so a named pipe called x.png cannot hang the caller.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new Error(`No file at ${file}.`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a file.`);
    const real = openedPath(fd, file);
    const allowed = roots.flatMap((r) => {
      try {
        return [realpathSync.native(r)];
      } catch {
        return [];
      }
    });
    if (!allowed.some((r) => within(real, r))) throw new Error(`${file} is outside the project and its worktrees. ${outside}`);
    if (st.size > max) throw tooBig(st.size);
    // Room for what the file says it holds, plus one byte to notice it growing past the limit.
    const bytes = Buffer.alloc(Math.min(st.size, max) + 1);
    let size = 0;
    for (let n; size < bytes.length && (n = readSync(fd, bytes, size, bytes.length - size, null)) > 0; ) size += n;
    if (size > max) throw tooBig(size);
    // More than it said it held: it is being written now, so what was read is not the whole file.
    if (size > st.size) throw new Error(`${file} changed while Orchid read it.`);
    return { real, bytes: Buffer.from(bytes.subarray(0, size)) };
  } finally {
    closeSync(fd);
  }
}

/**
 * Read `file` once and check it is a PNG, JPEG, GIF or WebP image of at most 8 MB inside one of
 * `roots` (readInsideOnce).
 */
export function readImage(file: string, roots: string[]): { real: string; type: string; bytes: Buffer } {
  const tooBig = (n: number) => new Error(`${file} is ${(n / 1048576).toFixed(1)} MB; the limit is ${IMAGE_MAX_BYTES / 1048576} MB. Crop or compress it.`);
  const { real, bytes: data } = readInsideOnce(file, roots, IMAGE_MAX_BYTES, tooBig, "Save the picture inside the worktree you are working in.");
  const sig = SIGNATURES.find((x) => x.test(data));
  if (!sig) throw new Error(`${file} is not a PNG, JPEG, GIF or WebP image.`);
  if (!sig.ext.includes(path.extname(real).toLowerCase())) throw new Error(`${file} is a ${sig.type} image but its name says otherwise; name it ${sig.ext[0]}.`);
  return { real, type: sig.type, bytes: data };
}

/** Check that `file` is a PNG, JPEG, GIF or WebP image of at most 8 MB inside one of `roots`. Returns its real path and type. */
export function checkImage(file: string, roots: string[]): { real: string; type: string } {
  const { real, type } = readImage(file, roots);
  return { real, type };
}

/** Write an image's bytes into `.orchid/images` under the next image number, so it outlives the worktree. */
export function keepImage(ledger: Ledger, orchidDir: string, real: string, bytes: Buffer): { id: number; name: string; file: string } {
  const name = path.basename(real).replace(/[^\w.-]+/g, "_");
  const dir = path.join(orchidDir, "images");
  mkdirSync(dir, { recursive: true });
  // The number is taken before writing, so two processes never write the same file.
  const id = ledger.db.transaction(() => {
    const next = Number(ledger.getSetting("images.next") ?? "1");
    ledger.setSetting("images.next", String(next + 1));
    return next;
  }).immediate();
  const file = path.join(dir, `${id}-${name}`);
  writeFileSync(file, bytes);
  return { id, name, file };
}

/** Copy the image into `.orchid/images` and log it for the Discord bot. */
export function postImage(
  ledger: Ledger,
  orchidDir: string,
  roots: string[],
  file: string,
  meta: { caption?: string; stream?: string; task?: string; question?: number; agent?: string },
  actor?: string,
): ImagePost {
  const { real, bytes } = readImage(file, roots);
  if (meta.question !== undefined) {
    const q = ledger.getQuestion(meta.question);
    if (!q) throw new Error(`No question #${meta.question}.`);
  }
  const { id, name, file: copy } = keepImage(ledger, orchidDir, real, bytes);
  const post: ImagePost = {
    id,
    file: copy,
    name,
    caption: meta.caption?.trim().slice(0, 500) || null,
    stream: meta.stream ?? null,
    task: meta.task ?? null,
    question: meta.question ?? null,
    agent: meta.agent ?? null,
  };
  ledger.logEvent("image.posted", { ...post }, actor);
  return post;
}
