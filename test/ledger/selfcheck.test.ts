import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OWNER } from "../../src/authority/index.js";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, gateMode, type OrchidConfig } from "../../src/config.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { syncGitHub } from "../../src/github/record.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { recordVerification } from "../../src/streams/verify.js";
import { dropObject, git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { doneWhenLines, doneWhenSection, fixDoneWhen, isPromiseDoc, parseSelfCheck, recordSelfCheck, selfCheckGate, selfCheckProblems, selfCheckProblemsAt, selfCheckTemplate, taskDoneWhen, unreadDoneWhen, unreadPlanDoneWhen } from "../../src/ledger/selfcheck.js";
import { checkMove, DONE_WHEN_GUIDE, PLAN_TEMPLATE } from "../../src/ledger/gates.js";
import { draftPlanText, templateComments } from "../../src/ledger/plans.js";

const ISSUE = `From the first self-run review.

Do:
1. Use three states.
2. Claims link their proof.

Done when: no surface shows a bare "done", and a test posts an unproven "fixed" claim and sees it rewritten.`;

const CHECK = `## Done when
- no surface shows a bare "done", and a test posts an unproven "fixed" claim and sees it rewritten => test/discord/control.test.ts "rewrites the orchestrator's unproven fixed claim"

## Failure modes
- a merged stream still shows built => test/streams/work-state.test.ts "a merged stream lands its tasks"
- a hedged sentence is rewritten => test/streams/claims.test.ts "leaves alone"
- the forum runs out of tags => test/streams/work-state.test.ts "forum tags"

## Doc promises
- docs/guide/honesty.md: done shows as built => test/streams/work-state.test.ts "STATE.md"
`;

describe("the done self-check", () => {
  it("keeps similar acceptance ids distinct and requires proof in place of the template prompt", () => {
    const lines = doneWhenLines("## **Acceptance criteria:**\n- AC1: logs every import error with the row number\n- AC2: logs every export error with the row number\n");
    expect(lines).toHaveLength(2);
    const check = parseSelfCheck(selfCheckTemplate(lines, []));
    expect(selfCheckProblems(check, lines, [])[0]).toMatch(/AC1:.*AC2:/);
    check.doneWhen[0]!.proof = "test/import.ts";
    expect(selfCheckProblems(check, lines, [])[0]).toContain("AC2:");
    check.doneWhen[1]!.proof = "test/export.ts";
    check.failureModes = [{ text: "error lacks row data", proof: "test/missing.ts" }];
    expect(selfCheckProblems(check, lines, [])).toEqual([]);
  });

  it("finds Done when lines in an issue body and under a plan heading", () => {
    expect(doneWhenLines(ISSUE)).toEqual(['no surface shows a bare "done", and a test posts an unproven "fixed" claim and sees it rewritten']);
    expect(doneWhenLines("# T1\n\n## Done when\n- sums two numbers\n- rejects strings\n\n## Files\nx\n")).toEqual(["sums two numbers", "rejects strings"]);
    expect(doneWhenLines("```\nDone when: inside code\n```")).toEqual([]);
  });

  it("is complete when every Done when line has a proof, three failures have tests, and each changed doc is pinned", () => {
    const check = parseSelfCheck(CHECK);
    expect(check.failureModes).toHaveLength(3);
    expect(check.docPromises[0]).toEqual({ doc: "docs/guide/honesty.md", text: "done shows as built", proof: 'test/streams/work-state.test.ts "STATE.md"' });
    expect(selfCheckProblems(check, doneWhenLines(ISSUE), ["docs/guide/honesty.md"])).toEqual([]);
  });

  it("names each unmapped Done when line, a short list of failure modes, and unpinned docs", () => {
    const check = parseSelfCheck("## Done when\n- sums two numbers =>\n## Failure modes\n- overflow => t1\n");
    expect(selfCheckProblems(check, ["sums two numbers", "rejects strings"], ["docs/guide/sum.md"])).toEqual([
      'these "Done when" lines have no test or command: "sums two numbers", "rejects strings"',
      'these changed docs have no promise pinned by a test (or "no promise changed: <why>"): docs/guide/sum.md',
    ]);
    expect(selfCheckProblems(parseSelfCheck("## Done when\n- adds => t1\n## Failure modes\n- overflow =>\n"), ["adds"], [])).toEqual(['it names no likely way the change fails with a test (for a trivial change: "none credible: <why>")']);
    expect(selfCheckProblems(undefined, ["adds"], [])).toEqual(["no self-check is recorded"]);
  });

  it("a self-check entry covers a Done when line only when it holds the line or most of its words, not one word of it", () => {
    const line = "sums two numbers and rejects strings";
    const covered = (entry: string) => selfCheckProblems(parseSelfCheck(`## Done when\n- ${entry} => t1\n## Failure modes\n- none credible: tiny\n`), [line], []).length === 0;
    expect(covered(line)).toBe(true);
    expect(covered(`Sums two numbers, and rejects strings (both)`)).toBe(true);
    // Reworded but keeping two thirds of the line's words.
    expect(covered("sums two numbers, rejects strings")).toBe(true);
    // One word, or half the line, is not the line.
    expect(covered("sums")).toBe(false);
    expect(covered("strings")).toBe(false);
    expect(covered("sums two numbers")).toBe(false);
  });

  it("an honest reword still covers its line: word endings, small words and joined words don't count against it (#191)", () => {
    const covers = (line: string, entry: string) => selfCheckProblems(parseSelfCheck(`## Done when\n- ${entry} => t1\n## Failure modes\n- none credible: tiny\n`), [line], []).length === 0;
    // Endings and small words: shows/showing, tasks/task, the/a.
    expect(covers("the status line shows built tasks", "status line showing the built task")).toBe(true);
    expect(covers("logs each refused move", "each refused move is logged")).toBe(true);
    // Slashes and dashes split words.
    expect(covers("a merge/rebase keeps the lock-file", "merge or rebase keeps the lock file")).toBe(true);
    expect(covers("the board — and the dashboard — show it", "board and dashboard show it")).toBe(true);
    // One word in four may change in a longer line; words ending in "nt" (event, agent) are no negation.
    expect(covers("posts one event per refused move", "posts one alert per refused move")).toBe(true);
    expect(covers("doesn't post twice", "does not post twice")).toBe(true);
  });

  it("a friendlier match does not loosen the check (#191, #285)", () => {
    const covers = (line: string, entry: string) => selfCheckProblems(parseSelfCheck(`## Done when\n- ${entry} => t1\n## Failure modes\n- none credible: tiny\n`), [line], []).length === 0;
    // Dropping a clause is not a reword: three of six content words are missing here.
    expect(covers("the parser rejects a bad token and logs the line", "parser rejects bad token")).toBe(false);
    // A three-word line needs all three; small words never stand in for a content word.
    expect(covers("adds a flag to the command", "adds the flag")).toBe(false);
    // A negation in the line must be in the entry: "deletes a branch" proves the opposite.
    expect(covers("never deletes an unmerged branch", "deletes an unmerged branch")).toBe(false);
    expect(covers("never deletes an unmerged branch", "an unmerged branch is never deleted")).toBe(true);
    // One- and two-word lines stay exact: no endings stripped.
    expect(covers("rejects strings", "rejecting strings")).toBe(false);
    expect(covers("rejects strings", "it rejects strings")).toBe(true);
  });

  it("negation parity is checked before the copied-line shortcut, in both directions (#191)", () => {
    const covers = (line: string, entry: string) => selfCheckProblems(parseSelfCheck(`## Done when\n- ${entry} => t1\n## Failure modes\n- none credible: tiny\n`), [line], []).length === 0;
    // The entry holds the line word for word, but its negation turns the claim around.
    expect(covers("deletes an unmerged branch", "never deletes an unmerged branch")).toBe(false);
    expect(covers("shows the warning", "does not show the warning")).toBe(false);
    expect(covers("shows the warning", "no, shows the warning")).toBe(false);
    expect(covers("pushes the branch", "pushes the branch without checks")).toBe(false);
    expect(covers("stops the agent", "don't stop the agent")).toBe(false);
    expect(covers("deletes", "never deletes")).toBe(false);
    // And the other way: the line's negation must be in the entry.
    expect(covers("never deletes an unmerged branch", "deletes an unmerged branch")).toBe(false);
    expect(covers("does not show the warning", "shows the warning")).toBe(false);
    expect(covers("no warning", "warning")).toBe(false);
    expect(covers("ships without checks", "ships checks")).toBe(false);
    expect(covers("don't stop the agent", "stop the agent")).toBe(false);
    // Matching negations still cover, copied or reworded.
    expect(covers("never deletes an unmerged branch", "it never deletes an unmerged branch")).toBe(true);
    expect(covers("don't stop the agent", "do not stop the agent")).toBe(true);
    // Curly, modifier, fullwidth and backtick apostrophes are the same apostrophe.
    for (const q of ["\u2019", "\u2018", "\u02BC", "\uFF07", "`"]) {
      expect(covers(`don${q}t stop the agent`, "stop the agent")).toBe(false);
      expect(covers("stop the agent", `don${q}t stop the agent`)).toBe(false);
      expect(covers("stops the agent", `can${q}t stop the agent`)).toBe(false);
      expect(covers(`doesn${q}t post twice`, "does not post twice")).toBe(true);
    }
    // Typographic dashes and quotes split and strip like the ASCII ones.
    expect(covers("reads re-run results", "reads re\u2011run results")).toBe(true);
    expect(covers("shows \"x\" and y", "shows \u201Cx\u201D and y")).toBe(true);
    expect(covers("ships without checks", "ships without checks, as before")).toBe(true);
  });

  it("the selfcheck command and its doc ask for failures in proportion, not a fixed three (#140)", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    for (const f of ["src/cli/honesty.ts", "docs/guide/commands.md"]) {
      const text = readFileSync(path.join(root, f), "utf8");
      expect(text, f).toMatch(/self-check: each Done when line[^\n]*in proportion to it/);
      expect(text, f).not.toMatch(/three likeliest/);
    }
  });

  it("failure modes are proportionate: one is enough, and a trivial change may say none credible with a reason (#140)", () => {
    const base = "## Done when\n- sum works => t1\n## Failure modes\n";
    expect(selfCheckProblems(parseSelfCheck(base + "- overflow => t1\n"), ["sum works"], [])).toEqual([]);
    expect(selfCheckProblems(parseSelfCheck(base + "- none credible: a typo in a log line\n"), ["sum works"], [])).toEqual([]);
    // The reason is required, and nothing at all is still a finding.
    expect(selfCheckProblems(parseSelfCheck(base + "- none credible:\n"), ["sum works"], [])).toHaveLength(1);
    expect(selfCheckProblems(parseSelfCheck("## Done when\n- x => t\n"), ["x"], [])).toHaveLength(1);
  });

  it("a none credible self-check still blocks a Done when line with no proof (#140)", () => {
    const check = parseSelfCheck("## Done when\n- sums two numbers =>\n## Failure modes\n- none credible: one-line change\n");
    expect(selfCheckProblems(check, ["sums two numbers"], [])).toEqual(['these "Done when" lines have no test or command: "sums two numbers"']);
  });

  it("a changed doc needs a pinned promise only when its promises changed (#140)", () => {
    const fixed = parseSelfCheck("## Done when\n- add numbers => test\n## Failure modes\n- none credible: wording\n## Doc promises\n- docs/guide/sum.md: no promise changed: reworded one sentence\n");
    expect(selfCheckProblems(fixed, ["add numbers"], ["docs/guide/sum.md"])).toEqual([]);
    const bare = parseSelfCheck("## Done when\n- add numbers => test\n## Failure modes\n- none credible: wording\n## Doc promises\n- docs/guide/sum.md: no promise changed:\n");
    expect(selfCheckProblems(bare, ["add numbers"], ["docs/guide/sum.md"])).toHaveLength(1);
  });

  it("reads the task's Done when lines from its issue as the intake saved it; decision notes are not promise docs", () => {
    const ledger = new Ledger(":memory:");
    const t = ledger.addTask({ id: "GH-83", title: "Honesty", issue: 83 });
    ledger.setSetting("github.body:83", ISSUE);
    expect(taskDoneWhen(ledger, t)).toHaveLength(1);
    expect(isPromiseDoc("docs/guide/honesty.md")).toBe(true);
    expect(isPromiseDoc("docs/decisions/2026-12-05-x.md")).toBe(false);
    expect(isPromiseDoc("CHANGELOG.md")).toBe(false);
  });
});

