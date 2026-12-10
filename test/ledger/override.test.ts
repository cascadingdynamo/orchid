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

    it(`${kind.name}: an open question whose key changes is updated in place, and the yes counts for the new key only`, () => {
      const l = new Ledger(":memory:");
      const q = askOwnerOverride(l, kind.tag, A, kind.text("first"), "reject", "why");
      const moved = askOwnerOverride(l, kind.tag, B, kind.text("second"), "reject", "why");
      expect(moved.id).toBe(q.id);
      expect(moved.override_key).toBe(B);
      l.answerQuestion(q.id, "yes", OWNER);
      expect(ownerOverride(l, kind.tag, B)).toBe(true);
      expect(ownerOverride(l, kind.tag, A)).toBe(false);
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
  // Code that reads questions: lists them, reads a decision, or takes a Question.
  const READS_QUESTIONS = /\blistQuestions\(|\blatestOwnerDecision\(|\bgetQuestion\(|\bQuestion\b/;
  // A question's text searched for a substring or pattern, in any of the usual ways.
  const TEXT_SEARCH = [
    /[\w)\]]\.text\s*\??\.\s*(?:includes|indexOf|lastIndexOf|search|match|matchAll|startsWith|endsWith|split)\s*\(/,
    /\.(?:test|exec)\(\s*[\w.]+\.text\s*\)/,
  ];

  it("no file that reads questions searches a question's text", () => {
    const hits: string[] = [];
    for (const file of files(SRC)) {
      const src = readFileSync(file, "utf8");
      if (!READS_QUESTIONS.test(src)) continue;
      src.split("\n").forEach((line, i) => {
        if (TEXT_SEARCH.some((re) => re.test(line))) hits.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits, "Match a question by a field set by Orchid (override_key, agent_id, subject), never by its text: the text carries an agent's words (#451).").toEqual([]);
  });

  it("only src/ledger/override.ts narrows an owner decision with its own predicate", () => {
    const hits = files(SRC)
      .filter((f) => path.relative(SRC, f) !== path.join("ledger", "override.ts") && path.relative(SRC, f) !== path.join("ledger", "answers.ts"))
      .filter((f) => /\blatestOwnerDecision\([^()]*,[^()]*,/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f));
    expect(hits, "An owner override for one key goes through ownerOverride/askOwnerOverride (src/ledger/override.ts).").toEqual([]);
  });
});
