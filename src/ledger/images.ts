import { copyFileSync, mkdirSync, openSync, readSync, closeSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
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

/** Check that `file` is a PNG, JPEG, GIF or WebP image of at most 8 MB inside one of `roots`. Returns its real path and type. */
export function checkImage(file: string, roots: string[]): { real: string; type: string } {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    throw new Error(`No file at ${file}.`);
  }
  const allowed = roots.flatMap((r) => {
    try {
      return [realpathSync(r)];
    } catch {
      return [];
    }
  });
  if (!allowed.some((r) => within(real, r))) {
    throw new Error(`${file} is outside the project and its worktrees. Save the picture inside the worktree you are working in.`);
  }
  const st = statSync(real);
  if (!st.isFile()) throw new Error(`${file} is not a file.`);
  if (st.size > IMAGE_MAX_BYTES) throw new Error(`${file} is ${(st.size / 1048576).toFixed(1)} MB; the limit is ${IMAGE_MAX_BYTES / 1048576} MB. Crop or compress it.`);
  const head = Buffer.alloc(16);
  const fd = openSync(real, "r");
  try {
    readSync(fd, head, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  const sig = SIGNATURES.find((s) => s.test(head));
  if (!sig) throw new Error(`${file} is not a PNG, JPEG, GIF or WebP image.`);
  if (!sig.ext.includes(path.extname(real).toLowerCase())) throw new Error(`${file} is a ${sig.type} image but its name says otherwise; name it ${sig.ext[0]}.`);
  return { real, type: sig.type };
}

/** Copy a checked image into `.orchid/images` under the next image number, so it outlives the worktree. */
export function keepImage(ledger: Ledger, orchidDir: string, real: string): { id: number; name: string; file: string } {
  const id = Number(ledger.getSetting("images.next") ?? "1");
  ledger.setSetting("images.next", String(id + 1));
  const name = path.basename(real).replace(/[^\w.-]+/g, "_");
  const dir = path.join(orchidDir, "images");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}-${name}`);
  copyFileSync(real, file);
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
  const { real } = checkImage(file, roots);
  if (meta.question !== undefined) {
    const q = ledger.getQuestion(meta.question);
    if (!q) throw new Error(`No question #${meta.question}.`);
  }
  const { id, name, file: copy } = keepImage(ledger, orchidDir, real);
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
