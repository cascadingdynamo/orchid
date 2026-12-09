import { fstatSync, lstatSync, statSync, type BigIntStats } from "node:fs";

/**
 * The one place Orchid reads which file a name or descriptor is: device and inode, always from a
 * bigint stat. A plain stat's `ino` is a JavaScript number, exact only up to 2^53, and an NTFS file
 * id keeps a sequence number in its top 16 bits, so on Windows most ids are past it (108649341010619980
 * on a CI runner) and two different files can read as the same number. Every comparison and stamp
 * of a file's identity goes through here (a guard test refuses `.ino` anywhere else, #317 class 4).
 *
 * An inode of 0 means the file system gave none (some network and FAT-family drives): such a file
 * has no known identity, so it is never "the same file" as anything.
 */

/** A file's identity as text (`<dev>:<ino>`), or undefined when the file system reports no inode. */
export function identityOf(st: BigIntStats): string | undefined {
  return st.ino === 0n ? undefined : `${st.dev}:${st.ino}`;
}

/** The identity of the file at `file`, following links (`lstat: true` to look at a link itself). Throws as stat does. */
export function fileIdentity(file: string, o: { lstat?: boolean } = {}): string | undefined {
  return identityOf(o.lstat ? lstatSync(file, { bigint: true }) : statSync(file, { bigint: true }));
}

/** The identity of the file open as `fd`. */
export function fdIdentity(fd: number): string | undefined {
  return identityOf(fstatSync(fd, { bigint: true }));
}

/** True only when both identities are known and equal: an unknown one is never the same file. */
export function sameIdentity(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && a === b;
}

/** Whether `a` and `b` name the same file (links followed). False when either has no known identity or is missing. */
export function sameFile(a: string, b: string): boolean {
  try {
    return sameIdentity(fileIdentity(a), fileIdentity(b));
  } catch {
    return false;
  }
}

/** The inode for a stamp, as exact text ("0" when the file system gives none; the stamp's other parts still count). */
export function inodeText(st: BigIntStats): string {
  return st.ino.toString();
}