describe("selfcheck and close_verify block by default", () => {
  async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
    const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
    jobs.close();
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("block even in a warn-mode project, unless the project sets them itself", () => {
    expect(gateMode(DEFAULT_CONFIG, "selfcheck")).toBe("block");
    expect(gateMode(DEFAULT_CONFIG, "close_verify")).toBe("block");
    expect(gateMode({ ...DEFAULT_CONFIG, gates: { selfcheck: "warn" } }, "selfcheck")).toBe("warn");
  });

  it("an agent's reason does not pass an incomplete self-check; it asks the owner, whose yes does", async () => {
    const repo = tempRepo();
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T1", title: "Sum", status: "verifying" });
    l.close();
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const agent = { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" };
    const refused = await orchid(repo, ["task", "done", "T1", "--reason", "the tests cover it"], agent);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/A reason does not pass this gate; the owner is asked \(question #\d+\)/);
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("verifying");
    const q = l.listQuestions("open").find((x) => x.agent_id === "selfcheck:T1")!;
    expect(q.text).toMatch(/The worker says: "the tests cover it"/);
    expect(q).toMatchObject({ recommended: "Rejected", recommend_why: "Have the worker map each line to a test first." });
    // Asked once, however often the agent tries.
    l.close();
    await orchid(repo, ["task", "done", "T1", "--reason", "really"], agent);
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listQuestions().filter((x) => x.agent_id === "selfcheck:T1")).toHaveLength(1);
    l.answerQuestion(q.id, "yes", OWNER);
    l.close();
    expect((await orchid(repo, ["task", "done", "T1"], agent)).out).toBe("T1: built");
  });

  it("Done when lines are fixed when the task is planned: a worker's rewording doesn't drop the original; the orchestrator's re-plan does (#103 rule 7)", async () => {
    const repo = tempRepo();
    const plan = (done: string) =>
      writeFileSync(path.join(repo, ".orchid", "plans", "T7.md"), `# T7\n\n## Scope\nsum\n\n## Risk\nlow: small\n\n## Test plan\nunit\n\n## Files\nsrc/sum.ts\n\n## Done when\n- ${done}\n`);
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T7", title: "Sum", status: "planned" });
    l.close();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    plan("sums two numbers and rejects strings");
    const orchestrator = { ORCHID_ROLE: "orchestrator" };
    const worker = { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" };
    expect((await orchid(repo, ["task", "ready", "T7"], orchestrator)).code).toBe(0);
    const lines = () => {
      const x = new Ledger(path.join(repo, ".orchid", "orchid.db"));
      const r = taskDoneWhen(x, x.getTask("T7")!);
      x.close();
      return r;
    };
    // The worker weakens the line, even by moving the task back and readying it again.
    plan("sums two numbers");
    await orchid(repo, ["task", "update", "T7", "--status", "planned"], worker);
    await orchid(repo, ["task", "ready", "T7"], worker);
    expect(lines()).toContain("sums two numbers and rejects strings");
    // The orchestrator's re-plan replaces the fixed lines.
    await orchid(repo, ["task", "update", "T7", "--status", "planned"], orchestrator);
    expect((await orchid(repo, ["task", "ready", "T7"], orchestrator)).code).toBe(0);
    expect(lines()).toEqual(["sums two numbers"]);
  });

  it("still requires proof for an acceptance criterion removed from the plan after ready", async () => {
    const repo = tempRepo();
    await orchid(repo, ["task", "add", "T1", "Sum", "--status", "planned"]);
    const file = path.join(repo, ".orchid", "plans", "T1.md");
    const plan = "# T1\n## Scope\nsum\n## Risk\nlow\n## Test plan\nunit\n## Files\nsrc/sum.ts\n## Done when\n- sums two numbers\n";
    writeFileSync(file, plan + "## Acceptance criteria\n- AC1: sums zero\n\nFor text input\n\n- AC2: rejects strings\n## Non-goals\n- no files\n");
    expect((await orchid(repo, ["task", "ready", "T1"])).code).toBe(0);
    writeFileSync(file, plan);
    // Repeating the command isn't a re-plan.
    expect((await orchid(repo, ["task", "ready", "T1"])).code).toBe(0);
    const template = (await orchid(repo, ["task", "selfcheck", "T1", "--template"])).out;
    expect(template).toContain("AC2: rejects strings");
    expect(template).not.toContain("no files");
    await orchid(repo, ["task", "update", "T1", "--status", "running"]);
    await orchid(repo, ["task", "update", "T1", "--status", "verifying"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const check = path.join(tempDir(), "check.md");
    const record = (extra: string) => {
      writeFileSync(check, "## Done when\n- sums two numbers => test/sum.ts\n" + extra + "## Failure modes\n- none credible: simple addition\n");
      return orchid(repo, ["task", "selfcheck", "T1", "--file", check]);
    };
    const first = "- AC1: sums zero => test/zero.ts\n";
    await record(first);
    const missing = await orchid(repo, ["task", "done", "T1"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("AC2: rejects strings");
    await record(first + "- AC2: rejects strings => test/bad-input.ts\n");
    expect((await orchid(repo, ["task", "done", "T1"])).out).toBe("T1: built");
  });

  it("a caller that dropped its agent variables (unconfirmed) can't replace the fixed Done when lines (#103 rule 7)", async () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    const plan = (done: string) =>
      writeFileSync(path.join(repo, ".orchid", "plans", "T7.md"), `# T7\n\n## Scope\nsum\n\n## Risk\nlow: small\n\n## Test plan\nunit\n\n## Files\nsrc/sum.ts\n\n## Done when\n- ${done}\n`);
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T7", title: "Sum", status: "planned" });
    l.close();
    plan("sums two numbers and rejects strings");
    expect((await orchid(repo, ["task", "ready", "T7"], { ORCHID_ROLE: "orchestrator" })).code).toBe(0);
    plan("sums two numbers");
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.updateTask("T7", { status: "planned" });
    l.close();
    await orchid(repo, ["task", "ready", "T7"], { ORCHID_UNCONFIRMED: "1" });
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(taskDoneWhen(l, l.getTask("T7")!)).toContain("sums two numbers and rejects strings");
    l.close();
  });

  it("a task created straight at ready gets its Done when lines fixed at creation (#103 rule 7)", async () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    const plan = (done: string) =>
      writeFileSync(path.join(repo, ".orchid", "plans", "T8.md"), `# T8\n\n## Scope\nsum\n\n## Risk\nlow: small\n\n## Test plan\nunit\n\n## Files\nsrc/sum.ts\n\n## Done when\n- ${done}\n`);
    plan("sums two numbers and rejects strings");
    expect((await orchid(repo, ["task", "add", "T8", "Sum"])).code).toBe(0);
    // A worker weakens the plan and readies the task again: the copy from creation stands.
    plan("sums two numbers");
    const worker = { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" };
    await orchid(repo, ["task", "update", "T8", "--status", "planned"], worker);
    await orchid(repo, ["task", "ready", "T8"], worker);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T8")!.status).toBe("ready");
    expect(taskDoneWhen(l, l.getTask("T8")!)).toContain("sums two numbers and rejects strings");
    l.close();
  });

  // #141: the gates all run, then each applies its own mode, so a warn gate's reason never carries a blocking finding.
  function branchWithStaleDocs(config?: object): string {
    const repo = tempRepo();
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo });
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "doc-map.json"), JSON.stringify({ areas: [{ name: "sum", code: ["src/"], docs: ["docs/sum.md"] }] }));
    writeFileSync(path.join(repo, "docs", "sum.md"), "# Sum\n");
    if (config) writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
    git("add", ".");
    git("commit", "-q", "-m", "docs");
    git("checkout", "-q", "-b", "feat/sum");
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "sum.ts"), "export const sum = (a: number, b: number) => a + b;\n");
    git("add", ".");
    git("commit", "-q", "-m", "feat: sum");
    return repo;
  }

  it("a warn-mode docs finding with a reason does not carry the move past a blocking self-check", async () => {
    const repo = branchWithStaleDocs();
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T1", title: "Sum", status: "verifying" });
    l.close();
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const agent = { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" };
    const refused = await orchid(repo, ["task", "done", "T1", "--reason", "docs come later"], agent);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/no self-check is recorded/);
    expect(refused.err).toMatch(/A reason does not pass this gate/);
    expect(refused.err).toMatch(/Also warned: docs/);
    l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("verifying");
    l.close();
  });

  it("a warn-mode finding alone still moves with a reason", async () => {
    const repo = branchWithStaleDocs({ gates: { selfcheck: "off" } });
    let l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T1", title: "Sum", status: "verifying" });
    l.close();
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const done = await orchid(repo, ["task", "done", "T1", "--reason", "docs come later"], { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" });
    expect(done.err).toMatch(/\[docs\]: "docs come later"/);
    expect(done.out).toBe("T1: built");
  });

  it("an issue with points the verifier found unchecked stays open and asks the owner; their yes closes it, saying what was not verified", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    const n = gh.add({ title: "Tabs", labels: ["orchid"], body: "- tabs count as one column\n- errors name the column\n" }).number;
    ledger.addTask({ id: "GH-1", title: "Tabs", status: "done", issue: n });
    const run = ledger.startRun({ task_id: "GH-1", kind: "test", command: "npm test", cwd: "/r", commit_sha: "abc1234567", clean: true });
    ledger.finishRun(run.id, 0, 1);
    // The first two failed checks have it fixed without a question; the third asks.
    for (let n = 0; n < 3; n++) {
      ledger.updateTask("GH-1", { status: "done" });
      recordLanding(ledger, "GH-1", { commit: "abc1234567" });
      recordVerification(ledger, ledger.getTask("GH-1")!, { commit: "abc1234567", proof: "npm test", actor: "v1", points: [{ text: "tabs count as one column", ok: true, evidence: "tab test" }, { text: "errors name the column", ok: false, evidence: "says line only" }] }, { id: "owner", kind: "owner" });
    }
    const config: OrchidConfig = { ...DEFAULT_CONFIG, github: { repo: "me/app", label: "orchid", roadmap: false } };
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("open");
    const q = ledger.listQuestions("open").find((x) => x.agent_id === "closecheck:GH-1")!;
    expect(q.text).toMatch(/errors name the column: says line only/);
    expect(q).toMatchObject({ recommended: "Rejected", recommend_why: "Keep it open until the work does all of it." });
    ledger.answerQuestion(q.id, "yes", OWNER);
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("closed");
    expect(gh.posted.at(-1)!.body).toMatch(/Closed with 1 point\(s\) not verified on main \(the owner said yes\): "errors name the column"\.$/);
  });
});

