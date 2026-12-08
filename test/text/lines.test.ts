import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eolOf, GIT_LINE, readText, rewriteText, splitLines, toLf, withEol } from "../../src/text/lines.js";
import { tempDir } from "../helpers.js";

describe("line endings (#165)", () => {
  it("splits CRLF, LF and lone CR the same", () => {
    expect(splitLines("a\r\nb\nc\rd")).toEqual(["a", "b", "c", "d"]);
    expect(splitLines("a\r\n\r\nb")).toEqual(["a", "", "b"]);
  });

  it("turns every ending into LF", () => {
    expect(toLf("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });

  it("finds a file's own ending: CRLF if any, else LF if any, a lone CR only with no LF at all", () => {
    expect(eolOf("a\r\nb\n")).toBe("\r\n");
    expect(eolOf("a\nb\r\n")).toBe("\r\n");
    expect(eolOf("x\ry\nb\n")).toBe("\n");
    expect(eolOf("x\ry\r\nb\r\n")).toBe("\r\n");
    expect(eolOf("a\rb")).toBe("\r");
    expect(eolOf("one line")).toBe("\n");
    expect(withEol("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
  });

  it("splits git's text (config, .gitignore, command output) only where git does: LF, with a CR before it dropped", () => {
    expect("a\rb\nc\r\nd".split(GIT_LINE)).toEqual(["a\rb", "c", "d"]);
  });

  it("rewrites a mixed-ending file without turning a lone CR inside a line into a break", () => {
    const file = path.join(tempDir(), "f.txt");
    for (const [before, after] of [
      ["a\nb\r\nc\r\n", "a\r\nb\r\nc\r\nnew\r\n"],
      ["a\r\nb\nc\n", "a\r\nb\r\nc\r\nnew\r\n"],
      ["x\ry\nb\nc\n", "x\ry\nb\nc\nnew\n"],
      ["x\ry\r\nb\r\n", "x\ry\r\nb\r\nnew\r\n"],
      ["a\rb\r", "a\rb\rnew\r"],
    ]) {
      writeFileSync(file, before!);
      rewriteText(file, (t) => t + "new\n");
      expect(readFileSync(file, "utf8"), JSON.stringify(before)).toBe(after);
    }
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
 * A line split written by hand: `.split` on a string or regex holding a line break, or on `EOL`.
 * Project text splits with LINE_BREAK; text git reads or writes splits with GIT_LINE, the way git does.
 */
const HAND_SPLIT = /\.split\(\s*(?:(["'`])(?:(?!\1)[^\\]|\\.)*?\\[nr](?:(?!\1)[^\\]|\\.)*?\1|\/(?:[^/\\\n]|\\.)*?\\[nr](?:[^/\\\n]|\\.)*?\/[a-z]*|(?:os\.)?EOL\b)/;

/** Where the named splits are defined: the only place a hand-written one may stand. */
const NAMED_SPLITS = new Set([path.join("src", "text", "lines.ts")]);

/**
 * Guard: every line split in src goes through LINE_BREAK or GIT_LINE, so a CRLF checkout cannot
 * reach a parser that splits on "\n" alone and keeps a trailing "\r" on every line, and nothing that
 * mirrors git splits where git does not.
 */
describe("no hand-written line splits in src (#165)", () => {
  it("knows a hand-written split when it sees one", () => {
    for (const bad of [`t.split("\\n")`, `t.split('\\r\\n')`, "t.split(`\\n`)", `t.split(/\\r?\\n/)`, `t.split(/\\n/g)`, `t.split(/\\n\\s*\\n/)`, `t.split(/[\\r\\n]+/)`, `t.split(EOL)`, `t.split(os.EOL)`, `t.split( "\\n", 2)`])
      expect(HAND_SPLIT.test(bad), bad).toBe(true);
    for (const ok of [`t.split(LINE_BREAK)`, `t.split(GIT_LINE)`, `t.split("\\0")`, `t.split(",")`, `t.split(/\\s+/)`, `t.split("/")`])
      expect(HAND_SPLIT.test(ok), ok).toBe(false);
  });

  it("splits lines only with LINE_BREAK or GIT_LINE", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts") && !NAMED_SPLITS.has(full))
          readFileSync(full, "utf8")
            .split(GIT_LINE)
            .forEach((l, i) => {
              if (HAND_SPLIT.test(l)) offenders.push(`${path.relative(".", full)}:${i + 1}`);
            });
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
