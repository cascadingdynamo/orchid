import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { checkDocs, type DocArea } from "../../src/docs/docs.js";
import { git, tempRepo } from "../helpers.js";

let gits = 0;
vi.mock("../../src/git/daemon-git.js", async (original) => {
  const real = await original<typeof import("../../src/git/daemon-git.js")>();
  return { ...real, runGit: (...a: Parameters<typeof real.runGit>) => (gits++, real.runGit(...a)) };
});

/** A checkout with `n` docs, each with its own area, on a branch that changes none of them. */
function checkWith(n: number): number {
  const repo = tempRepo();
  mkdirSync(path.join(repo, "docs"));
  mkdirSync(path.join(repo, "src"));
  const map: DocArea[] = [];
  for (let i = 0; i < n; i++) {
    writeFileSync(path.join(repo, `docs/d${i}.md`), `---\ndescription: Doc ${i}.\n---\n# Doc ${i}\n`);
    writeFileSync(path.join(repo, `src/c${i}.ts`), "export {};\n");
    map.push({ name: `a${i}`, code: [`src/c${i}.ts`], docs: [`docs/d${i}.md`] });
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "docs: all");
  git(repo, "checkout", "-q", "-b", "feat/x");
  gits = 0;
  checkDocs(repo, { ...DEFAULT_CONFIG.docs, map }, { base: "main" });
  return gits;
}

describe("the cost of the docs check", () => {
  // Every git starts in a sandbox of its own: one per doc or area took the check to 10 s and more.
  it("runs as many gits for twenty docs and areas as for two", () => {
    const two = checkWith(2);
    expect(two).toBeGreaterThan(0);
    expect(checkWith(20)).toBe(two);
  });
});
