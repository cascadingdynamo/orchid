import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { findingTestTag } from "../../src/bugs/bugs.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { askOwnerOverride, ownerOverride } from "../../src/ledger/override.js";
import { selfcheckTag } from "../../src/ledger/selfcheck.js";

// The owner's yes past a gate is for one exact key (a commit, a list of unchecked points). The key
// is a field on the question, matched exactly; the question text carries the worker's free-text
// reason, so nothing is ever matched by a substring of it (#451).
const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";

const KINDS = [
  { name: "selfcheck", tag: selfcheckTag("T1"), text: (reason: string) => `Call T1 (Sum) built with an incomplete self-check? The worker says: "${reason}". 1 line has no test.` },
  { name: "finding-test", tag: findingTestTag("T1"), text: (reason: string) => `Call T1 (Sum) built without a test for its finding? The worker says: "${reason}". No test names the finding.` },
  { name: "closecheck", tag: "closecheck:T1", text: (point: string) => `Close issue #7 (T1) with 1 point(s) the verifier did not check: "${point}"?` },
];

describe("owner overrides match their key exactly (#451)", () => {
  for (const kind of KINDS) {
    it(`${kind.name}: a reason naming another commit's key does not make the owner's yes count for that commit`, () => {
      const l = new Ledger(":memory:");
      const q = askOwnerOverride(l, kind.tag, A, kind.text(`fine, and see [${B}] too`), "reject", "why");
      expect(q.override_key).toBe(A);
      l.answerQuestion(q.id, "yes", OWNER);
      expect(ownerOverride(l, kind.tag, A)).toBe(true);
      expect(ownerOverride(l, kind.tag, B)).toBe(false);
      // Asking about B is a new question, not the yes for A.
      const qb = askOwnerOverride(l, kind.tag, B, kind.text("again"), "reject", "why");
      expect(qb.id).not.toBe(q.id);
      expect(qb.status).toBe("open");
      l.close();
    });

    it(`${kind.name}: a new key cancels the open question and asks a new one; an answer to the old card never counts for the new key`, () => {
      const l = new Ledger(":memory:");
      const qa = askOwnerOverride(l, kind.tag, A, kind.text("first"), "reject", "why");
      const qb = askOwnerOverride(l, kind.tag, B, kind.text("second"), "reject", "why");
      expect(qb.id).not.toBe(qa.id);
      expect(qb.override_key).toBe(B);
      expect(l.getQuestion(qa.id)).toMatchObject({ status: "cancelled", override_key: A });
      // The owner presses Approve on the card they saw, for A: refused, and nothing counts for B.
      expect(() => l.answerQuestion(qa.id, "yes", OWNER)).toThrow(/already cancelled/);
      expect(ownerOverride(l, kind.tag, B)).toBe(false);
      expect(ownerOverride(l, kind.tag, A)).toBe(false);
      l.answerQuestion(qb.id, "yes", OWNER);
      expect(ownerOverride(l, kind.tag, B)).toBe(true);
      expect(ownerOverride(l, kind.tag, A)).toBe(false);
      l.close();
    });

    it(`${kind.name}: a yes given to the old key's question still counts for that key only, after a new key is asked`, () => {
      const l = new Ledger(":memory:");
      const qa = askOwnerOverride(l, kind.tag, A, kind.text("first"), "reject", "why");
      l.answerQuestion(qa.id, "yes", OWNER);
      const qb = askOwnerOverride(l, kind.tag, B, kind.text("second"), "reject", "why");
      expect(qb.id).not.toBe(qa.id);
      expect(l.getQuestion(qa.id)!.override_key).toBe(A);
      expect(ownerOverride(l, kind.tag, B)).toBe(false);
      expect(ownerOverride(l, kind.tag, A)).toBe(true);
      l.close();
    });

    it(`${kind.name}: the ledger refuses any ask that would change an open question's key in place`, () => {
      const l = new Ledger(":memory:");
      const qa = askOwnerOverride(l, kind.tag, A, kind.text("first"), "reject", "why");
      expect(() => l.askQuestion({ agent_id: kind.tag, subject: kind.tag, kind: "confirm", text: kind.text("second"), recommend: "reject", why: "why", override_key: B })).toThrow(/key never changes/);
      expect(() => l.askQuestion({ agent_id: kind.tag, subject: kind.tag, kind: "confirm", text: kind.text("second"), recommend: "reject", why: "why" })).toThrow(/key never changes/);
      expect(l.getQuestion(qa.id)).toMatchObject({ status: "open", override_key: A });
      l.close();
    });
  }

  it("a question asked without a key (an older ledger's row) is no override for any key", () => {
    const l = new Ledger(":memory:");
    const q = l.askQuestion({ agent_id: selfcheckTag("T1"), subject: selfcheckTag("T1"), kind: "confirm", text: `Call T1 built? [${A}]`, recommend: "reject", why: "why" });
    l.answerQuestion(q.id, "yes", OWNER);
    expect(ownerOverride(l, selfcheckTag("T1"), A)).toBe(false);
    l.close();
  });
});

