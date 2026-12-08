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

/** A call that runs git and returns its output (or a result holding it). */
const GIT_CALL = /(?:^|[^\w.])(?:this\.)?(?:git|gitOut|gitTry|execGit|bgit|spawnGit|g\.git)\s*\(|\b(?:spawnSync|execFileSync|execFile|run|runCmd)\(\s*["']git["']/;
/** A path git hands out for its own files (FETCH_HEAD, MERGE_MSG ...): text git writes. */
const GIT_PATH = /["']--git-(?:path|dir|common-dir)["']/;

/** The receiver of the `.split(` at `at`: the expression right before it, across chained calls and parentheses. */
function receiverOf(src: string, at: number): string {
  let i = at;
  for (;;) {
    while (i > 0 && /\s/.test(src[i - 1]!)) i--;
    const c = src[i - 1];
    if (c === ")" || c === "]") {
      const open = c === ")" ? "(" : "[";
      let depth = 0;
      for (i--; i >= 0; i--) {
        if (src[i] === c) depth++;
        else if (src[i] === open && --depth === 0) break;
      }
      continue;
    }
    if (c && /[\w$.?!]/.test(c)) {
      i--;
      continue;
    }
    return src.slice(i, at);
  }
}

/** Identifiers a receiver reads its value from: its base name, and names right inside its parentheses (`(r.stderr || r.stdout)`). */
const baseNames = (receiver: string) => [...receiver.matchAll(/(?:^|[(|&?:\s])\s*(?:await\s+)?([A-Za-z_$][\w$]*)/g)].map((m) => m[1]!);

/**
 * Whether `name`, read at `at`, holds git output: its closest assignment before `at` is a git call (or a
 * result of one), or a read of a file at a path git named.
 */
function fromGit(src: string, name: string, at: number, seen = new Set<string>()): boolean {
  if (seen.has(name) || ["path", "await", "String", "err", "e"].includes(name)) return false;
  seen.add(name);
  const assigns = [...src.slice(0, at).matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+|[;{}\\n]\\s*)${name.replace(/\$/g, "\\$")}\\s*(?::[^=;]+)?=(?!=)([^;]*)`, "g"))];
  const last = assigns.at(-1);
  if (!last) return false;
  return [last[1]!].some((rhs) => {
    const value = rhs.replace(/^\s*(?:await\s+)?\(?\s*/, "");
    if (GIT_CALL.test(" " + value.split(/\?\?|\|\|/)[0]!) && !/^\s*(?:readText|readFileSync)\(/.test(value)) return true;
    if (GIT_PATH.test(rhs)) return true;
    const read = /^(?:readText|readFileSync)\(([^)]*)/.exec(value);
    return !!read && baseNames(read[1]!).some((n) => n !== name && fromGit(src, n, last.index!, seen));
  });
}

/** Lines where text git wrote (its output, or a file at a path it named) is split with LINE_BREAK, which also breaks at a lone CR git keeps inside a line. */
function gitTextSplits(src: string): number[] {
  const out: number[] = [];
  for (const m of src.matchAll(/\.split\(\s*LINE_BREAK\s*\)|\bsplitLines\(/g)) {
    const receiver = m[0].startsWith("splitLines") ? src.slice(m.index! + 11, src.indexOf(")", m.index!)) : receiverOf(src, m.index!);
    if (GIT_CALL.test(" " + receiver) || baseNames(receiver).some((n) => fromGit(src, n, m.index!))) out.push(src.slice(0, m.index!).split(GIT_LINE).length);
  }
  return out;
}

/**
 * Files whose LINE_BREAK split of git output is deliberate, with the reason. Only project text belongs
 * here: a blob git shows is a file's own text, read the way the working copy is read.
 */
const GIT_TEXT_AS_PROJECT_TEXT = new Map([[path.join("src", "maintenance", "diff.ts"), "fileAt(): a blob's text, compared line by line with readText() of the working file"]]);

/**
 * Guard by class (#229): git splits its output and its own files only at LF, keeping a lone CR inside
 * the line. A LINE_BREAK split of that text breaks where git does not, so a diff line holding a CR
 * turns into a fake `+++` header that hides the lines after it from the pattern gate.
 */
describe("git's text splits with GIT_LINE", () => {
  it("knows git output split with LINE_BREAK when it sees one", () => {
    const bad = [
      `const diff = git("diff", base);\nfor (const l of diff.split(LINE_BREAK)) {}`,
      `return git("diff", "--name-only", b)\n    .split(LINE_BREAK)\n    .filter(Boolean);`,
      `const r = gitOut(g, ["log"]);\nconst x = r.split(LINE_BREAK);`,
      `const file = gitOut(g, ["rev-parse", "--git-path", "FETCH_HEAD"]);\nlet text: string;\ntext = readText(path.resolve(g.dir, file));\nconst l = text.split(LINE_BREAK);`,
      `const out = (git(root, ["ls-files"]) ?? "").trim().split(LINE_BREAK);`,
      `const r = spawnSync("git", ["log"], {});\nconst lines = (r.stdout || r.stderr).split(LINE_BREAK);`,
    ];
    for (const s of bad) expect(gitTextSplits(s), s).not.toEqual([]);
    const ok = [`const text = readText(file);\ntext.split(LINE_BREAK);`, `const diff = git("diff");\ndiff.split(GIT_LINE);`, `const body = planSections(text).get("files") ?? "";\nbody.split(LINE_BREAK);`];
    for (const s of ok) expect(gitTextSplits(s), s).toEqual([]);
  });

  it("splits git's output and files only with GIT_LINE", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts") && !NAMED_SPLITS.has(full) && !GIT_TEXT_AS_PROJECT_TEXT.has(full))
          for (const line of gitTextSplits(readFileSync(full, "utf8"))) offenders.push(`${path.relative(".", full)}:${line}`);
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
