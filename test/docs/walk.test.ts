import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { blockingDocFindings, checkDocs, docsConfig } from "../../src/docs/docs.js";
import { checkWalk, pointsAt, walk, walkAreas } from "../../src/docs/walk.js";
import { git, tempDir, tempRepo } from "../helpers.js";

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}

const area = (name: string, extra: Record<string, unknown> = {}) => ({ name, code: [`src/${name}/**`], docs: [`docs/${name}.md`], doesNotHit: [], ...extra });

/**
 * CLAUDE.md → docs/guide.md → docs/more.md → docs/deep.md: "near" is 2 reads away (linked from
 * the guide), "code" is reached by a backticked code path in CLAUDE.md, "deep" is 4 reads away,
 * and "lost" no doc points at.
 */
function fixture() {
  const repo = tempRepo();
  write(repo, "CLAUDE.md", "# Project\n\nStart with [the guide](docs/guide.md). The loader is `src/code/load.ts`.\n");
  write(repo, "docs/guide.md", "# Guide\n\nSee [near](near.md) and [more](more.md).\n\n```\n[not followed](lost.md)\n```\n");
  write(repo, "docs/more.md", "# More\n\nGo on to `docs/deep.md`.\n");
  write(repo, "docs/deep.md", "# Deep\n\nThe [deep docs](deep-area.md#top).\n");
  write(repo, "docs/deep-area.md", "# Deep area\n");
  write(repo, "docs/near.md", "# Near\n");
  write(repo, "docs/lost.md", "# Lost\n");
  write(repo, "src/code/load.ts", "export const load = 1;\n");
  write(repo, "src/deep/index.ts", "export const d = 1;\n");
  write(
    repo,
    "docs/doc-map.json",
    JSON.stringify({ areas: [area("near"), area("code", { docs: ["docs/code.md"] }), area("deep", { docs: ["docs/deep-area.md"] }), area("lost")] }),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "docs");
  return repo;
}

