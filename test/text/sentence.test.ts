import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { proposeGoal, askPieces, goalPieceId, getPiece } from "../../src/direction/plan-pieces.js";
import { setGoal } from "../../src/direction/goals.js";
import { sentence } from "../../src/text/sentence.js";
import { tempDir, testLedger } from "../helpers.js";

describe("sentence ends agent text with exactly one mark (#543)", () => {
  it.each([
    ["Nothing else.", "Nothing else?"],
    ["Nothing else?", "Nothing else?"],
    ["Nothing else!", "Nothing else?"],
    ["Nothing else…", "Nothing else?"],
    ["Nothing else...", "Nothing else?"],
    ["Nothing else:", "Nothing else?"],
    ["Nothing else", "Nothing else?"],
    ["Nothing else.   ", "Nothing else?"],
    ['it said "done."', 'it said "done"?'],
    ["the counts (one file).", "the counts (one file)?"],
    ["run `npm test.`", "run `npm test`?"],
  ])("%j asked as a question gives %j", (text, want) => {
    expect(sentence(text, "?")).toBe(want);
  });

  it.each([
    ["from one script.", "from one script."],
    ["from one script", "from one script."],
    ["from one script;", "from one script."],
    ["from one script.  ", "from one script."],
    ['from "one script."', 'from "one script".'],
    // A question or exclamation the agent wrote stays one: still exactly one mark.
    ["is it fast?", "is it fast?"],
    ["it is fast!", "it is fast!"],
  ])("%j as a statement gives %j", (text, want) => {
    expect(sentence(text)).toBe(want);
  });

  it("keeps punctuation inside the text and only touches its end", () => {
    expect(sentence("v1.2 ships. Then docs.", "?")).toBe("v1.2 ships. Then docs?");
    expect(sentence("", "?")).toBe("?");
  });
});

describe("the goal questions from the issue read with one mark each (#543)", () => {
  const TEXT = "wc.js takes a file path and prints its words, lines and chars, covered by automated tests. Nothing else.";
  const SERVES = "It is the whole tool: the counts of one text file, from one script.";
  const WANT = `: ${TEXT.slice(0, -1)}? It serves the purpose by: ${SERVES}`;

  it("the plan piece's Accept question (pieceAsk)", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    proposeGoal(ledger, { name: "First release", text: TEXT, servesPurpose: SERVES }, "orchestrator");
    askPieces(ledger);
    const q = ledger.getQuestion(getPiece(ledger, goalPieceId("First release"))!.question!)!;
    expect(q.text.split("\n")[0]).toBe(`Accept the goal "First release"${WANT}`);
  });

  it("an agent's goal proposal (setGoal)", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    setGoal(ledger, "First release", { text: TEXT, servesPurpose: SERVES }, { owner: false, actor: "orchestrator" });
    expect(ledger.listQuestions("open")[0]!.text).toMatch(new RegExp(`^Make "First release" a release goal${WANT.replace(/[.?*()[\]]/g, "\\$&")} Work that serves it`));
  });
});

// Agent- or owner-written fields: free text that may already end with its own mark. (`reason` and
// `why` are left out: across src/ they are Orchid's own wording, written without a closing mark.)
const GLUED = /\$\{[\w.(]*\b(text|serves_purpose|servesPurpose|answer|sentence|description|title)\)?\}(`\s*:\s*""\})?[?.](?=[\s`"'<$]|$)/;
// Hits that are fine, with why: "file ${field}" -> reason.
const ALLOWED: Record<string, string> = {
  "src/authority/writes.ts ${t.text}": "a shell word from the command, not prose",
  "src/authority/bash.ts ${hidden.text}": "a shell word from the command, not prose",
  "src/streams/land.ts ${said.text}": "Orchid's own CI wording, built without a closing mark",
  "src/cli/undo.ts ${text}": "echoes the time the owner typed, so they see exactly what was not understood",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
}

describe("no sentence builder glues a mark straight after agent text (#543 class guard)", () => {
  it("every ? or . after an interpolated agent-text field goes through sentence(), or is allow-listed with a reason", () => {
    const root = path.resolve(__dirname, "../..");
    const hits = sources(path.join(root, "src")).flatMap((file) => {
      const rel = path.relative(root, file).split(path.sep).join("/");
      return readFileSync(file, "utf8").split("\n").flatMap((line, i) => {
        const glued = [...line.matchAll(new RegExp(GLUED.source, "g"))].filter((m) => !ALLOWED[`${rel} ${m[0].replace(/(`[^}]*\})?[?.]$/, "")}`]);
        return glued.map((m) => `${rel}:${i + 1}: ${m[0]}`);
      });
    });
    expect(hits).toEqual([]);
  });

  it("the guard does see a glued mark (its legitimate counterpart passes)", () => {
    expect(GLUED.test('`Accept the goal${p.text ? `: ${p.text}` : ""}?`')).toBe(true);
    expect(GLUED.test("`It serves the purpose by: ${p.serves_purpose}.`")).toBe(true);
    expect(GLUED.test("`It serves the purpose by: ${sentence(p.serves_purpose)}`")).toBe(false);
    expect(GLUED.test("`${archive.text}.zip`")).toBe(false);
  });
});
