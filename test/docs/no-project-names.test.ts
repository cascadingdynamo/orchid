import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Orchid is for any project (owner, 2026-12-05), so its source, tests and docs name no other
 * project. dist/ is built from src/ and checked through it. The name is split so this file does
 * not match itself.
 */
const NAMES = [["kin", "etic"].join("")];

describe("no other project's name in the repository", () => {
  it("no tracked file outside dist/ mentions one", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((f) => f && !f.startsWith("dist/"));
    const hits: string[] = [];
    for (const f of files) {
      const lower = f.toLowerCase();
      let text: string;
      try {
        text = readFileSync(path.join(root, f), "utf8").toLowerCase();
      } catch {
        continue; // removed in the working tree
      }
      for (const name of NAMES) if (lower.includes(name) || text.includes(name)) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});
