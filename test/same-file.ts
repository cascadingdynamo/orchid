import type { BigIntStats } from "node:fs";
import { expect } from "vitest";
import { fileIdentity, identityOf } from "../src/fs/identity.js";

/**
 * File-identity checks for tests that can't pass without checking anything (#344, #317 class 4).
 *
 * src/fs/identity.ts gives `undefined` for a file system that reports no inode (some network and
 * FAT-family drives). A test that compared `fileIdentity(file)` before and after then compared
 * `undefined` with `undefined` and passed, kept file or replaced; one that expected two files to
 * differ passed for the same reason. These fail instead, naming the file, so a host without file
 * ids shows up as a failure to look at rather than a green run. test/env/host-neutral.test.ts
 * refuses the raw identity functions anywhere else in test/.
 */

/** The identity of `file` (links followed; `lstat` for a link itself), failing the test when the file system gives none. */
export function knownIdentity(file: string, o: { lstat?: boolean } = {}): string {
  return known(fileIdentity(file, o), file);
}

/** The identity in `st` (a bigint stat of `what`), failing the test when the file system gives none. */
export function knownIdentityOf(st: BigIntStats, what: string): string {
  return known(identityOf(st), what);
}

/** `file` is still the file whose identity was `before` (from knownIdentity): kept, not replaced. */
export function expectSameFile(before: string, file: string, o: { lstat?: boolean } = {}): void {
  expect(knownIdentity(file, o), `${file} was replaced by another file`).toBe(before);
}

/** `a` and `b` are two different files, each with a known identity (links followed). */
export function expectDifferentFiles(a: string, b: string): void {
  expect(knownIdentity(a), `${a} and ${b} are the same file`).not.toBe(knownIdentity(b));
}

function known(id: string | undefined, what: string): string {
  if (id === undefined) throw new Error(`The file system reports no inode for ${what}, so this test can't tell a kept file from a replaced one. Run it on a file system with file ids (ext4, APFS, NTFS).`);
  return id;
}
