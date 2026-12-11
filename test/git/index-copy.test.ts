import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyIndex, indexAge, keepIndexAge, writeIndexCopy } from "../../src/git/index-copy.js";
import { tempDir } from "../helpers.js";

/**
 * A copy of a git index must never be newer than its source: git checks a racily clean entry (its
 * mtime not older than the index's) by content, and a copy stamped with the time it was made turned
 * a same-size edit made in the index's own second into "unchanged" (snapshots kept the old bytes).
 */
describe("index copies keep git's racy-clean check", () => {
  it("a copy is given its source's mtime cut to the whole second, never a later one", () => {
    const dir = tempDir();
    const from = path.join(dir, "index");
    writeFileSync(from, "DIRC");
    utimesSync(from, 1_700_000_000.75, 1_700_000_000.75);
    copyIndex(from, path.join(dir, "copy"));
    expect(statSync(path.join(dir, "copy")).mtimeMs).toBe(1_700_000_000_000);
    writeIndexCopy(path.join(dir, "bytes"), Buffer.from("DIRC"), indexAge(from));
    expect(statSync(path.join(dir, "bytes")).mtimeMs).toBe(1_700_000_000_000);
    expect(readFileSync(path.join(dir, "bytes"), "utf8")).toBe("DIRC");
  });

  it("a source that cannot be stamped makes every entry racy: 1 s, never 0, which turns git's check off", () => {
    expect(indexAge(path.join(tempDir(), "missing"))).toBe(1);
    // git's is_racy_stat starts with \`istate->timestamp.sec &&\`: an index stamped 0 trusts every entry.
    const dir = tempDir();
    writeFileSync(path.join(dir, "copy"), "DIRC");
    keepIndexAge(path.join(dir, "copy"), 0);
    expect(statSync(path.join(dir, "copy")).mtimeMs).toBe(1_000);
  });

  // The class guard: an index copied any other way would lose its age again.
  it("no source file outside src/git/index-copy.ts copies or writes a git index", () => {
    const src = path.resolve(__dirname, "../../src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts") && path.relative(src, full) !== path.join("git", "index-copy.ts")) {
          const text = readFileSync(full, "utf8");
          for (const m of text.matchAll(/\b(?:copyFileSync|writeFileSync|cpSync)\(([^;\n]*)/g)) {
            const target = m[1]!.split(",").slice(0, 2).join(",");
            if (/\bindex\b|"index"|INDEX/.test(target)) offenders.push(`${path.relative(src, full)}: ${m[0]}`);
          }
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
