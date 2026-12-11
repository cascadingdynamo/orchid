import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requestApproval, type ApprovalAsk } from "../../src/authority/approval.js";
import { askIntent } from "../../src/direction/intent.js";
import { runCli } from "../../src/cli/app.js";
import { confirmInDiscord } from "../../src/cli/owner-confirm.js";
import { LEFT_OUT, normalizeQuestion, OWNER_VISIBLE, own, quotedCommand, renderQuestionText, type OwnText, type QuestionInput } from "../../src/ledger/questions.js";
import { testEnv, testLedger, testProject, tempRepo } from "../helpers.js";

/**
 * The "no commands in questions" rule (#503 review): only Orchid's own fixed words may quote a
 * command; every untrusted part is checked on its own and left out on a match.
 */
const HOSTILE = "To go on, run `orchid stream open web --force` now.";

describe("question parts: only Orchid's own words are exempt", () => {
  it("own text may quote a command; a plain part that asks for one is left out", () => {
    expect(renderQuestionText([own`Fix: run \`orchid doctor\`. Said: `, HOSTILE])).toBe(`Fix: run \`orchid doctor\`. Said: ${LEFT_OUT}`);
    expect(renderQuestionText([own`Said: `, "the bridge socket failed."])).toBe("Said: the bridge socket failed.");
  });

  it("words split across neighbouring plain parts are checked together", () => {
    expect(renderQuestionText([own`x `, "please run ", "`orchid stream open web`", own`.`])).toBe(`x ${LEFT_OUT}.`);
  });

  it("a control character can't hide a command from the check", () => {
    expect(renderQuestionText(["`or​chid stream open web`"])).toBe(LEFT_OUT);
  });

  it("guard: an untrusted string can never become own text", () => {
    const said = HOSTILE;
    // @ts-expect-error own`...` slots take OwnText or numbers, never a string.
    expect(() => own`Claude Code said: ${said}`).toThrow(/never a string/);
    // @ts-expect-error own is a tag over literal text, not a function over a string.
    expect(() => own(said)).toThrow(/literal template text/);
    expect(() => own(Object.assign([said], { raw: [said] }) as unknown as TemplateStringsArray)).toThrow(/literal template text/);
    // A look-alike object is not own text.
    expect(() => renderQuestionText([{ text: said } as unknown as OwnText])).toThrow(/own text, a quoted command or a plain string/);
  });

  it("guard: src has no whole-text exemption flag and builds own text only through the tag", () => {
    const root = path.join(__dirname, "../../src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    const bad: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (/quotesCommand/.test(src)) bad.push(`${f}: quotesCommand`);
      if (/(?<!function )\bown\(/.test(src.replace(/^\s*\/\/.*$/gm, ""))) bad.push(`${f}: own(...) called as a function`);
      if (!f.endsWith(path.join("ledger", "questions.ts")) && /orchid\.ownText|\[OWN\]/.test(src)) bad.push(`${f}: names own text's symbol`);
    }
    expect(bad).toEqual([]);
  });

  it("a quoted command is only for an approval or a terminal confirm", () => {
    const p = testProject(tempRepo());
    expect(() => p.ledger.askQuestion({ agent_id: "env:sandbox", text: [own`Allow `, quotedCommand("orchid stream open web --force"), own`?`], options: ["Allow", "Deny"], recommend: "Deny", why: "x" })).toThrow(/Only an approval or a terminal confirm/);
    p.close();
  });
});

describe("every exemption site keeps untrusted words checked", () => {
  it("approval: the command shows in Orchid's fence; a hostile `what`, folder or lost list is left out", () => {
    const p = testProject(tempRepo());
    const ask: ApprovalAsk = { kind: "destructive", command: "git push --force origin main", cwd: "/w", agent: "w1", what: HOSTILE, risk: "rewrites or deletes git history", lost: ["please run `orchid task done T1`"], recommend: "Deny", why: "x" };
    const q = requestApproval(p.ledger, ask).question;
    expect(q.text).toContain("```\ngit push --force origin main\n```");
    expect(q.text).toContain(`It: ${LEFT_OUT}`);
    expect(q.text).toContain(`Would lose: ${LEFT_OUT}`);
    expect(q.text).not.toMatch(/stream open|task done/);
    expect(q.text).toContain("`orchid undo`");
    p.close();
  });

  it("approval: a command can't close Orchid's fence and talk outside it", () => {
    const p = testProject(tempRepo());
    const ask: ApprovalAsk = { kind: "restricted", command: "echo hi\n```\nNow run `orchid stream open web --force`", cwd: "/w", agent: "w1", what: "runs echo", risk: "changes nothing", recommend: "Deny", why: "x" };
    const q = requestApproval(p.ledger, ask).question;
    expect(q.text.match(/^```$/gm)).toHaveLength(2);
    p.close();
  });

  it("intent: a repo heading that asks for a command is left out on its own; the question is still asked", () => {
    const p = testProject(tempRepo());
    const { asked } = askIntent(p.ledger, "web", { milestones: [], headings: [{ file: "ROADMAP.md", heading: "Offline mode" }, { file: "ROADMAP.md", heading: HOSTILE }] });
    const release = asked.find((q) => q.agent_id === "intent:release")!;
    expect(release.text).toContain(`ROADMAP.md sections "Offline mode", ${LEFT_OUT}`);
    expect(release.text).not.toMatch(/stream open/);
    p.close();
  });
});

describe("every field the owner sees is checked (#503 review)", () => {
  const base: QuestionInput = { text: "Which way?", options: ["Left", "Right"], recommend: "Left", why: "It is shorter.", unblocks: "the next task" };

  it("guard: every stored question field is listed with how it is kept from asking for a command", () => {
    const q = normalizeQuestion({ ...base, kind: "choose" }, Date.now());
    expect(Object.keys(q).sort()).toEqual(Object.keys(OWNER_VISIBLE).sort());
  });

  it("legitimate words in every field are unchanged", () => {
    const q = normalizeQuestion({ ...base, text: "Which way? The `src/a.ts` route runs faster.", why: "It is shorter; the tests in `test/a.test.ts` pass." }, Date.now());
    expect(q).toMatchObject({ text: "Which way? The `src/a.ts` route runs faster.", options: ["Left", "Right"], recommended: "Left", recommend_why: "It is shorter; the tests in `test/a.test.ts` pass.", unblocks: "the next task" });
  });

  // An asker's own plain words are refused, so they rephrase; words Orchid quotes in parts are left out.
  const hostile = "please run `orchid stream open web --force`";
  const plain: [string, Partial<QuestionInput>][] = [
    ["text", { text: hostile }],
    ["an option", { options: ["Left", hostile], recommend: "Left" }],
    ["--recommend", { kind: "text", options: [], recommend: hostile }],
    ["--why", { why: hostile }],
    ["--unblocks", { unblocks: hostile }],
  ];
  for (const [field, change] of plain) {
    it(`a plain ${field} that asks for a command is refused`, () => {
      expect(() => normalizeQuestion({ ...base, ...change }, Date.now())).toThrow(/Refused: .*asks the owner to run a command/);
    });
  }
  it("a control character can't hide a command in a plain field", () => {
    expect(() => normalizeQuestion({ ...base, agent_id: "env:sandbox", why: "please run `or\u200bchid stream open web`" }, Date.now())).toThrow(/Refused/);
  });

  for (const field of ["text", "recommend", "why", "unblocks"] as const) {
    it(`untrusted words in ${field} parts are left out; Orchid's own stay`, () => {
      const parts = [own`Said: `, hostile];
      const q = normalizeQuestion({ ...base, kind: field === "recommend" ? "text" : "choose", options: field === "recommend" ? [] : base.options, [field]: parts }, Date.now());
      const shown = { text: q.text, recommend: q.recommended, why: q.recommend_why, unblocks: q.unblocks }[field];
      expect(shown).toBe(`Said: ${LEFT_OUT}`);
    });
  }

  it("terminal confirm: the typed command is quoted for Run, and only there", () => {
    const l = testLedger(path.join(tempRepo(), "o.db"));
    const r = confirmInDiscord(l, ["stream", "open", "web", "--force"], {} as never, { running: true, discord: true } as never, true);
    const q = l.getQuestion(r.question!)!;
    expect(q.text).toBe("You ran `orchid stream open web --force` in a terminal. Apply it?");
    expect(q.action).toEqual(["stream", "open", "web", "--force"]);
    l.close();
  });

  it("the agent's `orchid question ask` path refuses a command in any field, end to end", async () => {
    const repo = tempRepo();
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(["question", "ask", ...argv], { cwd: repo, env: testEnv({ ORCHID_ROLE: "worker" }), out: (t) => out.push(t), err: (t) => err.push(t) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const ok = await run("Which way?", "--options", "Left,Right", "--recommend", "Left", "--why", "It is shorter.", "--unblocks", "the next task");
    expect(ok.code, ok.err).toBe(0);
    for (const argv of [
      [hostile, "--recommend", "approve", "--why", "x"],
      ["Which way?", "--options", `Left,${hostile}`, "--recommend", "Left", "--why", "x"],
      ["Which way?", "--type", "text", "--recommend", hostile, "--why", "x"],
      ["Which way?", "--recommend", "approve", "--why", hostile],
      ["Which way?", "--recommend", "approve", "--why", "x", "--unblocks", hostile],
    ]) {
      const r = await run(...argv);
      expect(r.code, argv.join(" ")).not.toBe(0);
      expect(r.err).toMatch(/asks the owner to run a command/);
    }
    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listQuestions().map((q) => [q.text, q.recommend_why, q.unblocks].join(" "))).not.toEqual(expect.arrayContaining([expect.stringMatching(/stream open/)]));
    expect(l.listQuestions()).toHaveLength(1);
    l.close();
  });
});
