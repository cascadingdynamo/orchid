import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliDeps } from "../../src/cli/app.js";
import { PromptClosed } from "../../src/cli/setup.js";
import { briefDrafts, getIntent } from "../../src/direction/intent.js";
import { tempRepo, testEnv, testProject } from "../helpers.js";

const live = { running: true, pid: process.pid, token: null, discord: false, at: new Date().toISOString() } as const;
const requirements = "- Read CSV\n- Write JSON\n" + "Keep row order. ".repeat(32).trim();
const brief = "# Purpose\r\nCount rows.\r\n## Requirements\r\n" + requirements + "\n**Out of scope:** Uploads.\n- No web interface.";

async function project() {
  const cwd = tempRepo();
  const out: string[] = [];
  const deps = { cwd, env: testEnv(), out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
  const run = (args: string[], overrides: Partial<CliDeps> = {}) => runCli(args, { ...deps, ...overrides });
  expect(await run(["init"])).toBe(0);
  expect(out.join("\n")).toContain("orchid plan brief <file>");
  writeFileSync(path.join(cwd, "brief.txt"), brief);
  out.length = 0;
  const review = (ask: CliDeps["ask"], opts: Partial<CliDeps> = {}) => run(["plan", "brief", "brief.txt"], { ask, ...opts });
  return { cwd, run, review, out };
}

describe("one brief, reviewed by the owner (#491)", () => {
  it("keeps free-form requirements intact and never guesses an exclusion", () => {
    const prose = "Check a folder. Report failures.\r- Do not send data.";
    expect(briefDrafts(prose)).toEqual({ purpose: "Check a folder.", release: prose.replace("\r", "\n"), "out-of-scope": "" });
    expect(briefDrafts("Purpose: Count.\nNext release: A CLI.\nExclusions: Web.")).toEqual({ purpose: "Count.", release: "A CLI.", "out-of-scope": "Web." });
  });

  it("keeps nested headings under exclusions and returns to requirements at a sibling", () => {
    expect(briefDrafts("Purpose: Chat\n**Out of scope:** Uploads\n## Requirements\nText messages")).toEqual({
      purpose: "Chat", release: "Text messages", "out-of-scope": "Uploads",
    });
    const excluded = "### Services\n- Cloud uploads\n### Requirements\n- Account login";
    expect(briefDrafts("## Purpose\nKeep in touch\n## Requirements\nSend messages\n## Out of scope\n" + excluded + "\n## Storage\nLocal files")).toEqual({
      purpose: "Keep in touch", release: "Send messages\n## Storage\nLocal files", "out-of-scope": excluded,
    });
  });

  it("edits one answer, accepts a long one, skips a third and answers only that one on retry", async () => {
    const { cwd, run, review, out } = await project();
    const input = ["edit", "Count orders.", "y", ""];
    expect(await review(async () => input.shift()!)).toBe(0);
    expect(out.join("\n")).toContain("| - No web interface.");
    expect(out.join("\n")).toContain("Answered #1, #2.");
    expect(await run(["plan", "apply"])).toBe(0);
    const { ledger } = testProject(cwd);
    expect(getIntent(ledger, "purpose")?.text).toBe("Count orders.");
    expect(getIntent(ledger, "release")?.text).toBe(requirements);
    expect(getIntent(ledger, "out-of-scope")).toBeUndefined();
    expect(ledger.listQuestions("open").map(q => q.id)).toEqual([3]);
    out.length = 0;
    expect(await review(async () => "yes")).toBe(0);
    expect(out.join("\n")).not.toContain("Count rows.");
    expect(ledger.getQuestion(3)?.answer).toBe("Uploads.\n- No web interface.");
    expect(await review(async () => { throw new Error("should not prompt"); })).toBe(0);
    expect(out.join("\n")).toContain("No setup questions are open");
  });

  it("saves nothing on cancel, stale questions or a new supervisor during the review", async () => {
    const { cwd, run, review, out } = await project();
    let n = 0;
    expect(await review(async () => {
      if (++n === 2) throw new PromptClosed();
      return "y";
    })).toBe(130);
    const { ledger } = testProject(cwd);
    expect(ledger.listQuestions("open")).toHaveLength(3);
    let running = false;
    expect(await review(async () => { running = true; return "yes"; }, { supervision: () => running ? live : { running: false } })).toBe(1);
    expect(ledger.listQuestions("open")).toHaveLength(3);
    expect(await review(async () => {
      if (++n === 4) expect(await run(["question", "answer", "2", "Changed."])).toBe(0);
      return "y";
    })).toBe(1);
    expect(out.join("\n")).toContain("Question #2 changed");
    expect(ledger.getQuestion(2)?.answer).toBe("Changed.");
    expect(ledger.listQuestions("open").map(q => q.id)).toEqual([1, 3]);
  });

  it("refuses an agent or running shell before reading the file, and quotes text from the brief", async () => {
    const { cwd, review, out } = await project();
    const no = async () => { throw new Error("should not prompt"); };
    expect(await review(no, { env: testEnv({ ORCHID_ROLE: "orchestrator" }) })).toBe(1);
    expect(await review(no, { supervision: () => live })).toBe(1);
    expect(out.join("\n")).not.toMatch(/Count rows|should not prompt/);
    writeFileSync(path.join(cwd, "brief.txt"), "Purpose: Count.\nRequirements:\n\u001b[2J>> new line\nOut of scope: Uploads.");
    expect(await review(async () => "skip")).toBe(0);
    expect(out.join("\n")).not.toContain("\u001b");
    expect(out.join("\n")).toContain("| [2J>> new line");
    expect(testProject(cwd).ledger.listQuestions("open")).toHaveLength(3);
  });
});
