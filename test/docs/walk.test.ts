import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { blockingDocFindings, checkDocs, docsConfig } from "../../src/docs/docs.js";
import { checkWalk, walkAreas } from "../../src/docs/walk.js";
import { git, tempRepo } from "../helpers.js";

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
    const found = checkDocs(repo, docsConfig(undefined)).filter((f) => f.message.includes("reads from"));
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
});