describe("the self-check gate when git can't list what the branch changed (#293)", () => {
  it("fails closed and says why", () => {
    const repo = tempRepo();
    git(repo, "checkout", "-q", "-b", "feat/docs");
    writeFileSync(path.join(repo, "GUIDE.md"), "Promises a thing.\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "docs: guide");
    dropObject(repo, "main^{tree}");
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    const task = l.addTask({ id: "T1", title: "guide" });
    expect(selfCheckGate(l, task, repo, "main")?.reason).toMatch(/Orchid can't tell which docs changed: git could not list the files this branch changes since [0-9a-f]{7}/);
    l.close();
  });
});

// #639: the exact plan from gate run 2 (REV-mdlinkcheck-2.md). Its Done when lines sit under a
// "Done when:" lead-in line, not a heading; its Test plan says "for each Done when line".
const REV_MDLINKCHECK_2 = `# REV-mdlinkcheck-2: Heading anchors wrong for _underscore_ emphasis: valid #links reported broken

## Scope
Heading slugs are made from the heading's rendered text, as GitHub does: emphasis markers
(\`_x_\`, \`__x__\`, \`*x*\`, \`**x**\`) are removed before slugging, while underscores inside a
word (\`snake_case\`) stay, since GitHub keeps them.

Done when:
- \`## _Emphasised_ heading\` gives anchor \`emphasised-heading\`; \`## __Bold__ words\` gives \`bold-words\`.
- \`## snake_case name\` still gives \`snake_case-name\`.
- The existing 30 tests still pass.

## Risk
low. Slug function change in a stdlib CLI; no security, data or compatibility impact.

## Test plan
- Add tests in tests/test_mdlinkcheck.py for each Done when line.
- Run with \`orchid run test --task REV-mdlinkcheck-2 -- python3 -m unittest discover -s tests -v\`.

## Files
- src/mdlinkcheck/parse.py
- tests/test_mdlinkcheck.py
`;

describe("Done when parsing: inline Markdown and lead-in lines are never structure (#639)", () => {
  it("reads the exact REV-mdlinkcheck-2 plan: the three bullets under 'Done when:', not 'line' from the Test plan", () => {
    expect(doneWhenLines(REV_MDLINKCHECK_2)).toEqual([
      "`## _Emphasised_ heading` gives anchor `emphasised-heading`; `## __Bold__ words` gives `bold-words`.",
      "`## snake_case name` still gives `snake_case-name`.",
      "The existing 30 tests still pass.",
    ]);
  });

  it("keeps items that start with, contain or are entirely a code span, beside an ordinary item", () => {
    const items = [
      "`--strict` makes warnings errors",
      "a lone `-` or `*` in a span: `- * : #` stays text",
      "`## Heading` in a span is not a heading",
      "`* not a bullet`",
      "`key: value`",
      "the CLI prints `# 3 checked` at the end",
      "an ordinary item",
    ];
    for (const lead of ["## Done when", "Done when:", "**Done when:**"]) {
      expect(doneWhenLines(`# T\n\n${lead}\n${items.map((i) => `- ${i}`).join("\n")}\n\n## Files\n- a.ts\n`), lead).toEqual(items);
    }
  });

  it("a 'Done when' mid-sentence is not a Done when line; one that starts a sentence or bullet still is", () => {
    expect(doneWhenLines("- Add tests for each Done when line.\nRe-read the Done when list.")).toEqual([]);
    expect(doneWhenLines("Fix it. Done when: `orchid run test` passes.\n- Done when the CLI exits 0.\n**Done when:** the doc says so.")).toEqual([
      "`orchid run test` passes",
      "the CLI exits 0",
      "the doc says so",
    ]);
  });
});

// #650: real lead-ins from issue #251 and #242 that end in ":" before their bullets.
const ISSUE_251 = `**Done when** the mixed fixture drafts:
- web: \`npm test\` in web/;
- api: \`uv run pytest\` in api/;
- engine: \`cargo test\` in engine/;
- infra: \`terraform validate\` only, or no command;
- an install per area, and domains npm + pypi + crates;
- four areas, with the doc map;
- each command with its source.

Also:
- A change touching only web/ runs web's checks plus the integration checks, not api's or engine's (test).
`;
const ISSUE_242 = `**Done when** #256 and #257 are closed, with their behavioural tests covering:
- static per-role configuration;
- adaptive selection by complexity, risk and uncertainty;
- escalation when justified;
- no escalation for non-reasoning failures;
- work and context preserved across model changes;
- usage routing without lowering required scrutiny;
- owner overrides and backward-compatible defaults;
- recorded and observable decisions.

Earlier discussion is in the comments below.
`;

describe("Done when parsing: a lead-in sentence is never an item, and a section is never silently empty (#650)", () => {
  it("a Done when line ending in ':' opens the section: its bullets are the items, the lead-in is not", () => {
    expect(doneWhenLines(ISSUE_251)).toEqual([
      "web: `npm test` in web/;",
      "api: `uv run pytest` in api/;",
      "engine: `cargo test` in engine/;",
      "infra: `terraform validate` only, or no command;",
      "an install per area, and domains npm + pypi + crates;",
      "four areas, with the doc map;",
      "each command with its source.",
    ]);
    expect(doneWhenLines(ISSUE_242)).toHaveLength(8);
    expect(doneWhenLines(ISSUE_242)[0]).toBe("static per-role configuration;");
    for (const lead of ["Done when all of these hold:", "Done when (all hold):", "_Done when:_", "**Done when**:", "## **Done when**", "## Done when (acceptance)", "##### Done when"]) {
      expect(doneWhenLines(`${lead}\n- a works\n- b works\n\n## Files\n- x\n`), lead).toEqual(["a works", "b works"]);
    }
    // A one-line Done when with content after the colon is still a sentence item.
    expect(doneWhenLines("Done when: a works and b works.\n")).toEqual(["a works and b works"]);
  });

  it("each section ends on its own count: a flush line after a later section's first bullet ends it", () => {
    expect(doneWhenLines("## Done when\n- a\n\nFor text input\n- b\n## Notes\n- not an item")).toEqual(["a", "b"]);
    // Before #650 the end check counted items across sections, so the second section ran on into "Notes:".
    expect(doneWhenLines("## Done when\n- a\n\n## Scope\nx\n\nDone when:\nIntro line.\n- b\nNotes:\n- not an item\n")).toEqual(["a", "b"]);
    expect(doneWhenLines("## Done when\n- a\n\n## Scope\nDone when:\n- b\nNotes:\n- not an item\n")).toEqual(["a", "b"]);
  });

  it("an indented continuation line stays part of its item", () => {
    expect(doneWhenLines("Done when:\n- a works when\n  wrapped over two lines\n- b works\n")).toEqual(["a works when wrapped over two lines", "b works"]);
  });

  it("a Done when section with text but no bullet is unread; an empty section or no section is not", () => {
    expect(doneWhenSection("## Done when\nThe CLI exits 0 and prints the count.\n\n## Files\n- x\n")).toEqual({ lines: [], unread: true });
    expect(doneWhenSection("Done when:\n| check | proof |\n|---|---|\n")).toEqual({ lines: [], unread: true });
    expect(doneWhenSection(`## Done when\n${DONE_WHEN_GUIDE}\n\n## Files\n- x\n`)).toEqual({ lines: [], unread: false });
    expect(doneWhenSection("## Scope\nx\n## Files\n- x\n")).toEqual({ lines: [], unread: false });
    // Items that quote an HTML comment in code (gate run 2's REV-mdlinkcheck-2-2) stay whole.
    expect(doneWhenLines("Done when:\n- `Intro <!-- start` hides nothing after it\n- `end -->` alone is text\n")).toEqual(["`Intro <!-- start` hides nothing after it", "`end -->` alone is text"]);
  });

  it("task ready refuses a plan whose Done when section Orchid can't read, naming the plan file; the advised bullet form passes", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "plans"), { recursive: true });
    const file = path.join(dir, "plans", "T1.md");
    const ledger = new Ledger(":memory:");
    const t = ledger.addTask({ id: "T1", title: "count", status: "planned" });
    const plan = (doneWhen: string) => `# T1\n\n## Scope\nx\n\n## Done when\n${doneWhen}\n\n## Risk\nlow\n\n## Test plan\nx\n\n## Files\n- x\n`;
    writeFileSync(file, plan("The CLI exits 0 and prints the count."));
    const refused = checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready");
    expect(refused).toMatchObject({ ok: false, gate: "plan" });
    expect(refused.reason).toContain(`Write each item as a bullet under "## Done when" in ${file}`);
    // The advised form: the same item as a bullet.
    writeFileSync(file, plan("- the CLI exits 0 and prints the count"));
    expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready").ok).toBe(true);
    // An unread section beside read lines refuses too, or its text would be dropped silently (#650 re-review).
    for (const text of [
      `# T1\n\n## Scope\nx\n\nDone when:\nThe CLI exits 0 and prints.\n\n${plan("- b works")}`,
      plan("| check | proof |\n|---|---|\n| x | y |").replace("## Scope\nx", "## Scope\nDone when the thing works."),
    ]) {
      writeFileSync(file, text);
      expect(doneWhenSection(text).lines.length).toBeGreaterThan(0);
      expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready")).toMatchObject({ ok: false, gate: "plan" });
    }
    // Their advised form: every item a bullet.
    writeFileSync(file, plan("- the CLI exits 0 and prints\n- b works").replace("## Scope\nx", "## Scope\nDone when the thing works."));
    expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready").ok).toBe(true);
    // A plan with no criteria cannot pass by dropping the entire section.
    writeFileSync(file, plan("").replace("## Done when\n", ""));
    expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready")).toMatchObject({ gate: "plan", reason: expect.stringContaining("Done when") });
    for (const empty of ["", DONE_WHEN_GUIDE, "- [ ]", "- <!-- example -->", "- TBD", "- ...", "- AC1", "- AC1: ..."]) {
      writeFileSync(file, plan(empty) + "\n## Acceptance criteria\n- AC1: counts words\n");
      expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready"), empty).toMatchObject({ gate: "plan", reason: expect.stringContaining("Done when") });
    }
  });

  it("an empty set of criteria cannot pass the self-check, even with an invented mapping", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    const plan = path.join(repo, ".orchid", "plans", "T1.md");
    // A plan left by an older Orchid, with no usable criteria.
    writeFileSync(plan, "# T1\n\n## Scope\nx\n\n## Done when\nThe CLI exits 0.\n");
    const l = new Ledger(":memory:");
    const t = l.addTask({ id: "T1", title: "count", plan_path: plan });
    const check = parseSelfCheck("## Done when\n- x => test/x.test.ts \"x\"\n## Failure modes\n- none credible: tiny\n");
    expect(unreadDoneWhen(l, t)).toContain(plan);
    expect(fixDoneWhen(l, t, true)).toBe(unreadDoneWhen(l, t));
    expect(selfCheckProblemsAt(check, taskDoneWhen(l, t), { docs: [] })).toEqual([expect.stringContaining("no completion criteria")]);
    recordSelfCheck(l, t.id, check, "worker");
    expect(selfCheckGate(l, t, repo, "main")?.reason).toContain("no completion criteria");
    // Its counterpart: a plan with a readable item still refuses an unmapped line.
    writeFileSync(plan, "# T1\n\n## Scope\nx\n\n## Done when\n- the CLI exits 0\n");
    expect(unreadDoneWhen(l, t)).toBeUndefined();
    // An unread section beside a read line is still noted, naming that only the read lines are mapped.
    writeFileSync(plan, "# T1\n\n## Scope\nDone when the CLI exits 0.\n\n## Done when\n| a | b |\n");
    expect(unreadDoneWhen(l, t)).toContain("covers only the criteria it could read");
    writeFileSync(plan, "# T1\n\n## Scope\nx\n\n## Done when\n- the CLI exits 0\n");
    expect(selfCheckGate(l, t, repo, "main")?.reason).toContain('these "Done when" lines have no test or command: "the CLI exits 0"');
  });

  it("an issue's unread Done when section is a note everywhere, never a refusal; an issue with bullets is required", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "plans"), { recursive: true });
    const file = path.join(dir, "plans", "T2.md");
    writeFileSync(file, "# T2\n\n## Scope\nx\n\n## Done when\n- x\n\n## Risk\nlow\n\n## Test plan\nx\n\n## Files\n- x\n");
    const ledger = new Ledger(":memory:");
    const u = ledger.addTask({ id: "T2", title: "count", status: "planned", issue: 9, plan_path: file });
    ledger.setSetting("github.body:9", "## Done when\nThe CLI exits 0.\n");
    expect(unreadDoneWhen(ledger, u)).toContain("issue #9");
    expect(unreadPlanDoneWhen("T2", file, readFileSync(file, "utf8"))).toBeUndefined();
    const check = parseSelfCheck("## Done when\n- x => t\n## Failure modes\n- none credible: tiny\n");
    expect(selfCheckProblemsAt(check, taskDoneWhen(ledger, u), { docs: [] })).toEqual([]);
    // Its counterpart: the issue's bullet is read and must be mapped.
    ledger.setSetting("github.body:9", "## Done when\n- the CLI exits 0\n");
    expect(unreadDoneWhen(ledger, u)).toBeUndefined();
    expect(selfCheckProblemsAt(check, taskDoneWhen(ledger, u), { docs: [] })[0]).toContain('"the CLI exits 0"');
  });

  it("a multi-line comment in the section is not text; a bullet ending in ':' is an item with its continuation", () => {
    expect(doneWhenSection("## Done when\n<!--\nguide\n-->\n\n## Files\n- x\n")).toEqual({ lines: [], unread: false });
    expect(doneWhenSection("## Done when\n<!-- guide\nmore -->\n- a works\n")).toEqual({ lines: ["a works"], unread: false });
    // Beside it: real text after the comment is still unread.
    expect(doneWhenSection("## Done when\n<!--\nguide\n-->\nThe CLI exits 0.\n")).toEqual({ lines: [], unread: true });
    // A comment never closed before the section ends hid its items: unread, so ready refuses.
    expect(doneWhenSection("## Done when\n<!-- guide\n- a works\n- b works\n\n## Risk\nlow\n")).toEqual({ lines: [], unread: true });
    expect(doneWhenSection("## Done when\n<!-- guide\n- a works\n")).toEqual({ lines: [], unread: true });
    // Text after `-->` on the same line is content, not part of the comment.
    expect(doneWhenSection("## Done when\n<!-- x --> The CLI exits 0.\n\n## Risk\nlow\n")).toEqual({ lines: [], unread: true });
    expect(doneWhenSection("## Done when\n<!-- guide\nend --> - a works\n- b works\n")).toEqual({ lines: ["a works", "b works"], unread: false });
    expect(doneWhenSection("## Done when\n<!-- x --> - a works\n")).toEqual({ lines: ["a works"], unread: false });
    expect(doneWhenLines("## Done when\n- Done when the CLI prints:\n\n      orchid ok\n- b works\n")).toEqual(["Done when the CLI prints: orchid ok", "b works"]);
    // A non-bullet line ending in ':' is still a lead-in, not an item.
    expect(doneWhenLines("Done when the CLI prints:\n- a works\n")).toEqual(["a works"]);
  });

  it("the plan template and a drafted plan both carry the one Done when section guide, with no item to map", () => {
    expect(PLAN_TEMPLATE).toContain(`## Done when\n${DONE_WHEN_GUIDE}\n`);
    const draft = draftPlanText({ id: "T1", title: "x" } as never);
    expect(draft).toContain(`## Done when\n${DONE_WHEN_GUIDE}\n`);
    expect(doneWhenSection(PLAN_TEMPLATE)).toEqual({ lines: [], unread: false });
    expect(doneWhenSection(draft)).toEqual({ lines: [], unread: false });
    // The guide is the template's own comment, so it never counts in the high-risk approval digest.
    expect(templateComments()).toContain(DONE_WHEN_GUIDE);
  });
});
