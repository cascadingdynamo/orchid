import { protectedUnder, shellWriteProblem } from "../../src/authority/paths.js";
import { DEFAULT_OWNER_FILES } from "../../src/authority/owner-files.js";
import { describe, expect, it, vi } from "vitest";
import { protectedFilesChanged } from "../../src/streams/land.js";
import { REFETCH } from "../../src/streams/pre-merge.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
/**
 * The host's own platform, for Orchid's git while a test fakes another (onPlatform below): the
 * fake is for how Orchid judges names, and git still runs on this host, where a Windows-only rule
 * (a cwd must be a drive path, #283) would refuse every POSIX folder.
 */
const realPlatform = vi.hoisted(() => Object.getOwnPropertyDescriptor(process, "platform")!);
vi.mock("../../src/git/daemon-git.js", async (actual) => {
  const real = await actual<typeof import("../../src/git/daemon-git.js")>();
  const onHost = <T,>(run: () => T): T => {
    const faked = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", realPlatform);
    try {
      return run();
    } finally {
      Object.defineProperty(process, "platform", faked);
    }
  };
  // gate-read reads through runGit (#364): it runs on the host too.
  return { ...real, execGit: ((...a: Parameters<typeof real.execGit>) => onHost(() => real.execGit(...a))) as typeof real.execGit, runGit: ((...a: Parameters<typeof real.runGit>) => onHost(() => real.runGit(...a))) as typeof real.runGit };
});
import { commitTree, tempRepo, treeNames, type TreeEntry } from "../helpers.js";

