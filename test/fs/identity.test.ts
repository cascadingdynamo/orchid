import { closeSync, linkSync, openSync, writeFileSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fdIdentity, fileIdentity, identityOf, sameFile, sameIdentity } from "../../src/fs/identity.js";
import { tempDir } from "../helpers.js";

const stat = (dev: bigint, ino: bigint) => ({ dev, ino }) as BigIntStats;

describe("a file's identity (#317 class 4)", () => {
  it("tells apart inodes a number cannot, as NTFS file ids past 2^53 are", () => {
    // The two ids from the red Windows run read as one number: 108649341010619980.
    const a = 108649341010619980n;
    expect(Number(a)).toBe(Number(a + 1n));
    expect(sameIdentity(identityOf(stat(7n, a)), identityOf(stat(7n, a + 1n)))).toBe(false);
    expect(sameIdentity(identityOf(stat(7n, a)), identityOf(stat(7n, a)))).toBe(true);
    expect(sameIdentity(identityOf(stat(7n, a)), identityOf(stat(8n, a)))).toBe(false);
  });

  it("never calls two files the same when the file system gives no inode", () => {
    expect(identityOf(stat(7n, 0n))).toBeUndefined();
    expect(sameIdentity(identityOf(stat(7n, 0n)), identityOf(stat(7n, 0n)))).toBe(false);
  });

  it("knows a hard link for the same file, a copy for another, and an open file for the name it was opened by", () => {
    const dir = tempDir();
    const a = path.join(dir, "a");
    writeFileSync(a, "a");
    writeFileSync(path.join(dir, "b"), "a");
    linkSync(a, path.join(dir, "c"));
    expect(sameFile(a, path.join(dir, "c"))).toBe(true);
    expect(sameFile(a, path.join(dir, "b"))).toBe(false);
    expect(sameFile(a, path.join(dir, "missing"))).toBe(false);
    const fd = openSync(a, "r");
    try {
      expect(sameIdentity(fileIdentity(a), fdIdentity(fd))).toBe(true);
    } finally {
      closeSync(fd);
    }
  });
});
