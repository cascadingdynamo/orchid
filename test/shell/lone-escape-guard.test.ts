import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#317 class 4, round 32): a backslash in a string means something to JavaScript only before a
 * few letters. Before any other (`\;`, `\(`, `\|`, `\ `) JavaScript drops it, so a shell line written
 * `find out -exec cat {} \;` reaches bash as `... {} ;`: the `;` ends find, find refuses for a missing
 * argument, and an on-disk test counts the refusal as "did not reach". Round 22's table did that for
 * four of its forms on every machine, and only a fixed count hid it. No string in src/ or test/ uses a
 * backslash JavaScript drops: a shell escape is written `\\;`.
 */

const ROOT = path.join(import.meta.dirname, "..", "..");
/** What may follow a backslash in a JavaScript string or template and mean something. */
const MEANS = (c: string) => "ntrbfv01234567xu'\"`\\${}\n\r".includes(c) && c !== "";
/** After these, a `/` starts a regular expression, not a division. */
const BEFORE_REGEX = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_WORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await", "delete", "instanceof", "new", "throw"]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "fixtures" ? [] : sources(at);
    return /\.(ts|mts)$/.test(e.name) && !e.name.endsWith(".d.ts") ? [at] : [];
  });
}

/** The backslashes JavaScript drops in the text's string and template literals (String.raw kept), as line: \c. */
function droppedEscapes(text: string): string[] {
  const found: string[] = [];
  const lineAt = (i: number) => text.slice(0, i).split("\n").length;
  /** Read a quoted or template body from i (just past its opener) to its closer; a template stops at `${` too. */
  const body = (i: number, close: string, raw: boolean): number => {
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (c === "\\") {
        const next = text[i + 1] ?? "";
        if (!raw && !MEANS(next)) found.push(`${lineAt(i)}: \\${next}`);
        i++;
      } else if (c === close || (close === "`" && c === "$" && text[i + 1] === "{")) return i;
    }
    return i;
  };
  /** Code from i until an unmatched `}` (a template's `${`), or the end. */
  const code = (i: number, inside: boolean): number => {
    let depth = 0;
    let prev = "";
    let word = "";
    while (i < text.length) {
      const c = text[i]!;
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "/") {
        i = text.indexOf("\n", i);
        if (i < 0) return text.length;
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        i = text.indexOf("*/", i + 2);
        if (i < 0) return text.length;
        i += 2;
        continue;
      }
      if (c === '"' || c === "'") {
        i = body(i + 1, c, false) + 1;
        prev = c;
        word = "";
        continue;
      }
      if (c === "`") {
        const raw = word === "raw";
        let at = i + 1;
        for (;;) {
          at = body(at, "`", raw);
          if (text[at] !== "$") break;
          at = code(at + 2, true) + 1;
        }
        i = at + 1;
        prev = "`";
        word = "";
        continue;
      }
      if (c === "/" && (prev === "" || BEFORE_REGEX.has(prev) || REGEX_WORDS.has(word))) {
        let klass = false;
        for (i++; i < text.length; i++) {
          const r = text[i]!;
          if (r === "\\") i++;
          else if (r === "[") klass = true;
          else if (r === "]") klass = false;
          else if (r === "/" && !klass) break;
        }
        i++;
        prev = "/x";
        word = "";
        continue;
      }
      if (c === "{") depth++;
      if (c === "}") {
        if (inside && depth === 0) return i;
        depth--;
      }
      if (/[\w$]/.test(c)) {
        word = /^[\w$]+/.exec(text.slice(i, i + 64))![0];
        prev = word.at(-1)!;
        i += word.length;
        continue;
      }
      prev = c;
      word = "";
      i++;
    }
    return i;
  };
  code(0, false);
  return found;
}

describe("no string uses a backslash JavaScript drops (#317 class 4)", () => {
  it("finds none in src/ or test/", () => {
    const found = [...sources(path.join(ROOT, "src")), ...sources(path.join(ROOT, "test"))].flatMap((f) => droppedEscapes(readFileSync(f, "utf8")).map((d) => `${path.relative(ROOT, f)}:${d}`));
    expect(found).toEqual([]);
  });

  it("finds the shapes it guards: \\; and \\( in a string and a template, and not \\\\;, a regex, a comment or String.raw", () => {
    const bs = "\\";
    const text = [
      `const a = "find . -exec cat {} ${bs};";`,
      `const b = \`find . ${bs}( -name \${x} ${bs})\`;`,
      `const c = "find . -exec cat {} ${bs}${bs};";`,
      `const d = String.raw\`a ${bs}; b\`;`,
      `const e = /a${bs};b${bs}(/.test(x) ? 1 / 2 : 3; // ${bs};`,
      `const f = 'it${bs}'s' + "${bs}"" + \`${bs}\`\${"${bs}|"}\`;`,
    ].join("\n");
    expect(droppedEscapes(text)).toEqual([`1: ${bs};`, `2: ${bs}(`, `2: ${bs})`, `6: ${bs}|`]);
  });
});
