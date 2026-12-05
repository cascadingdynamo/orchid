import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

describe("the committed CLI entry", () => {
  // A git-checkout install runs package.json's bin straight from the checkout, so the file
  // must be committed executable. Every fast-forward rewrites it from git's stored mode.
  it("every package.json bin is committed with the executable bit", () => {
    const bins = Object.values(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).bin as Record<string, string>);
    for (const bin of bins) {
      const mode = execFileSync("git", ["ls-files", "-s", "--", bin], { cwd: root, encoding: "utf8" }).slice(0, 6);
      expect(`${bin} ${mode}`).toBe(`${bin} 100755`);
    }
  });
});
