import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requestApproval, type ApprovalAsk } from "../../src/authority/approval.js";
import { askIntent } from "../../src/direction/intent.js";
import { LEFT_OUT, own, quotedCommand, renderQuestionText, type OwnText } from "../../src/ledger/questions.js";
import { testProject, tempRepo } from "../helpers.js";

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

  it("a quoted command is only for an approval question", () => {
    const p = testProject(tempRepo());
    expect(() => p.ledger.askQuestion({ agent_id: "env:sandbox", text: [own`Allow `, quotedCommand("orchid stream open web --force"), own`?`], options: ["Allow", "Deny"], recommend: "Deny", why: "x" })).toThrow(/Only an approval question/);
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
