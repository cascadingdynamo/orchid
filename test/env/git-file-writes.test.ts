import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));

/** writeFileSync whose path is a `.git` file (`path.join(..., ".git")`). */
const RAW = /writeFileSync\(\s*path\.join\((?:[^()]|\([^()]*\))*?["']\.git["']\)/;

describe("tests write a .git file only through writeGitFile (#317 class 4)", () => {
  // Git for Windows makes a .git it creates hidden, and replacing a hidden file is EPERM there.
  it("knows a raw write of a .git file when it sees one", () => {
    expect(RAW.test(`writeFileSync(path.join(wt, ".git"), "gitdir: x\\n");`)).toBe(true);
    expect(RAW.test(`writeFileSync(path.join(path.dirname(a), "b", ".git"), t);`)).toBe(true);
    expect(RAW.test(`writeFileSync(path.join(repo, ".git", "worktrees", "aa", "gitdir"), t);`)).toBe(false);
    expect(RAW.test(`writeGitFile(path.join(wt, ".git"), t);`)).toBe(false);
  });

  it("finds none in test/", () => {
    const found = files(path.join(ROOT, "test"))
      .filter((f) => !f.endsWith(path.join("env", "git-file-writes.test.ts")))
      .flatMap((f) => readFileSync(f, "utf8").split("\n").map((l, i) => [f, i, l] as const))
      .filter(([, , l]) => RAW.test(l))
      .map(([f, i, l]) => `${path.relative(ROOT, f)}:${i + 1}: ${l.trim()}`);
    expect(found).toEqual([]);
  });
});