// The guard: no code that reads questions matches on their text. A new override kind goes through
// src/ledger/override.ts (ownerOverride, askOwnerOverride), which matches the key field exactly.
describe("no question is matched by its text (#451 guard)", () => {
  const SRC = path.join(import.meta.dirname, "..", "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
  const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

  // Code that reads questions: calls that list or read them, or an import of the Question type.
  // Calls and imports only, so a comment that mentions a question does not pull a file in.
  const READS_QUESTIONS = /\b(?:listQuestions|latestOwnerDecision|getQuestion|consumeAnswer)\s*\(|\bimport\s+(?:type\s+)?\{[^}]*\bQuestion\b[^}]*\}\s*from/;
  // A heuristic backstop, not a proof: the usual ways of searching a question's text for a
  // substring or pattern. Comment lines are skipped. The exact rule is overrideMatches; this only
  // catches the common shapes a new override kind would most likely take.
  const CASE = String.raw`(?:\s*\??\.\s*(?:toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|trim|trimEnd|trimStart|normalize)\([^()]*\))*`;
  const SEARCH = String.raw`\s*\??\.\s*(?:includes|indexOf|lastIndexOf|search|match|matchAll|startsWith|endsWith|split)\s*\(`;
  const TEXT_SEARCH = [
    new RegExp(String.raw`[\w)\]]\.text${CASE}${SEARCH}`),
    new RegExp(String.raw`String\(\s*[\w.?]+\.text\s*\)${CASE}${SEARCH}`),
    new RegExp(String.raw`\.(?:test|exec)\(\s*(?:String\(\s*)?[\w.?]+\.text\b`),
  ];
  const searchesText = (line: string) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && TEXT_SEARCH.some((re) => re.test(line));

  it("the text-search backstop catches the usual shapes (positive control)", () => {
    for (const line of [
      "q.text.includes(`[${key}]`)",
      "x.text?.endsWith(key)",
      "q.text.toLowerCase().includes(key)",
      "q.text.trim().toLowerCase().startsWith(key)",
      "String(q.text).includes(key)",
      "/\\[abc\\]/.test(q.text.trim())",
      "re.exec(q.text)",
      "re.test(String(q.text))",
    ]) expect(searchesText(line), line).toBe(true);
    for (const line of ["// q.text.includes(key) in a comment", "[...text.matchAll(/#(\\d+)/g)]", "q.override_key === key"]) expect(searchesText(line), line).toBe(false);
  });

  it("no file that reads questions searches a question's text", () => {
    const hits: string[] = [];
    for (const file of files(SRC)) {
      const src = readFileSync(file, "utf8");
      if (!READS_QUESTIONS.test(src)) continue;
      src.split("\n").forEach((line, i) => {
        if (searchesText(line)) hits.push(`${rel(file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits, "Match a question by a field set by Orchid (override_key, agent_id, subject), never by its text: the text carries an agent's words (#451).").toEqual([]);
  });

  // How many top-level arguments each call of `name` passes, by paren depth. Strings, template
  // literals, regex literals and comments are skipped so their brackets and commas don't count.
  function callArity(src: string, name: string): number[] {
    const out: number[] = [];
    const call = new RegExp(String.raw`(?<!function\s+)\b${name}\s*\(`, "g");
    for (let m = call.exec(src); m; m = call.exec(src)) {
      let i = m.index + m[0].length;
      let depth = 0;
      let commas = 0;
      let empty = true;
      let prev = "(";
      for (; i < src.length; i++) {
        const c = src[i]!;
        if (/\s/.test(c)) continue;
        if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
        if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; continue; }
        empty = false;
        if (c === '"' || c === "'") {
          for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
        } else if (c === "`") {
          let nest = 0;
          for (i++; i < src.length; i++) {
            if (src[i] === "\\") { i++; continue; }
            if (nest === 0 && src[i] === "`") break;
            if (src[i] === "$" && src[i + 1] === "{") { nest++; i++; } else if (nest > 0 && src[i] === "{") nest++;
            else if (nest > 0 && src[i] === "}") nest--;
          }
        } else if (c === "/" && /[(,=:[!&|?{};>]/.test(prev)) {
          let cls = false;
          for (i++; i < src.length; i++) {
            if (src[i] === "\\") { i++; continue; }
            if (src[i] === "[") cls = true;
            else if (src[i] === "]") cls = false;
            else if (src[i] === "/" && !cls) break;
          }
        } else if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) {
          if (depth === 0) break;
          depth--;
        } else if (c === "," && depth === 0) commas++;
        prev = c;
      }
      out.push(empty ? 0 : commas + 1);
    }
    return out;
  }

  it("the argument count reads the call shapes gates use (positive control)", () => {
    expect(callArity("latestOwnerDecision(ctx.ledger, selfcheckTag(task.id), (x) => x.override_key === k)", "latestOwnerDecision")).toEqual([3]);
    expect(callArity("latestOwnerDecision(ctx.ledger, approvalTag(task.id))", "latestOwnerDecision")).toEqual([2]);
    expect(callArity("latestOwnerDecision(l, `a,${f(1, 2)}`, (x) => /[(,]/.test(x.subject))", "latestOwnerDecision")).toEqual([3]);
    expect(callArity("latestOwnerDecision(l, \"a,(\", /* x, y */ t)", "latestOwnerDecision")).toEqual([3]);
    expect(callArity("export function latestOwnerDecision(ledger: Ledger, tag: string, also = () => true)", "latestOwnerDecision")).toEqual([]);
  });

  it("only src/ledger/override.ts narrows an owner decision with its own predicate", () => {
    const hits = files(SRC)
      .filter((f) => rel(f) !== "ledger/override.ts")
      .filter((f) => callArity(readFileSync(f, "utf8"), "latestOwnerDecision").some((n) => n >= 3))
      .map(rel);
    expect(hits, "An owner override for one key goes through ownerOverride/askOwnerOverride (src/ledger/override.ts).").toEqual([]);
    expect(callArity(readFileSync(path.join(SRC, "ledger", "override.ts"), "utf8"), "latestOwnerDecision")).toEqual([3]);
  });
});
