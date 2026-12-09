import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shq } from "../helpers.js";

/**
 * Guard (#317 class 4, round 20): a path a test puts into a bash command is quoted. Agents' commands
 * are bash on every OS, and bash reads an unquoted `\` as an escape: a Windows temp folder
 * (C:\Users\...\t-x) written raw into a cp to <that folder>/ROADMAP.md became C:Users...t-x, a
 * drive-relative path, so the test judged another command than it meant. Some such tests failed on
 * Windows; a refusal test could as well pass there for the wrong reason.
 *
 * In every test file, a template that starts with a shell command and interpolates a path (a folder
 * the test made or the home folder, by the names they are bound to, or a path.join/path.resolve)
 * writes it through shq() or bashPath() (test/helpers.ts), or between quotes.
 */

const root = path.join(import.meta.dirname, "..", "..");
const files = readdirSync(path.join(root, "test"), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => path.posix.join("test", f.split(path.sep).join("/")));

/** A template that is a command line: a program (or an assignment) first, then a space. */
const COMMAND = /^\s*(?:[A-Z_]+=\S*\s+)*(cd|cp|cat|ln|echo|rsync|tar|gtar|bsdtar|mv|ls|head|tail|grep|rg|tee|find|rm|touch|mkdir|sort|uniq|zip|unzip|git|bash|sh|wc|diff|sed|awk|install|dd|truncate|chmod|python3?|node|pushd|jq|tree|xargs|env|make|npm)\s/;
/** Names tests bind their folders and the home folder to. */
const PATH_NAMES = /^(home|root|place|dir|away|tmp|base|wt|cwd|repo|scratch|project|other|at|ssh|cfg|tree|p)$/;
/** Bindings to a folder the test made or the home folder. */
const BOUND = /\b(?:const|let)\s+(\w+)\s*(?::\s*string\s*)?=\s*(?:realpathSync(?:\.native)?\(\s*)?(?:tempDir|project|homedir|tmpdir|mkdtempSync|scratch|linkedPlace|path\.relative)\(/g;

/** Interpolations of a path, unquoted, in the command templates of one file's text. */
function rawPaths(file: string, text: string): string[] {
  // A binding already written with `/` (`.split(path.sep).join("/")`) holds no `\` for bash to eat.
  const bound = new Set([...text.matchAll(BOUND)].filter((m) => !/\.join\("\/"\)/.test(text.slice(m.index!, text.indexOf("\n", m.index!)))).map((m) => m[1]!));
  const out: string[] = [];
  for (const m of text.matchAll(/`((?:[^`\\]|\\.)*)`/g)) {
    const t = m[1]!;
    if (!COMMAND.test(t)) continue;
    for (const e of t.matchAll(/\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
      const expr = e[1]!.trim();
      const id = /^\w+/.exec(expr)?.[0] ?? "";
      const isPath = bound.has(id) || PATH_NAMES.test(expr) || /^path\.(join|resolve)\(/.test(expr);
      // Escaped for a pattern (`.replace(/[.*+?^${}()|[\]\\]/g, ...)`): text a test matches, not a command.
      if (!isPath || /\.replace\(/.test(expr)) continue;
      const before = t[e.index! - 1];
      const after = t[e.index! + e[0].length];
      if ((before === "'" || before === '"') && (after === before || after === "/")) continue;
      // A path in a quoted word that goes on (`'${home}'/x`, `"${wt}"`) is quoted.
      if (before === "'" || before === '"') continue;
      const line = text.slice(0, m.index).split("\n").length;
      out.push(`${file}:${line}: ${t.trim().slice(0, 100)}`);
    }
  }
  return out;
}

describe("a path a test puts into a command is quoted (#317 class 4, round 20)", () => {
  it("every command template quotes the paths it interpolates", () => {
    const found = files.flatMap((f) => rawPaths(f, readFileSync(path.join(root, f), "utf8")));
    expect(found).toEqual([]);
  });

  it("sees a raw path, and passes a quoted one", () => {
    const src = (body: string) => `const away = tempDir();\nconst c = \`${body}\`;\n`;
    expect(rawPaths("t.ts", src("cp a.ts ${away}/ROADMAP.md"))).toHaveLength(1);
    expect(rawPaths("t.ts", src("cd ${path.join(away, 'x')} && cat a"))).toHaveLength(1);
    expect(rawPaths("t.ts", src("cp a.ts ${shq(away + '/ROADMAP.md')}"))).toEqual([]);
    expect(rawPaths("t.ts", src("cat '${away}'/*.md"))).toEqual([]);
    expect(rawPaths("t.ts", src("cp a.ts ${bashPath(away)}/x"))).toEqual([]);
  });

  it("quotes a Windows path, a space and a quote as one word bash keeps as it is", () => {
    expect(shq("C:\\Users\\a b\\t-x")).toBe("'C:\\Users\\a b\\t-x'");
    expect(shq("it's")).toBe("'it'\\''s'");
  });
});
