import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commitTree, git, tempRepo, treeNames } from "./helpers.js";

/**
 * Tests that judge exact names in a branch build the branch with `commitTree`, never by writing
 * files and `git add`: on macOS and Windows a work tree folds roadmap.md into ROADMAP.md, and
 * Windows can't hold a trailing dot or space, quotes, tabs or newlines, so the branch would never
 * hold the name under test (#317).
 */
const EXACT_NAME_BLOCKS: [file: string, title: string][] = [
  ["test/streams/merge-protected-names.test.ts", "reads only the protected paths a branch changes, and reads their names as git writes them (#308)"],
  ["test/streams/merge-protected-names.test.ts", "judges a branch's names as every OS a checkout may land on reads them (#308 round 3)"],
  ["test/git/gate-read.test.ts", "lists changed names as they are, not C-quoted: non-ASCII, quotes, tabs, newlines and pathspec magic"],
];

/** The body of the describe or it block titled `title`, up to its closing brace. */
function block(source: string, title: string): string {
  const at = source.search(new RegExp(`(describe|it)\\(${JSON.stringify(title).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  if (at < 0) throw new Error(`no block titled ${title}`);
  const open = source.indexOf("{", source.indexOf("=>", at));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(at, i + 1);
  }
  throw new Error(`block titled ${title} never closes`);
}

describe("branch trees with exact names (#317)", () => {
  for (const [file, title] of EXACT_NAME_BLOCKS) {
    it(`${file}: "${title}" builds its branches with commitTree, not files on disk`, () => {
      const body = block(readFileSync(file, "utf8"), title);
      expect(body).toMatch(/\b(commitTree|branchFrom|branch)\(/);
      expect(body).not.toMatch(/writeFileSync|mkdirSync|"add"|--cacheinfo/);
    });
  }

  it("keeps case twins, trailing dots and spaces, quotes, tabs, newlines, symlinks and gitlinks exactly, even where git folds case", () => {
    const repo = tempRepo();
    // What git sets on a macOS or Windows checkout; the helper must not fold names because of it.
    git(repo, "config", "core.ignorecase", "true");
    const base = commitTree(repo, { "ROADMAP.md": "# Roadmap\n", ".claude/settings.json": "{}" });
    const odd = ["roadmap.md", "Roadmap.md", ".Claude/Settings.json", ".claude/settings.json.", ".claude/settings.json ", 'a"b/x', "t\tab", "new\nline", ":(exclude)z"];
    const head = commitTree(repo, { ...Object.fromEntries(odd.map((n) => [n, "x"])), link: { symlink: "ROADMAP.md" }, sub: { gitlink: base }, "README.md": null, ".gitignore": null }, { ref: "refs/heads/b" });
    expect(treeNames(repo, head).sort()).toEqual([".claude/settings.json", "ROADMAP.md", ...odd, "link", "sub"].sort());
    const modes = git(repo, "ls-tree", head, "link", "sub");
    expect(modes).toMatch(/^120000 blob .*\tlink$/m);
    expect(modes).toMatch(/^160000 commit .*\tsub$/m);
    expect(git(repo, "rev-parse", "refs/heads/b")).toBe(head);
    expect(git(repo, "rev-parse", `${head}^`)).toBe(base);
    // Nothing was written to the work tree.
    expect(readdirSync(repo).sort()).toEqual([".git", ".gitignore", "README.md"]);
  });
});

describe("commitTree under the name protections Git for Windows and macOS turn on (#317)", () => {
  /** Run `fn` with git forced to protect NTFS and HFS names, as Git for Windows does by default. */
  function protectedHost<T>(fn: () => T): T {
    const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"];
    const was = keys.map((k) => process.env[k]);
    Object.assign(process.env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.protectNTFS", GIT_CONFIG_VALUE_0: "true", GIT_CONFIG_KEY_1: "core.protectHFS", GIT_CONFIG_VALUE_1: "true" });
    try {
      return fn();
    } finally {
      keys.forEach((k, i) => (was[i] === undefined ? delete process.env[k] : (process.env[k] = was[i])));
    }
  }

  it("keeps every name NTFS and HFS protection would refuse in the index", () => {
    const repo = tempRepo();
    const odd = [".claude./settings.json", ".claude/settings.json ", ".claude/settings.json.", ".claude/settings.json:x", "ROADMAP.md.", 'a"b/x.json', ".orchid/supervisoré/x.json", "x/.git./y", "GIT~1/y"];
    protectedHost(() => {
      const head = commitTree(repo, Object.fromEntries(odd.map((n) => [n, "x"])), { parent: null, ref: "refs/heads/b" });
      expect(treeNames(repo, head).sort()).toEqual([...odd].sort());
    });
  });

  it("throws, naming the path, when a requested name is not in the tree", () => {
    const repo = tempRepo();
    // Removing a name that was never there leaves nothing to remove: asking for null must not pass silently either way.
    expect(() => commitTree(repo, { "present.txt": "x", "never.txt": null }, { ref: "refs/heads/c" })).not.toThrow();
    expect(() => commitTree(repo, { "a/b": "x", a: "file" }, { ref: "refs/heads/d" })).toThrow(/did not keep these names.*"a\/b"/);
  });
});
