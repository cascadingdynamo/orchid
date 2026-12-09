import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The one writer for the files the daemon's watch guards whole or in part: Claude Code's
 * `.claude/settings*.json` and orchid.config.json. Orchid itself writes them (a skill turned off
 * from Discord, a plugin disabled after an approved retire, attribution, init, adopt); the watch
 * must not take those for forged. Each write is noted in this process's memory with the exact text
 * written, and the watch, running in the same process (the daemon), accepts a change whose text
 * it finds noted (and records it in the ledger as `authority.protected_written`). A write from any
 * other process (an agent's) leaves no note and is put back.
 */

/** Per file, the texts this process wrote and the watch has not yet seen. */
const notes = new Map<string, Set<string>>();

const key = (file: string) => path.resolve(file);

/** Write a guarded file, noting the write for the watch. */
export function writeProtected(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const k = key(file);
  const mine = notes.get(k) ?? new Set<string>();
  mine.add(text);
  notes.set(k, mine);
  writeFileSync(file, text);
}

/** Whether this process wrote `text` to `file`; the file's notes are consumed when it did. */
export function takeProtectedWrite(file: string, text: string): boolean {
  const k = key(file);
  if (!notes.get(k)?.has(text)) return false;
  notes.delete(k);
  return true;
}

/**
 * Put `text` at `file` as a new file: written to a temporary file in the same folder (O_EXCL, never
 * through a link), flushed to disk, then renamed over the name. Nothing is ever written into the
 * file that was there, so a symlink or a hard link put in its place (sharing its inode with a file
 * outside the project) only loses its name; what it pointed at is untouched. The new file keeps the
 * old one's permissions when the old one was a plain file, and is 0644 otherwise.
 */
export function replaceFile(file: string, text: string): void {
  const dir = path.dirname(file);
  let mode = 0o644;
  try {
    const st = lstatSync(file);
    if (st.isFile()) mode = st.mode & 0o777;
  } catch {
    // No file there yet: a new one.
  }
  const tmp = path.join(dir, `.${path.basename(file)}.orchid-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
  try {
    try {
      // The mode given to open is cut by the umask: set it as it was.
      fchmodSync(fd, mode);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** What a name is as a link: the text of its link (not resolved), or null when it is not a symlink or is not there. Used to word a notice, never to find a place to write. */
export function linkTarget(file: string): string | null {
  try {
    return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null;
  } catch {
    return null;
  }
}

/** A link a put-back replaced with a plain file, for the owner's notice. */
export interface ReplacedLink {
  /** The link's text as stored. */
  link: string;
}

/** The owner's notice for a link that was replaced, with `name` as the owner knows the file. */
export function replacedLinkNotice(name: string, r: ReplacedLink): string {
  return `${name} was a link to ${r.link}. Orchid replaced the link with a plain file holding your kept text and did not touch ${r.link}. Check that file: an agent may have changed it.`;
}

/**
 * Put the kept text back at a protected name. The daemon never writes through a symlink, whoever
 * made it: a link lets an agent aim the daemon's write, so the NAME is always replaced, as
 * `replaceFile` does (a temporary file and a rename in the name's own folder). A name that was a
 * link comes out a plain file; the returned `ReplacedLink` is for the owner's notice, and what
 * the link pointed at is not touched.
 *
 * The name's folder is looked at first, each component under `root` with lstat: if one is a
 * symlink the put-back is refused (a rename there could land outside the project). Nothing above
 * `root` is looked at.
 */
export function restoreFile(file: string, text: string, root: string): ReplacedLink | undefined {
  checkFolder(file, root);
  const link = linkTarget(file);
  replaceFile(file, text);
  return link === null ? undefined : { link };
}

/** Remove a protected name that should not exist (a file an agent created), under the same folder check as `restoreFile`. A link is removed itself, never what it points at. */
export function removeProtected(file: string, root: string): void {
  checkFolder(file, root);
  rmSync(file, { force: true });
}

/** Refuse unless every folder from `root` down to the name's own is a real folder, not a link. */
function checkFolder(file: string, root: string): void {
  const rel = path.relative(path.resolve(root), path.dirname(path.resolve(file)));
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${file} is not inside ${root}, so Orchid did not touch it`);
  let at = path.resolve(root);
  for (const part of rel.split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    if (lstatSync(at).isSymbolicLink()) throw new Error(`${path.relative(root, at)} is a link, so Orchid did not put ${path.relative(root, file).split(path.sep).join("/")} back through it; check that folder`);
  }
}
