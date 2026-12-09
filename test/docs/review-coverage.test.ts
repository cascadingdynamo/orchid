import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DocArea } from "../../src/docs/docs-config.js";
import { reviewGaps, SECURITY_CODE } from "../../src/docs/review-coverage.js";
import { ownsPath } from "../../src/streams/next.js";

/**
 * Security-review coverage (#340, part of #317). Code that feeds a security or authority decision
 * (SECURITY_CODE) is held for a blind review before merge only when an area of docs/doc-map.json
 * marked `"review": "before-merge"` owns it, and a file in no area is held by nothing. The map is
 * read from disk and src/ is walked, so a new file or a new area is checked without touching this test.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const areas = (JSON.parse(readFileSync(path.join(root, "docs/doc-map.json"), "utf8")) as { areas: DocArea[] }).areas;
const srcFiles = (readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
  .filter((d) => d.isFile())
  .map((d) => path.relative(root, path.join(d.parentPath, d.name)).split(path.sep).join("/"))
  .sort();

describe("security-review coverage of Orchid's own doc map", () => {
  it("walks src/", () => {
    expect(srcFiles.length).toBeGreaterThan(100);
    expect(srcFiles).toContain("src/shell/shell.ts");
  });

  it("puts every src/ file in some area", () => {
    expect(reviewGaps(areas, srcFiles).unmapped).toEqual([]);
  });

  it("holds every file that feeds a security decision in a before-merge area", () => {
    expect(reviewGaps(areas, srcFiles).unheld).toEqual([]);
  });

  it("says why for every entry, and every entry names code that exists", () => {
    for (const entry of SECURITY_CODE) {
      expect(entry.why.trim(), entry.code.join(", ")).not.toBe("");
      for (const glob of entry.code) expect(srcFiles.some((f) => ownsPath([glob], f)), `${glob} matches no file`).toBe(true);
    }
  });
});

describe("reviewGaps", () => {
  const set = [{ code: ["src/auth/**"], why: "who may do what" }];
  const held: DocArea = { name: "auth", code: ["src/auth/**"], docs: [], review: "before-merge" };

  it("finds a security file whose only area isn't held", () => {
    const loose: DocArea = { name: "auth", code: ["src/auth/**"], docs: [] };
    expect(reviewGaps([loose], ["src/auth/check.ts"], set)).toEqual({ unmapped: [], unheld: ["src/auth/check.ts"] });
  });

  it("finds a security file in no area as both unmapped and unheld", () => {
    expect(reviewGaps([], ["src/auth/new.ts"], set)).toEqual({ unmapped: ["src/auth/new.ts"], unheld: ["src/auth/new.ts"] });
  });

  it("finds any other file in no area", () => {
    expect(reviewGaps([held], ["src/auth/check.ts", "src/board/new.ts"], set)).toEqual({ unmapped: ["src/board/new.ts"], unheld: [] });
  });

  it("is satisfied by any one held area, beside unheld ones", () => {
    const docs: DocArea = { name: "docs", code: ["src/**"], docs: [] };
    expect(reviewGaps([docs, held], ["src/auth/check.ts"], set)).toEqual({ unmapped: [], unheld: [] });
  });

  it("finds a new area that takes a security file without the hold, when no held area owns it", () => {
    const narrowHeld: DocArea = { name: "auth", code: ["src/auth/check.ts"], docs: [], review: "before-merge" };
    const fresh: DocArea = { name: "tokens", code: ["src/auth/tokens.ts"], docs: [] };
    expect(reviewGaps([narrowHeld, fresh], ["src/auth/check.ts", "src/auth/tokens.ts"], set).unheld).toEqual(["src/auth/tokens.ts"]);
  });
});
