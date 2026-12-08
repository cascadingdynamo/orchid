import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eolOf, readText, rewriteText, splitLines, toLf, withEol } from "../../src/text/lines.js";
import { tempDir } from "../helpers.js";

describe("line endings (#165)", () => {
  it("splits CRLF, LF and lone CR the same", () => {
    expect(splitLines("a\r\nb\nc\rd")).toEqual(["a", "b", "c", "d"]);
    expect(splitLines("a\r\n\r\nb")).toEqual(["a", "", "b"]);
  });

  it("turns every ending into LF", () => {
    expect(toLf("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });

  it("finds a file's own ending, LF when it has none", () => {
    expect(eolOf("a\r\nb\n")).toBe("\r\n");
    expect(eolOf("a\nb\r\n")).toBe("\n");
    expect(eolOf("a\rb")).toBe("\r");
    expect(eolOf("one line")).toBe("\n");
    expect(withEol("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
  });

  it("reads LF and rewrites a file with its own ending", () => {
    const file = path.join(tempDir(), "doc.md");
    writeFileSync(file, "# T\r\n\r\nold\r\n");
    expect(readText(file)).toBe("# T\n\nold\n");
    expect(rewriteText(file, (t) => t.replace("old", "new\nlines"))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# T\r\n\r\nnew\r\nlines\r\n");
    expect(rewriteText(file, (t) => t)).toBe(false);
  });
});

/**
 * Guard: every line split in src goes through LINE_BREAK, so a CRLF checkout cannot reach a parser
 * that splits on "\n" alone and keeps a trailing "\r" on every line.
 */
describe("no LF-only line splits in src (#165)", () => {
  it("splits lines only with LINE_BREAK", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts"))
          readFileSync(full, "utf8")
            .split(/\r?\n/)
            .forEach((l, i) => {
              if (/\.split\(\s*(?:"\\n"|'\\n'|`\\n`|\/\\r\?\\n\/|\/\\n\/)\s*[,)]/.test(l)) offenders.push(`${path.relative(".", full)}:${i + 1}`);
            });
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
