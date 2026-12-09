import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * The one way the daemon writes where an agent could have left a link (#333, #273; part of #317,
 * class 2): an agent's place, the protected files (.claude settings, orchid.config.json) and a
 * place's `.git/info/exclude`. A write that follows a link lets an agent aim the daemon's write at
 * any file the owner can write, so nothing here follows one:
 *
 * - The folders from `root` down to the file's own are walked with lstat (safeFolder): a missing
 *   one is made one level at a time, and a link or a file on the way is refused. `root` itself is
 *   the caller's (a place, the project root), never looked through.
 * - The text goes into a new temporary file beside the name, opened with O_CREAT | O_EXCL |
 *   O_NOFOLLOW, flushed, then renamed over the name. Nothing is written into what was there, so a
 *   symlink or a hard link at the name only loses its name, and what it pointed at is untouched.
 *   The link replaced is returned, for the owner's notice.
 *
 * The race that stays: Node has no openat or renameat, so each call looks the path up again, and
 * between the last check and the rename an agent's process could swap a folder for a link. The
 * folders are checked again right before the rename (lstat, then realpath inside `root`), which
 * narrows the window to the rename itself. The rename only moves the new file, made with
 * O_EXCL | O_NOFOLLOW, within the folder it was made in, so the worst a won race does is put the
 * daemon's text under its fixed name in the folder the link leads to. On Linux the sandbox ends a
 * session's processes with it, so none runs while Orchid writes a place; see the decision "The
 * daemon never acts through what agents control".
 *
 * test/fs/daemon-write-guard.test.ts keeps the daemon's writes into these places to this module.
 */

/** A link a write replaced with a plain file, for the owner's notice. */
export interface ReplacedLink {
  /** The link's text as stored (never resolved). */
  link: string;
}

/** How a refusal reads: what was found at `folder` (a link, or a file where a folder belongs). */
export type FolderRefusal = (folder: string, found: "link" | "file") => string;

const defaultRefusal: FolderRefusal = (folder, found) => (found === "link" ? `${folder} is a link; remove it.` : `${folder} is a file where a folder belongs; remove it.`);

/** For tests only: runs right before the rename, to swap a folder in between (the race above). */
export const raceHook: { beforeRename?: (file: string) => void } = {};

/** `dir` relative to `root`, or a refusal when it is not inside it. */
function inside(dir: string, root: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${dir} is not inside ${root}, so Orchid did not touch it`);
  return rel;
}

/**
 * Make sure every folder from `root` down to `dir` is a real folder, never a link: a missing one
 * is made (one level at a time, never recursively through what is there) unless `make` is false,
 * and a link or a file on the way is refused with `refusal`'s words.
 */
export function safeFolder(dir: string, root: string, o: { make?: boolean; refusal?: FolderRefusal } = {}): void {
  const refusal = o.refusal ?? defaultRefusal;
  let at = path.resolve(root);
  for (const part of inside(dir, root).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) {
      if (o.make === false) throw Object.assign(new Error(`${at} is not there`), { code: "ENOENT", path: at });
      // Not recursive: one level, which fails if anything (a link included) appeared there meanwhile.
      mkdirSync(at);
      continue;
    }
    if (st.isSymbolicLink()) throw new Error(refusal(at, "link"));
    if (!st.isDirectory()) throw new Error(refusal(at, "file"));
  }
}

/** What `file` is as a link: its text (not resolved), or null when it is not a symlink or not there. */
export function linkAt(file: string): string | null {
  try {
    return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null;
  } catch {
    return null;
  }
}

/** The folders from `root` to `dir` again, right before the rename: no link on the way, and the real path still inside `root`. */
function checkAgain(dir: string, root: string, refusal: FolderRefusal): void {
  safeFolder(dir, root, { make: false, refusal });
  const realRoot = realpathSync.native(root);
  const realDir = realpathSync.native(dir);
  const rel = path.relative(realRoot, realDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(refusal(dir, "link"));
}

/**
 * Put `content` at `file`, under `root`, as a new file (see above): never written through a link at
 * the name or in a folder on the way. The new file keeps the old one's permissions when the old one
 * was a plain file, else 0644. A folder at the name is refused (a rename cannot replace
 * one). `mode`, when given, is the new file's whatever was there. Returns the link it replaced, when the name was one.
 */
export function replaceFile(file: string, content: string | Uint8Array, root: string, o: { mode?: number; refusal?: FolderRefusal } = {}): ReplacedLink | undefined {
  const refusal = o.refusal ?? defaultRefusal;
  const dir = path.dirname(path.resolve(file));
  safeFolder(dir, root, { refusal });
  const there = lstatSync(file, { throwIfNoEntry: false });
  if (there?.isDirectory()) throw new Error(`${file} is a folder; remove it.`);
  const mode = o.mode ?? (there?.isFile() ? there.mode & 0o777 : 0o644);
  const link = linkAt(file);
  const tmp = path.join(dir, `.${path.basename(file)}.orchid-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
  try {
    try {
      // The mode given to open is cut by the umask: set it as it was.
      fchmodSync(fd, mode);
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    raceHook.beforeRename?.(file);
    checkAgain(dir, root, refusal);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return link === null ? undefined : { link };
}

/** Remove the name `file` under `root` (a link itself, never what it points at), with the same folder check as replaceFile. */
export function removeName(file: string, root: string, o: { refusal?: FolderRefusal } = {}): void {
  safeFolder(path.dirname(path.resolve(file)), root, { make: false, refusal: o.refusal });
  rmSync(file, { force: true });
}