describe("cold-agent walk (#101)", () => {
  it("counts the shortest chain of reads from CLAUDE.md to each area", () => {
    const walks = walkAreas(fixture(), docsConfig(undefined));
    const by = Object.fromEntries(walks.map((w) => [w.area, w.chain]));
    expect(by.near).toEqual(["CLAUDE.md", "docs/guide.md", "docs/near.md"]);
    expect(by.code).toEqual(["CLAUDE.md", "src/code/load.ts"]);
    expect(by.deep).toEqual(["CLAUDE.md", "docs/guide.md", "docs/more.md", "docs/deep.md", "docs/deep-area.md"]);
    // A link inside a fenced block is an example, not a link.
    expect(by.lost).toEqual([]);
  });

  it("warns on an area four or more reads deep, naming the area, its count and the path", () => {
    const repo = fixture();
    write(repo, "docs/more.md", "# More\n\nThe [deep docs](deep-area.md).\n");
    git(repo, "commit", "-qam", "shorter");
    const found = checkWalk(repo, docsConfig(undefined));
    const deep = found.find((f) => f.message.includes('"deep"'))!;
    expect(deep).toMatchObject({ advice: true, file: "docs/doc-map.json" });
    expect(deep.message).toContain("4 reads from CLAUDE.md");
    expect(deep.message).toContain("CLAUDE.md → docs/guide.md → docs/more.md → docs/deep-area.md");
    expect(found.some((f) => f.message.includes('"near"') || f.message.includes('"code"'))).toBe(false);
    expect(found.find((f) => f.message.includes('"lost"'))!.message).toContain("can't be reached from CLAUDE.md");
  });

  it("starts from README.md when there is no CLAUDE.md, and an area three reads in is fine", () => {
    const repo = tempRepo();
    write(repo, "README.md", "# App\n\n[Guide](docs/guide.md)\n");
    write(repo, "docs/guide.md", "# Guide\n\n[Topic](topic/a.md)\n");
    write(repo, "docs/topic/a.md", "# A\n");
    write(repo, "docs/doc-map.json", JSON.stringify({ areas: [area("a", { docs: ["docs/topic/a.md"] })] }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "docs");
    expect(walkAreas(repo, docsConfig(undefined))[0]!.chain).toEqual(["README.md", "docs/guide.md", "docs/topic/a.md"]);
    expect(checkWalk(repo, docsConfig(undefined))).toEqual([]);
  });

  it("is advice in docs check, never a failure", async () => {
    const repo = fixture();
    const found = checkDocs(repo, docsConfig(undefined), { base: "main" }).filter((f) => f.message.includes("reads from"));
    expect(found.length).toBeGreaterThan(0);
    expect(blockingDocFindings(found)).toEqual([]);
  });

  it("orchid docs walk reports every area's count and path", async () => {
    const out: string[] = [];
    const code = await runCli(["docs", "walk"], { cwd: fixture(), env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    const text = out.join("\n");
    expect(code).toBe(0);
    expect(text).toContain("near: 3 reads (CLAUDE.md → docs/guide.md → docs/near.md)");
    expect(text).toContain("code: 2 reads (CLAUDE.md → src/code/load.ts)");
    expect(text).toMatch(/deep: 5 reads .* over 3/);
    expect(text).toContain("lost: not reachable from CLAUDE.md");
  });

  describe("what it follows, and what it doesn't", () => {
    function repoWith(files: Record<string, string>, areas: unknown[] = []) {
      const repo = tempRepo();
      for (const [f, text] of Object.entries(files)) write(repo, f, text);
      write(repo, "docs/doc-map.json", JSON.stringify({ areas }));
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "docs");
      return repo;
    }

    it("never follows a symlink out of the repo", () => {
      const outside = tempDir();
      write(outside, "secret.md", "# Secret\n");
      const repo = repoWith({ "CLAUDE.md": "[out](docs/escape.md) and [in](docs/alias.md)\n", "docs/real.md": "# Real\n" });
      symlinkSync(path.join(outside, "secret.md"), path.join(repo, "docs/escape.md"));
      symlinkSync(path.join(repo, "docs/real.md"), path.join(repo, "docs/alias.md"));
      expect(pointsAt(repo, "CLAUDE.md")).toEqual(["docs/alias.md"]);
    });

    it("an entry file that is a symlink out of the repo is not read", () => {
      const outside = tempDir();
      write(outside, "CLAUDE.md", "[a](docs/a.md)\n");
      const repo = repoWith({ "docs/a.md": "# A\n" }, [area("a", { docs: ["docs/a.md"] })]);
      symlinkSync(path.join(outside, "CLAUDE.md"), path.join(repo, "CLAUDE.md"));
      const result = walk(repo, docsConfig(undefined));
      expect(result.entry).toBe("README.md");
      expect(result.walks[0]!.chain).toEqual([]);
    });

    it("stays in the repo for ../ links, and reads an absolute link from the repo's root", () => {
      const repo = repoWith({ "CLAUDE.md": "[up](../outside.md), `../../etc/hosts`, [abs](/docs/a.md), `/etc/hostname`\n", "docs/a.md": "# A\n" });
      write(path.dirname(repo), "outside.md", "# Outside\n");
      expect(pointsAt(repo, "CLAUDE.md")).toEqual(["docs/a.md"]);
    });

    it("ends on a cycle", () => {
      const repo = repoWith(
        { "CLAUDE.md": "[a](docs/a.md)\n", "docs/a.md": "[b](b.md)\n", "docs/b.md": "[a](a.md) [back](../CLAUDE.md) [c](c.md)\n", "docs/c.md": "# C\n" },
        [area("c", { docs: ["docs/c.md"] })],
      );
      expect(walkAreas(repo, docsConfig(undefined))[0]!.chain).toEqual(["CLAUDE.md", "docs/a.md", "docs/b.md", "docs/c.md"]);
    });

    it("a path in src/docs does not reach an area in src/doc", () => {
      const repo = repoWith({ "CLAUDE.md": "`src/docs/x.ts`\n", "src/docs/x.ts": "x\n", "src/doc/y.ts": "y\n" }, [area("doc", { code: ["src/doc/**"], docs: ["docs/doc.md"] })]);
      expect(walkAreas(repo, docsConfig(undefined))[0]!.chain).toEqual([]);
    });

    it("reads links with a query, percent-encoding (bad sequences too), a title, and names starting with ..", () => {
      const repo = repoWith({
        "CLAUDE.md": [
          "[q](docs/q.md?plain=1#top)",
          "[space](docs/with%20space.md)",
          "[bad](docs/100%zz.md)",
          '[titled](docs/titled.md "The title")',
          "[single](docs/single.md 'single')",
          "[dots](..foo.md)",
        ].join("\n"),
        "docs/q.md": "q\n",
        "docs/with space.md": "s\n",
        "docs/100%zz.md": "b\n",
        "docs/titled.md": "t\n",
        "docs/single.md": "t\n",
        "..foo.md": "d\n",
      });
      expect(pointsAt(repo, "CLAUDE.md")).toEqual(["docs/q.md", "docs/with space.md", "docs/100%zz.md", "docs/titled.md", "docs/single.md", "..foo.md"]);
    });

    it("skips files over 1 MB, and stops at the file cap with advice", () => {
      const repo = repoWith(
        { "CLAUDE.md": "[big](docs/big.md) [a](docs/a.md)\n", "docs/big.md": `[c](c.md)\n${"x".repeat(1024 * 1024)}\n`, "docs/a.md": "[b](b.md)\n", "docs/b.md": "# B\n", "docs/c.md": "# C\n" },
        [area("b", { docs: ["docs/b.md"] }), area("c", { docs: ["docs/c.md"] })],
      );
      const config = docsConfig(undefined);
      const by = Object.fromEntries(walkAreas(repo, config).map((w) => [w.area, w.chain]));
      expect(by.b).toEqual(["CLAUDE.md", "docs/a.md", "docs/b.md"]);
      expect(by.c).toEqual([]);
      const capped = walk(repo, config, { maxFiles: 2 });
      expect(capped.stopped).toBe(true);
      const advice = checkWalk(repo, config, { maxFiles: 2 });
      expect(advice.find((f) => f.message.includes("stopped after 2 files"))).toMatchObject({ advice: true });
      expect(walk(repo, config).stopped).toBe(false);
    });
  });
});
