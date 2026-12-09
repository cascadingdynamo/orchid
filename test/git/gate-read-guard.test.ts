import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#317, a hardening flag changes what a comparison means): Orchid's `git diff` runs with
 * `--ignore-submodules=all` (NO_PROGRAMS in src/git/safe.ts), so it leaves a submodule link out of
 * a listing and `git diff --quiet` calls a tree plus a gitlink at `.claude` equal. Code that decides
 * (a release takeover, a hold, a gate, a landing) compares tree entries instead: sameTree,
 * changedFiles or blobAt in src/git/gate-read.ts, or `diff-tree`. Porcelain `diff` here only in a
 * reader listed below, by name, with why it decides nothing.
 */
const ROOT = path.resolve(__dirname, "../..");
const DECIDERS = ["src/release", "src/streams/land.ts", "src/streams/pre-merge.ts", "src/git/gate-read.ts"];
/** `<file>` -> why its porcelain diff decides nothing. None so far. */
const ADVISORY: Record<string, string> = {};

const files = (rel: string): string[] => {
  const full = path.join(ROOT, rel);
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((n) => files(path.posix.join(rel, n)));
};

/** A git argument `"diff"` (or 'diff', `diff`), not `diff-tree` and not in a comment line. */
const PORCELAIN_DIFF = /["'`]diff["'`]/;
export const porcelainDiffs = (text: string): string[] =>
  text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && PORCELAIN_DIFF.test(l))
    .map((l) => l.trim());

describe("decisions compare tree entries, never Orchid's porcelain git diff (#317)", () => {
  it("knows a porcelain diff when it sees one", () => {
    expect(porcelainDiffs(`run(shell, root, ["diff", "--quiet", a, b]);`)).toHaveLength(1);
    expect(porcelainDiffs(`gitOut(root, ["--literal-pathspecs", 'diff', a]);`)).toHaveLength(1);
    expect(porcelainDiffs(`run(root, ["diff-tree", "-r", a, b]);`)).toEqual([]);
    expect(porcelainDiffs(`  // git diff --quiet would call these equal: "diff"`)).toEqual([]);
  });

  it("runs no porcelain diff in release, landing, pre-merge or the gate reader", () => {
    const found = DECIDERS.flatMap(files)
      .filter((f) => f.endsWith(".ts") && !(f in ADVISORY))
      .flatMap((f) => porcelainDiffs(readFileSync(path.join(ROOT, f), "utf8")).map((l) => `${f}: ${l}`));
    expect(found).toEqual([]);
  });
});
