import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALTERNATES_FILES, alternatesProblem } from "../../src/git/alternates.js";
import { cloneProblem, execGit, historyCopy, makePlace } from "../../src/git/daemon-git.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * #537: Claude Code's sandbox leaves an empty `.git/objects/info/alternates` in every clone a
 * sandboxed process runs in, as the mount point of a path it protects. An alternates file is judged
 * by what it holds, read once and never through a link: only a zero-byte regular file (the
 * placeholder) borrows nothing; one byte of anything, whitespace included (#537 review), or anything
 * that is not a plain file, is refused, at every site that reads one.
 */

/** Each kind of alternates file, made at `file`: whether git could borrow objects through it. */
const KINDS: { name: string; make: (file: string) => void; borrows: boolean; posixOnly?: boolean }[] = [
  { name: "absent", make: () => {}, borrows: false },
  { name: "an empty file (the sandbox's placeholder)", make: (f) => writeFileSync(f, ""), borrows: false },
  // Git reads a line of only these as the folder `objects/<line>`, which a link can send anywhere (#537 review).
  ...(
    [
      ["one newline", "\n"],
      ["a space", " "],
      ["a tab", "\t\n"],
      ["a CRLF", "\r\n"],
      ["a vertical tab", "\v"],
      ["a form feed", "\f\n"],
      ["a BOM", "\uFEFF"],
      ["an NBSP", "\u00A0\n"],
      ["U+2028", "\u2028"],
      ["mixed whitespace", " \n\t\r\n\n"],
    ] as const
  ).map(([what, text]) => ({ name: `a file of only ${what}`, make: (f: string) => writeFileSync(f, text), borrows: true })),
  { name: "a file with one path line", make: (f) => writeFileSync(f, "/elsewhere/.git/objects\n"), borrows: true },
  { name: "a file with a path after blank lines", make: (f) => writeFileSync(f, "\n\n  ../../other/objects"), borrows: true },
  { name: "a comment line", make: (f) => writeFileSync(f, "# nothing\n"), borrows: true },
  {
    name: "a link to an empty file",
    make: (f) => {
      const target = path.join(tempDir(), "empty");
      writeFileSync(target, "");
      symlinkSync(target, f);
    },
    borrows: true,
    posixOnly: true,
  },
  { name: "a dangling link", make: (f) => symlinkSync(path.join(tempDir(), "gone"), f), borrows: true, posixOnly: true },
  { name: "a named pipe (FIFO)", make: (f) => execFileSync("mkfifo", [f]), borrows: true, posixOnly: true },
  { name: "a directory", make: (f) => mkdirSync(f), borrows: true },
  {
    name: "an unreadable file",
    make: (f) => {
      writeFileSync(f, "");
      chmodSync(f, 0o000);
    },
    borrows: true,
    posixOnly: true,
  },
];

const skip = (k: (typeof KINDS)[number]) => (k.posixOnly && process.platform === "win32") || (k.name === "an unreadable file" && process.getuid?.() === 0);

describe("alternatesProblem: one judge of an alternates file (#537)", () => {
  for (const k of KINDS) {
    it(`${k.borrows ? "refuses" : "accepts"} ${k.name}`, () => {
      if (skip(k)) return;
      const file = path.join(tempDir(), "alternates");
      k.make(file);
      const problem = alternatesProblem(file);
      if (k.borrows) expect(problem).toContain(file);
      else expect(problem).toBeUndefined();
    });
  }

  it("never waits on a FIFO, so a pipe put there cannot hang Orchid", () => {
    if (process.platform === "win32") return;
    const file = path.join(tempDir(), "alternates");
    execFileSync("mkfifo", [file]);
    const started = Date.now();
    expect(alternatesProblem(file)).toMatch(/not an empty regular file/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("every site that reads an agent's repository judges alternates the same way (#537)", () => {
  for (const which of ALTERNATES_FILES) {
    for (const k of KINDS) {
      it(`cloneProblem, git in the clone and historyCopy: ${which} as ${k.name}`, () => {
        if (skip(k)) return;
        const repo = tempRepo();
        const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
        k.make(path.join(place, ".git", which));
        const run = () => execGit(["-C", place, "rev-parse", "HEAD"], { cwd: place, encoding: "utf8", stdio: "pipe" });
        const copy = () => historyCopy(place, [["refs/heads/orchid/s1", "refs/heads/x"]]).drop();
        if (k.borrows) {
          expect(cloneProblem(place)).toMatch(/borrow/);
          expect(run).toThrow(/Orchid runs no git in .*borrow/);
          expect(copy).toThrow(/Orchid reads no history from .*borrow/);
        } else {
          expect(cloneProblem(place)).toBeUndefined();
          expect(run().trim()).toBe(git(repo, "rev-parse", "HEAD").trim());
          expect(copy).not.toThrow();
        }
      });
    }
  }

  it("historyCopy judges a bare repository's own alternates too", () => {
    const bare = path.join(tempDir(), "bare.git");
    execFileSync("git", ["clone", "-q", "--bare", tempRepo(), bare]);
    writeFileSync(path.join(bare, "objects", "info", "alternates"), "");
    expect(() => historyCopy(bare, [["refs/heads/main", "refs/heads/x"]]).drop()).not.toThrow();
    writeFileSync(path.join(bare, "objects", "info", "alternates"), `${path.join(tempDir(), "objects")}\n`);
    expect(() => historyCopy(bare, [["refs/heads/main", "refs/heads/x"]]).drop()).toThrow(/borrows objects/);
  });
});

/**
 * Static guard: the alternates file names appear in src only in src/git/alternates.ts, so a new
 * check can't judge one by its existence alone. Each other mention is listed with why.
 */
describe("alternates files are judged in one place (#537)", () => {
  const SRC = path.join(__dirname, "..", "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  const ALLOWED: Record<string, string> = {
    "git/alternates.ts": "the one judge",
    "git/daemon-git.ts": "writes the mirror's own alternates (Orchid's folder, naming the main repository), never reads an agent's",
  };

  it("names alternates files only in the judge and the listed writers", () => {
    const found: string[] = [];
    for (const f of files(SRC)) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
          if (/["'`/]alternates["'`]|http-alternates|info\/alternates/.test(line)) found.push(`${rel}:${i + 1}`);
        });
    }
    const unlisted = found.filter((at) => !(at.split(":")[0]! in ALLOWED));
    expect(unlisted).toEqual([]);
    // The daemon-git mention is the mirror's write only, not a check.
    expect(found.filter((at) => at.startsWith("git/daemon-git.ts"))).toHaveLength(1);
  });
});