/**
 * Protected files on a branch, by exact name: as git writes them, and as every OS a checkout may
 * land on reads them (#308). Branches are built with plumbing (test/helpers-tree.test.ts).
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("protected files on a branch", () => {
  describe("reads only the protected paths a branch changes, and reads their names as git writes them (#308)", () => {
    // Branches are built with plumbing, so every name lands exactly as written on every host (#317).
    const branchFrom = (files: (base: string) => Record<string, TreeEntry>) => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n" }, { message: "docs: roadmap" });
      return { repo, base, head: commitTree(repo, files(base), { parent: base, ref: "refs/heads/b", message: "change" }) };
    };

    it("lets an unprotected submodule bump through", () => {
      const { repo, base, head } = branchFrom((b) => ({ "vendor/lib": { gitlink: b } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("lets an unprotected file over 64 MB through", () => {
      const { repo, base, head } = branchFrom(() => ({ "assets.bin": Buffer.alloc(65 * 1024 * 1024, 1) }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("holds a submodule link put at ROADMAP.md, saying it is no longer a regular file", () => {
      const { repo, base, head } = branchFrom((b) => ({ "ROADMAP.md": { gitlink: b } }));
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBeUndefined();
      expect(found.files).toEqual([{ path: "ROADMAP.md", why: "ROADMAP.md is no longer a regular file: on the branch it is a submodule link." }]);
      expect(found.digest).not.toBe("");
    });

    it("holds a symlink put at a protected file the base doesn't have", () => {
      const { repo, base, head } = branchFrom(() => ({ ".claude/settings.json": { symlink: "" } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files).toEqual([{ path: ".claude/settings.json", why: ".claude/settings.json is not a regular file: on the branch it is a symlink." }]);
    });

    it("says a protected file over 64 MB is too big to read, with advice that is not a fetch", () => {
      const { repo, base, head } = branchFrom(() => ({ "ROADMAP.md": Buffer.alloc(65 * 1024 * 1024, 0x61) }));
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBe(`ROADMAP.md at ${head.slice(0, 7)} is larger than Orchid reads (64 MB)`);
      expect(found.fix).not.toBe(REFETCH);
    });

    it("says the base's copy of a protected file over 64 MB is the base's to shrink, not the branch's", () => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": Buffer.alloc(65 * 1024 * 1024, 0x61) }, { message: "docs: big roadmap" });
      const head = commitTree(repo, { "ROADMAP.md": "small\n" }, { ref: "refs/heads/b", message: "docs: small roadmap" });
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBe(`ROADMAP.md at ${base.slice(0, 7)} is larger than Orchid reads (64 MB)`);
      expect(found.fix).toMatch(/on the base/);
      expect(found.fix).toMatch(/orchid stream merge/);
      expect(found.fix).not.toMatch(/out of the branch/);
    });

    for (const file of ["é/.claude/settings.json", 'a"b/.claude/settings.json', ".orchid/supervisoré/x.json"]) {
      it(`holds ${file}, whose name git would quote`, () => {
        const { repo, base, head } = branchFrom(() => ({ [file]: "{}" }));
        expect(treeNames(repo, head)).toContain(file);
        expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files.map((f) => f.path)).toEqual([file]);
      });
    }

    it("digests every protected file it names, so a file named like a pathspec can't drop out of the digest", () => {
      const a = branchFrom(() => ({ ".claude/settings.json": '{"a":1}' }));
      const b = branchFrom(() => ({ ".claude/settings.json": '{"a":1}', ":(exclude)z/.claude/settings.json": '{"evil":1}' }));
      const da = protectedFilesChanged(a.repo, DEFAULT_CONFIG, a.head, a.base);
      const db = protectedFilesChanged(b.repo, DEFAULT_CONFIG, b.head, b.base);
      expect(db.files.map((f) => f.path).sort()).toEqual([".claude/settings.json", ":(exclude)z/.claude/settings.json"]);
      expect(db.digest).not.toBe(da.digest);
    });
  });

  describe("judges a branch's names as every OS a checkout may land on reads them (#308 round 3)", () => {
    const ROAD = (p: string) => `# Roadmap\n\n<!-- orchid:purpose -->\n${p}\n<!-- /orchid:purpose -->\n`;
    // Built with plumbing: on macOS and Windows a checkout folds roadmap.md into ROADMAP.md and
    // Windows can't create a trailing dot or space, so a work tree can't hold these names (#317).
    const branch = (files: (base: string) => Record<string, TreeEntry>) => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": ROAD("Owner purpose."), "orchid.config.json": JSON.stringify({ gates: { a: 1 } }) }, { message: "init" });
      return { repo, base, head: commitTree(repo, files(base), { parent: base, ref: "refs/heads/b", message: "change" }) };
    };
    const onPlatform = <T,>(os: NodeJS.Platform, run: () => T): T => {
      const was = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...was, value: os });
      try {
        return run();
      } finally {
        Object.defineProperty(process, "platform", was);
      }
    };
    const names: [string, string][] = [
      ["roadmap.md", ROAD("Agent.")],
      [".Claude/Settings.json", "{}"],
      [".claude/settings.json.", "{}"],
      [".claude/settings.json ", "{}"],
      ["ROADMAP.md.", ROAD("Agent.")],
      [".claude./settings.json", "{}"],
      [".claude/settings.json:x", "{}"],
      ["ORCHID.CONFIG.JSON", "{}"],
      ["Roadmap.md", ROAD("Owner purpose.")],
    ];
    for (const os of ["linux", "darwin", "win32"] as const) {
      for (const [name, text] of names) {
        it(`holds ${JSON.stringify(name)} on ${os}`, () => {
          const { repo, base, head } = branch(() => ({ [name]: text }));
          expect(treeNames(repo, head)).toContain(name);
          expect(onPlatform(os, () => protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).files.map((f) => f.path)).toEqual([name]);
        });
      }
    }

    it("keeps the edit rule host-based: on Linux an agent may write roadmap.md and a name ending in a dot", () => {
      const scope = { kind: "orchestrator" as const, root: "/p" };
      expect(onPlatform("linux", () => shellWriteProblem("roadmap.md", scope))).toBeUndefined();
      expect(onPlatform("linux", () => shellWriteProblem(".claude/settings.json.", scope))).toBeUndefined();
      expect(onPlatform("linux", () => shellWriteProblem(".claude/settings.json", scope))).toBeDefined();
    });

    for (const [at, to, why] of [
      [".claude", "x", ".claude is a symlink on the branch, so .claude/settings.json could be anything."],
      [".orchid", "x", ".orchid is a symlink on the branch, so .orchid/orchid.db could be anything."],
      [".Claude", "x", ".Claude is a symlink on the branch, so .Claude/settings.json could be anything."],
      [".config/git", "../cfg", ".config/git is a symlink on the branch, so .config/git/config could be anything."],
    ] as const) {
      it(`holds a symlink at ${at}, an ancestor of a protected path`, () => {
        const { repo, base, head } = branch(() => ({ "x/settings.json": '{"permissions":{"allow":["Bash(*)"]}}', [at]: { symlink: to } }));
        const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
        expect(found.problem).toBeUndefined();
        expect(found.files).toEqual([{ path: at, why }]);
        expect(found.digest).not.toBe("");
      });
    }

    it("holds a gitlink at .claude", () => {
      const { repo, base, head } = branch((b) => ({ ".claude": { gitlink: b } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files).toEqual([{ path: ".claude", why: ".claude is a submodule link on the branch, so .claude/settings.json could be anything." }]);
    });

    // After #283's `--ignore-submodules=all` on Orchid's `git diff`: the hold still sees the link, and
    // its digest names the commit linked, so a yes to one target never covers another.
    it("digests which commit a gitlink at .claude names", () => {
      const { repo, base, head } = branch((b) => ({ ".claude": { gitlink: b } }));
      const other = commitTree(repo, { ".claude": { gitlink: head } }, { parent: base, ref: "refs/heads/c", message: "other" });
      const one = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      const two = protectedFilesChanged(repo, DEFAULT_CONFIG, other, base);
      expect([one.files.length, two.files.length]).toEqual([1, 1]);
      expect(one.stat).toContain(".claude");
      expect(one.digest).not.toBe(two.digest);
    });

    it("lets a symlink elsewhere through", () => {
      const { repo, base, head } = branch(() => ({ "docs/x": { symlink: "y" } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("names which protected paths could lie under a path, in the widest fold", () => {
      expect(protectedUnder(".claude", DEFAULT_OWNER_FILES)).toBe(".claude/settings.json");
      expect(protectedUnder(".CLAUDE.", DEFAULT_OWNER_FILES)).toBe(".CLAUDE./settings.json");
      expect(protectedUnder(".config", DEFAULT_OWNER_FILES)).toBe(".config/git/config");
      expect(protectedUnder("a/.git", DEFAULT_OWNER_FILES)).toBeDefined();
      expect(protectedUnder("docs/x", DEFAULT_OWNER_FILES)).toBeUndefined();
      expect(protectedUnder(".orchid/plans", DEFAULT_OWNER_FILES)).toBeUndefined();
    });
  });
});
