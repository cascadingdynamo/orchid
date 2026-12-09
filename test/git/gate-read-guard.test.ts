import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#317, a hardening flag changes what a comparison means): Orchid's `git diff`, `git show`
 * of a commit and `git log -p` run with `--ignore-submodules=all` (NO_PROGRAMS in src/git/safe.ts),
 * so they leave a submodule link out of a listing and `git diff --quiet` calls a tree plus a
 * gitlink at `.claude` equal. Code that decides (a release takeover, a hold, a gate, a landing, the
 * blind reviewer's file list) compares tree entries instead: sameTree, changedFiles or blobAt in
 * src/git/gate-read.ts, or `diff-tree`. A porcelain reader anywhere else in src is listed below,
 * by name, with why it decides nothing (#341): a new one fails until someone looks at it.
 */
const ROOT = path.resolve(__dirname, "../..");
const DECIDERS = ["src/release", "src/streams/land.ts", "src/streams/pre-merge.ts", "src/streams/blind-review.ts", "src/git/gate-read.ts"];
/** `<file>` -> why its porcelain reads decide nothing. */
const ADVISORY: Record<string, string> = {
  "src/streams/rework.ts": "measures how much of a commit later work rewrote, a number in reports",
  "src/bugs/bugs.ts": "lists the files a branch changes as context for a bug report",
  "src/checks/checks.ts": "the lines a branch adds, for the pattern rules' quality findings",
  "src/docs/docs.ts": "advice that code changed without its docs, and a doc's earlier text",
  "src/ledger/spec.ts": "the test files a branch adds, named in a spec's evidence",
  "src/maintenance/ratchet.ts": "code-health ratchets: files a branch adds or changes, and a saved baseline",
  "src/maintenance/diff.ts": "code-health metrics on the lines a branch adds",
  "src/update/update.ts": "Orchid's own checkout's update notes; no agent writes that repository",
  "src/identity/identity.ts": "identity findings: new files and design tokens, shown to the owner",
};
/** Files that name these subcommands without running them: readers of agents' words, CLI command names, and the hardening itself. */
const NOT_READERS = new Set(["src/authority/git-line.ts", "src/authority/bash.ts", "src/supervisor/restricted.ts", "src/git/daemon-git.ts", "src/cli/app.ts", "src/cli/direction.ts"]);

const files = (rel: string): string[] => {
  const full = path.join(ROOT, rel);
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((n) => files(path.posix.join(rel, n)));
};

/** A git argument `"diff"`, a `"show"` that is not of a blob (`rev:path`), or `"log"` with `-p`/`--patch` on the line; not `diff-tree`, not in a comment line. */
const PORCELAIN = /["'`](diff)["'`]|["'`]show["'`](?!\s*,\s*`[^`]*:)|["'`]log["'`].*["'`](-p|--patch)["'`]/;
export const porcelainDiffs = (text: string): string[] =>
  text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && PORCELAIN.test(l))
    .map((l) => l.trim());

describe("decisions compare tree entries, never Orchid's porcelain git diff (#317)", () => {
  it("knows a porcelain read when it sees one", () => {
    expect(porcelainDiffs(`run(shell, root, ["diff", "--quiet", a, b]);`)).toHaveLength(1);
    expect(porcelainDiffs(`gitOut(root, ["--literal-pathspecs", 'diff', a]);`)).toHaveLength(1);
    expect(porcelainDiffs(`git(root, "show", head);`)).toHaveLength(1);
    expect(porcelainDiffs(`git(root, ["log", "-p", a]);`)).toHaveLength(1);
    expect(porcelainDiffs(`git(root, ["log", "--patch", a]);`)).toHaveLength(1);
    expect(porcelainDiffs(`run(root, ["diff-tree", "-r", a, b]);`)).toEqual([]);
    expect(porcelainDiffs(`git(root, "show", \`\${base}:\${doc}\`);`)).toEqual([]);
    expect(porcelainDiffs(`git(root, ["log", "--oneline", a]);`)).toEqual([]);
    expect(porcelainDiffs(`  // git diff --quiet would call these equal: "diff"`)).toEqual([]);
  });

  it("runs no porcelain diff, show or log -p in release, landing, pre-merge, the blind review or the gate reader", () => {
    const found = DECIDERS.flatMap(files)
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) => porcelainDiffs(readFileSync(path.join(ROOT, f), "utf8")).map((l) => `${f}: ${l}`));
    expect(found).toEqual([]);
  });

  it("runs one anywhere else in src only where it is listed with why it decides nothing (#341)", () => {
    const deciders = new Set(DECIDERS.flatMap(files));
    const found = files("src")
      .filter((f) => f.endsWith(".ts") && !deciders.has(f) && !NOT_READERS.has(f) && !(f in ADVISORY))
      .flatMap((f) => porcelainDiffs(readFileSync(path.join(ROOT, f), "utf8")).map((l) => `${f}: ${l}`));
    expect(found).toEqual([]);
    // A listed file that no longer reads that way is taken off the list.
    expect(Object.keys(ADVISORY).filter((f) => !porcelainDiffs(readFileSync(path.join(ROOT, f), "utf8")).length)).toEqual([]);
  });
});
