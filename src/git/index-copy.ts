import { copyFileSync, lstatSync, utimesSync, writeFileSync } from "node:fs";

/**
 * Copies of a git index that keep git's racy-clean check working. Every copy of an index Orchid
 * hands to git (a snapshot index into its scratch git folder, a clone's index into its mirror) goes
 * through here; nothing else may write one.
 *
 * Git trusts an index entry whose stat data (size, mtime, ctime, inode) matches the file, except a
 * racily clean one: an entry whose mtime is not older than the index file's own mtime is compared by
 * content, because the file may have changed again in the same timestamp tick after git read it. A
 * plain copy takes the time it was made as its mtime, later than every entry, so a same-size edit
 * made in the second the original was written looked unchanged to git, and the backup kept the old
 * bytes (the v0.6.1 release CI failure of test/backup/snapshot.test.ts).
 *
 * The copy is given the source's mtime cut down to the whole second (git without USE_NSEC compares
 * seconds; an older stamp only makes more entries racy, which costs a content read and is never
 * wrong). The source is stamped before it is read: if it is rewritten in between, the copy holds the
 * newer bytes with the older stamp, again only more racy. A source that cannot be stamped gives the
 * copy 1 s after the epoch: every entry is checked by content. Never 0: git's racy check starts with
 * `istate->timestamp.sec &&`, so an index stamped 0 turns the check off and trusts every entry.
 */

/** The oldest stamp a copy gets: 1 s, since an index stamped 0 switches git's racy check off. */
export const OLDEST_INDEX_AGE = 1;

/** Whole seconds of `file`'s mtime, read without following a link; OLDEST_INDEX_AGE when it cannot be read. */
export function indexAge(file: string): number {
  try {
    return Number(lstatSync(file, { bigint: true }).mtimeNs / 1_000_000_000n);
  } catch {
    return OLDEST_INDEX_AGE;
  }
}

/** Give `copy` an mtime no newer than `ageSeconds` (from indexAge, taken before the source was read). */
export function keepIndexAge(copy: string, ageSeconds: number): void {
  const age = Math.max(OLDEST_INDEX_AGE, ageSeconds);
  utimesSync(copy, age, age);
}

/** Copy the index `from` to `to` (a plain file Orchid owns), keeping git's racy-clean check. */
export function copyIndex(from: string, to: string): void {
  const age = indexAge(from);
  copyFileSync(from, to);
  keepIndexAge(to, age);
}

/** Write index bytes read from `source` (its age taken with indexAge before the read) to `to`. */
export function writeIndexCopy(to: string, bytes: Uint8Array, ageSeconds: number): void {
  writeFileSync(to, bytes);
  keepIndexAge(to, ageSeconds);
}
