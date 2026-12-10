import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eolOf, fileLines, GIT_LINE, LINE_BREAK, GIT_OUTPUT, readText, rewriteText, splitLines, toLf, withEol } from "../../src/text/lines.js";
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

  it("splits a file in git's format that people edit (.gitignore) where git does: LF, with a CR before it dropped", () => {
    expect("a\rb\nc\r\nd".split(GIT_LINE)).toEqual(["a\rb", "c", "d"]);
  });

  it("splits git's output at LF alone: a CR there is data, as in a folder git prints raw (#317, class 5)", () => {
    expect("true\n/w/x\r\n".split(GIT_OUTPUT)).toEqual(["true", "/w/x\r", ""]);
    expect("a\rb\nc\r\nd".split(GIT_OUTPUT)).toEqual(["a\rb", "c\r", "d"]);
  });

  it("reads a file's line git printed as the edit hook reads the file: no CRLF's CR, a lone CR breaks it (#165, #341)", () => {
    expect("+debugger;\r\n+a\rb\r\n".split(GIT_OUTPUT).flatMap((l) => fileLines(l.slice(1)))).toEqual(["debugger;", "a", "b", ""]);
    expect(fileLines("x\r\r")).toEqual(["x", ""]);
    // The same lines the hook's LINE_BREAK split gives for the file's text (an old Mac file, CRLF, LF).
    for (const text of ["a\rb\rc", "a\r\nb", "a\nb\rc"]) {
      const printed = text.replace(/\r\n/g, "\n").split("\n").map((l, i, all) => (text.includes("\r\n") && i < all.length - 1 ? `${l}\r` : l));
      expect(printed.flatMap(fileLines), JSON.stringify(text)).toEqual(text.split(LINE_BREAK));
    }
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
 * Project text splits with LINE_BREAK; git's output splits with GIT_OUTPUT, and a file in git's format
 * that people edit with GIT_LINE, the way git does.
 */
const HAND_SPLIT = /\.split\(\s*(?:(["'`])(?:(?!\1)[^\\]|\\.)*?\\[nr](?:(?!\1)[^\\]|\\.)*?\1|\/(?:[^/\\\n]|\\.)*?\\[nr](?:[^/\\\n]|\\.)*?\/[a-z]*|(?:os\.)?EOL\b)/;

/** Where the named splits are defined: the only place a hand-written one may stand. */
const NAMED_SPLITS = new Set([path.join("src", "text", "lines.ts")]);

/**
 * Guard: every line split in src goes through LINE_BREAK, GIT_OUTPUT or GIT_LINE, so a CRLF checkout cannot
 * reach a parser that splits on "\n" alone and keeps a trailing "\r" on every line, and nothing that
 * mirrors git splits where git does not.
 */
describe("no hand-written line splits in src (#165)", () => {
  it("knows a hand-written split when it sees one", () => {
    for (const bad of [`t.split("\\n")`, `t.split('\\r\\n')`, "t.split(`\\n`)", `t.split(/\\r?\\n/)`, `t.split(/\\n/g)`, `t.split(/\\n\\s*\\n/)`, `t.split(/[\\r\\n]+/)`, `t.split(EOL)`, `t.split(os.EOL)`, `t.split( "\\n", 2)`])
      expect(HAND_SPLIT.test(bad), bad).toBe(true);
    for (const ok of [`t.split(LINE_BREAK)`, `t.split(GIT_LINE)`, `t.split(GIT_OUTPUT)`, `t.split("\\0")`, `t.split(",")`, `t.split(/\\s+/)`, `t.split("/")`])
      expect(HAND_SPLIT.test(ok), ok).toBe(false);
  });

  it("splits lines only with LINE_BREAK, GIT_OUTPUT or GIT_LINE", () => {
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
    if (caughtGitOutput(src, rhs, last.index!) || runsGitByParameter(src, value, last.index!)) return true;
    if (GIT_PATH.test(rhs)) return true;
    const read = /^(?:readText|readFileSync)\(([^)]*)/.exec(value);
    return !!read && baseNames(read[1]!).some((n) => n !== name && fromGit(src, n, last.index!, seen));
  });
}

/**
 * A caught error's output (`err.stderr`, `(err as { stdout?: string }).stdout`) read in a `catch`
 * whose `try` ran git: git's text, as much as its return value is.
 */
function caughtGitOutput(src: string, rhs: string, at: number): boolean {
  const caught = /\b(?:err|e|error)\b[^;]*?\.std(?:err|out)\b/.test(rhs);
  if (!caught) return false;
  const catchAt = src.lastIndexOf("catch", at);
  const tryAt = catchAt >= 0 ? src.lastIndexOf("try {", catchAt) : -1;
  return tryAt >= 0 && GIT_CALL.test(" " + src.slice(tryAt, catchAt));
}

/**
 * A program run by a parameter (`shell.run(cmd, ...)` inside `function must(shell, cmd, ...)`) whose
 * callers in the file pass "git" for it: its output is git's at those calls.
 */
function runsGitByParameter(src: string, value: string, at: number): boolean {
  const run = /^(?:[\w$.]+\.)?(?:run|runCmd|spawnSync|execFileSync)\(\s*([A-Za-z_$][\w$]*)\s*,/.exec(value);
  if (!run) return false;
  const fn = [...src.slice(0, at).matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g)].at(-1);
  if (!fn) return false;
  const params = fn[2]!.split(",").map((p) => p.trim().replace(/[?:=].*$/s, "").trim());
  const index = params.indexOf(run[1]!);
  if (index < 0) return false;
  return [...src.matchAll(new RegExp(`\\b${fn[1]}\\(([^)]*)\\)`, "g"))].some((call) => call[1]!.split(",")[index]?.trim().match(/^["']git["']$/));
}

/**
 * Lines where text git wrote (its output, or a file at a path it named) is split with LINE_BREAK, which
 * also breaks at a lone CR git keeps inside a line, or (`rule` GIT_LINE) with GIT_LINE, which drops a CR
 * git printed as data.
 */
function gitTextSplits(src: string, rule: "LINE_BREAK" | "GIT_LINE" = "LINE_BREAK"): number[] {
  const out: number[] = [];
  const split = rule === "LINE_BREAK" ? /\.split\(\s*LINE_BREAK\s*\)|\bsplitLines\(/g : /\.split\(\s*GIT_LINE\b/g;
  for (const m of src.matchAll(split)) {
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
describe("git's text splits only where git breaks it", () => {
  it("knows git output split with LINE_BREAK when it sees one", () => {
    const bad = [
      `const diff = git("diff", base);\nfor (const l of diff.split(LINE_BREAK)) {}`,
      `return git("diff", "--name-only", b)\n    .split(LINE_BREAK)\n    .filter(Boolean);`,
      `const r = gitOut(g, ["log"]);\nconst x = r.split(LINE_BREAK);`,
      `const file = gitOut(g, ["rev-parse", "--git-path", "FETCH_HEAD"]);\nlet text: string;\ntext = readText(path.resolve(g.dir, file));\nconst l = text.split(LINE_BREAK);`,
      `const out = (git(root, ["ls-files"]) ?? "").trim().split(LINE_BREAK);`,
      `const r = spawnSync("git", ["log"], {});\nconst lines = (r.stdout || r.stderr).split(LINE_BREAK);`,
      // A caught error of a git call (#288 review, round 3: merge.ts).
      `try {\n  execGit(["push", remote, ref], {});\n} catch (err) {\n  const text = String((err as { stderr?: string }).stderr || (err as Error).message);\n  const why = text.trim().split(LINE_BREAK).slice(-3);\n}`,
      // A runner given git by its callers (update.ts must()).
      `function must(shell: Shell, cmd: string, args: string[]): string {\n  const r = shell.run(cmd, args);\n  if (r.code) throw new Error((r.stderr || r.stdout).trim().split(LINE_BREAK).join(" "));\n  return r.stdout;\n}\nmust(shell, "git", ["status"]);`,
    ];
    for (const s of bad) expect(gitTextSplits(s), s).not.toEqual([]);
    const ok = [
      `const text = readText(file);\ntext.split(LINE_BREAK);`,
      `const diff = git("diff");\ndiff.split(GIT_OUTPUT);`,
      `const body = planSections(text).get("files") ?? "";\nbody.split(LINE_BREAK);`,
      `try {\n  runNpm(["ci"]);\n} catch (err) {\n  const text = String((err as { stderr?: string }).stderr);\n  text.split(LINE_BREAK);\n}`,
      `function must(shell: Shell, cmd: string): string {\n  const r = shell.run(cmd, []);\n  return (r.stderr || r.stdout).split(LINE_BREAK)[0];\n}\nmust(shell, "npm");`,
    ];
    for (const s of ok) expect(gitTextSplits(s), s).toEqual([]);
  });

  it("splits git's output and files only with GIT_OUTPUT or GIT_LINE", () => {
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

/**
 * The only files that may use GIT_LINE, with what they read: files in git's format that people edit,
 * which may be saved with CRLF. Git's own output splits with GIT_OUTPUT (a CR there is data).
 */
const GIT_LINE_FILES = new Map([
  [path.join("src", "init.ts"), "ignoresOrchid(): a project's .gitignore"],
  [path.join("src", "git", "admin.ts"), "a place's .git/info/exclude"],
]);

/**
 * Guard by class (#317, class 5): GIT_LINE drops a CR before LF, as git does reading .gitignore. Used
 * on git's output it drops a CR git printed as data, so a folder "x\r" reads as "x" (PR #283's
 * rev-parse --show-toplevel). GIT_LINE stands only in the files listed above, and even there never
 * splits git's output.
 */
describe("GIT_LINE only for files in git's format that people edit", () => {
  it("knows git output split with GIT_LINE when it sees one", () => {
    expect(gitTextSplits(`const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {});\nconst [bare, top] = (r.stdout ?? "").split(GIT_LINE);`, "GIT_LINE")).not.toEqual([]);
    expect(gitTextSplits(`const text = readFileSync(exclude, "utf8");\ntext.split(GIT_LINE);`, "GIT_LINE")).toEqual([]);
  });

  it("uses GIT_LINE only in the listed files, and never on git's output", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts") && !NAMED_SPLITS.has(full)) {
          const src = readFileSync(full, "utf8");
          if (!/\bGIT_LINE\b/.test(src)) continue;
          if (!GIT_LINE_FILES.has(full)) offenders.push(`${path.relative(".", full)}: uses GIT_LINE`);
          for (const line of gitTextSplits(src, "GIT_LINE")) offenders.push(`${path.relative(".", full)}:${line}: splits git's output with GIT_LINE`);
        }
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});

describe("rewriteText never waits on what an agent put at the name (#506 review)", () => {
  it.skipIf(process.platform === "win32")("throws for a named pipe or a folder instead of blocking, and writes nothing", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync, statSync } = await import("node:fs");
    const dir = tempDir();
    const fifo = path.join(dir, "ROADMAP.md");
    execFileSync("mkfifo", [fifo]);
    expect(() => rewriteText(fifo, (t) => `${t}x`, { missing: "# Roadmap\n" })).toThrow(/not a regular file/);
    expect(statSync(fifo).isFIFO()).toBe(true);
    const folder = path.join(dir, "folder.md");
    mkdirSync(folder);
    expect(() => rewriteText(folder, (t) => `${t}x`)).toThrow();
  });
});
