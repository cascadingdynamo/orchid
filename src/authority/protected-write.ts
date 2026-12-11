import path from "node:path";
import { linkAt, removeName, replaceFile as replaceUnder, type FolderRefusal, type ReplacedLink } from "../fs/daemon-write.js";
import { toLf } from "../text/lines.js";

export type { ReplacedLink };

/**
 * The one writer for the files the daemon's watch guards whole or in part: Claude Code's
 * `.claude/settings*.json` and orchid.config.json. Orchid itself writes them (a skill turned off
 * from Discord, a plugin disabled after an approved retire, attribution, init, adopt); the watch
 * must not take those for forged. Each write is noted in this process's memory with the exact text
 * written, and the watch, running in the same process (the daemon), accepts a change whose text
 * it finds noted (and records it in the ledger as `authority.protected_written`). A write from any
 * other process (an agent's) leaves no note and is put back.
 *
 * Every write here goes through src/fs/daemon-write.ts, which never follows a link: the name is
 * replaced (a new file and a rename in its own folder), and a folder on the way down from the root
 * that is a link is refused (#333). Its doc comment says what race stays, since Node has no openat.
 */

/** Per file, the texts this process wrote and the watch has not yet seen, their line ends as LF: git may check a merged one out with CRLF. */
const notes = new Map<string, Set<string>>();

const key = (file: string) => path.resolve(file);

const shown = (root: string, p: string) => path.relative(root, p).split(path.sep).join("/");

/** A refusal that names the folder and the file under `root`, and what Orchid did not do to it. */
const refusalFor = (file: string, root: string, didNot: (file: string) => string): FolderRefusal => (folder, found) =>
  `${shown(root, folder)} is ${found === "link" ? "a link" : "a file where a folder belongs"}, so Orchid ${didNot(shown(root, file))}; check that folder`;

/** Note `text` as this process's own write to `file`: what the owner let a merge put there (src/streams/local-land.ts). */
export function noteProtectedWrite(file: string, text: string): void {
  const k = key(file);
  const mine = notes.get(k) ?? new Set<string>();
  mine.add(toLf(text));
  notes.set(k, mine);
}

/**
 * Write a guarded file under `root` (the project root), noting the write for the watch. The owner
 * started it (init, adopt, the wizard, attribution, a skill or plugin turned off), but agents may
 * have left a link at the name or on the way: the name is replaced, never written through (#333).
 * When it was a link, the owner is told once, here; the link's target is not touched.
 */
export function writeProtected(file: string, text: string, root: string): ReplacedLink | undefined {
  noteProtectedWrite(file, text);
  const replaced = replaceUnder(file, text, root, { refusal: refusalFor(file, root, (f) => `did not write ${f} through it`) });
  if (replaced) console.warn(`orchid: ${replacedLinkNotice(shown(root, file), replaced)}`);
  return replaced;
}

/** Whether this process wrote `text` to `file`; the file's notes are consumed when it did. */
export function takeProtectedWrite(file: string, text: string): boolean {
  const k = key(file);
  if (!notes.get(k)?.has(toLf(text))) return false;
  notes.delete(k);
  return true;
}

/**
 * Put `text` at `file` as a new file, in a folder Orchid owns (the saved copy of an agent's edit):
 * src/fs/daemon-write.ts's replaceFile with the file's own folder as the root, so only the name is
 * judged. Nothing is ever written into what was there.
 */
export function replaceFile(file: string, text: string): void {
  replaceUnder(file, text, path.dirname(path.resolve(file)));
}

/** What a name is as a link: the text of its link (not resolved), or null when it is not a symlink or is not there. Used to word a notice, never to find a place to write. */
export const linkTarget = linkAt;

/** The owner's notice for a link that was replaced, with `name` as the owner knows the file. */
export function replacedLinkNotice(name: string, r: ReplacedLink): string {
  return `${name} was a link to ${r.link}. Orchid replaced the link with a plain file holding your kept text and did not touch ${r.link}. Check that file: an agent may have changed it.`;
}

/**
 * Put the kept text back at a protected name. The daemon never writes through a symlink, whoever
 * made it: a link lets an agent aim the daemon's write, so the NAME is always replaced (a temporary
 * file and a rename in the name's own folder). A name that was a link comes out a plain file; the
 * returned `ReplacedLink` is for the owner's notice, and what the link pointed at is not touched.
 *
 * Each folder from `root` down to the name's own is looked at with lstat: if one is a symlink the
 * put-back is refused (a rename there could land outside the project). Nothing above `root` is
 * looked at.
 */
export function restoreFile(file: string, text: string, root: string): ReplacedLink | undefined {
  return replaceUnder(file, text, root, { refusal: refusalFor(file, root, (f) => `did not put ${f} back through it`) });
}

/** Remove a protected name that should not exist (a file an agent created), under the same folder check as `restoreFile`. A link is removed itself, never what it points at. */
export function removeProtected(file: string, root: string): void {
  removeName(file, root, { refusal: refusalFor(file, root, (f) => `did not touch ${f}`) });
}
