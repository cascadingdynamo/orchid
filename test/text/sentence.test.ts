import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { proposeGoal, askPieces, goalPieceId, getPiece } from "../../src/direction/plan-pieces.js";
import { setGoal } from "../../src/direction/goals.js";
import { OWNER } from "../../src/authority/index.js";
import { applyIntent, askIntent } from "../../src/direction/intent.js";
import { firstPlanSection } from "../../src/orchestrator/prompt.js";
import { ownerDecisions } from "../../src/supervisor/owner-decisions.js";
import { appendStop, sentence } from "../../src/text/sentence.js";
import { tempDir, tempRepo, testLedger } from "../helpers.js";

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
    // The whole run of ? and ! stays, and fullwidth marks count as marks.
    ["really?!", "really?!"],
    ["終わり。", "終わり."],
    ["本当？", "本当？"],
    // Space before a mark that gives way goes with it.
    ["keep ;", "keep."],
  ])("%j as a statement gives %j", (text, want) => {
    expect(sentence(text)).toBe(want);
  });

  it("fullwidth marks give way to the asked mark too", () => {
    expect(sentence("終わり。", "?")).toBe("終わり?");
    expect(sentence("本当！", "?")).toBe("本当?");
  });

  it("keeps punctuation inside the text and only touches its end", () => {
    expect(sentence("v1.2 ships. Then docs.", "?")).toBe("v1.2 ships. Then docs?");
    expect(sentence("", "?")).toBe("?");
  });
});

describe("appendStop never alters the owner's words or text a model reads (#543 review)", () => {
  it.each([
    ["Use `cd ..`", "Use `cd ..`\n"],
    ["move it to ../..", "move it to ../.."],
    ["x = 1;", "x = 1;."],
    ["Yes...", "Yes..."],
    ["Use the list:", "Use the list:."],
    ["Ship it", "Ship it."],
    ["Ship it.", "Ship it."],
    ["Ship it?!", "Ship it?!"],
    ['he said "go."', 'he said "go."'],
    ["終わり。", "終わり。"],
    ["Ship it   ", "Ship it."],
    ["Release:\n```\nnpm run build\n```", "Release:\n```\nnpm run build\n```\n"],
    ["line one\nline two", "line one\nline two\n"],
  ])("%j gives %j", (text, want) => {
    expect(appendStop(text)).toBe(want);
  });

  it("the display form, by contrast, re-punctuates agent text", () => {
    expect(sentence("x = 1;")).toBe("x = 1.");
    expect(sentence("Yes...")).toBe("Yes.");
  });
});

describe("the owner's answers reach the model verbatim (#543 review)", () => {
  const ANSWERS = ["Use `cd ..`", "move it to ../..", "x = 1;", "Yes...", "Use the list:"];

  it("ownerDecisions quotes each answer unchanged", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    for (const a of ANSWERS) {
      const q = ledger.askQuestion({ agent_id: "orchestrator", text: "How?", kind: "text" } as never);
      ledger.answerQuestion(q.id, a, OWNER);
    }
    const text = ownerDecisions(ledger, "orchid", 0, Date.now()).text;
    for (const a of ANSWERS) expect(text).toContain(`): ${a}`);
    expect(text).toContain("): Use the list:.");
    expect(text).toContain("): x = 1;.");
    expect(text).not.toContain("Use `cd `");
  });

  it("the first plan section keeps the release answer and out of scope unchanged, code fence closed", () => {
    const repo = tempRepo();
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const asked = askIntent(ledger, "app", { headings: [], milestones: [], purpose: undefined }).asked;
    const q = (kind: string) => asked.find((x) => x.agent_id === `intent:${kind}`)!;
    const release = "Ship the build:\n```\nnpm run build\n```";
    ledger.answerQuestion(q("release").id, release, OWNER);
    ledger.answerQuestion(q("out-of-scope").id, "move it to ../..", OWNER);
    applyIntent(ledger, path.join(repo, "ROADMAP.md"), OWNER, "approvals");
    const text = firstPlanSection(ledger, "orchid", undefined).join("\n");
    expect(text).toContain(`next release: ${release}\n`);
    expect(text).not.toContain("```.");
    expect(text).toContain("(plan no work for it): move it to ../..\n");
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

describe("a goal's name is never re-punctuated, only the agent's text (#543 review)", () => {
  it("pieceAsk and setGoal leave the quoted name as given", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    proposeGoal(ledger, { name: "Ship it!", text: "One script." }, "orchestrator");
    askPieces(ledger);
    expect(ledger.getQuestion(getPiece(ledger, goalPieceId("Ship it!"))!.question!)!.text.split("\n")[0]).toBe('Accept the goal "Ship it!": One script?');
    const other = testLedger(path.join(tempDir(), "orchid.db"));
    setGoal(other, "Ship it!", {}, { owner: false, actor: "orchestrator" });
    expect(other.listQuestions("open")[0]!.text).toMatch(/^Make "Ship it!" a release goal\? Work/);
  });
});

// Builders of text a model reads, or that quotes the owner: they use appendStop, never sentence().
const MODEL_INPUT = ["src/orchestrator/prompt.ts", "src/supervisor/owner-decisions.ts", "src/cli/honesty.ts", "src/cli/app.ts", "src/ledger/plans.ts", "src/maintenance/sweep.ts"];

describe("model-input builders never re-punctuate text (#543 review class guard)", () => {
  it("none of them calls sentence(); they use appendStop()", () => {
    const root = path.resolve(__dirname, "../..");
    for (const rel of MODEL_INPUT) {
      const src = readFileSync(path.join(root, rel), "utf8");
      expect(/\bsentence\(/.test(src), `${rel} calls sentence()`).toBe(false);
      expect(src, rel).toContain("appendStop(");
    }
  });
});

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
