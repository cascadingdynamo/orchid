import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { syncGitHub } from "../../src/github/record.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { checkMove } from "../../src/ledger/gates.js";
import { nextWork, ROADMAP_MAY_BE_DONE } from "../../src/streams/next.js";
import { ownerDecisions } from "../../src/supervisor/owner-decisions.js";
import { clearLanding, recordLanding } from "../../src/streams/work-state.js";
import { recordVerification } from "../../src/streams/verify.js";
import {
  awaitingVerification,
  bindChecker,
  CANT_REPRODUCE_LABEL,
  failsReproduction,
  issueChecklist,
  needsReproduction,
  ownerFiled,
  parseVerification,
  recordCantReproduce,
  recordReproduction,
  reproduction,
  retryUnclosed,
  taskChecklist,
  uncheckedPoints,
} from "../../src/streams/verify.js";
import type { CiSource } from "../../src/github/ci.js";
import { tempDir, tempRepo, testEnv, testLedger } from "../helpers.js";
import { runCli } from "../../src/cli/app.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const BODY = `The lexer drops tabs.

- tabs count as one column
- 2. errors name the column

Done when: \`lex("\\t")\` returns one token.

\`\`\`
- not a point (inside code)
\`\`\``;

describe("intake: reproduce before planning", () => {
  it("an issue's task is not ready until a verifier other than its implementer records the proof", () => {
    const ledger = new Ledger(":memory:");
    const dir = tempDir();
    mkdirSync(path.join(dir, "plans"), { recursive: true });
    writeFileSync(path.join(dir, "plans", "GH-7.md"), "## Scope\nx\n## Done when\n- tabs count as one column\n\n## Risk\nlow\n## Test plan\nx\n## Files\nx\n## Redo-better candidates\nNone found\n");
    const t = ledger.addTask({ id: "GH-7", title: "Tabs", status: "planned", issue: 7, owner_agent: "w1", lane: "fix" });
    const refused = checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready");
    expect(refused).toMatchObject({ ok: false, gate: "repro" });
    expect(refused.reason).toMatch(/orchid:verifier/);
    // Even a checking agent Orchid registered is refused when it worked on the task (#433).
    ledger.registerAgent({ id: "w1", role: "worker", kind: "reviewer", task_id: "GH-7", worktree_path: "/checks/repro-GH-7-a" });
    bindChecker(ledger, "w1", "GH-7", "reproduce");
    expect(() => recordReproduction(ledger, t, { command: "npm test", output: "2 columns", actor: "w1" }, { id: "w1", agent: "w1", kind: "worker" })).toThrow(/a fresh verifier/);
    ledger.registerAgent({ id: "v1", role: "worker", kind: "reviewer", task_id: "GH-7", worktree_path: "/checks/repro-GH-7-b" });
    bindChecker(ledger, "v1", "GH-7", "reproduce");
    recordReproduction(ledger, t, { command: "API_TOKEN=sampleValue npm test -- lex", output: "API_TOKEN=sampleValue expected 1 column, got 2", test: "test/lex.test.ts", actor: "v1" }, { id: "v1", agent: "v1", kind: "worker" });
    expect(reproduction(ledger, t.id)).toMatchObject({
      command: "API_TOKEN=[redacted] npm test -- lex",
      output: "API_TOKEN=[redacted] expected 1 column, got 2",
    });
    expect(needsReproduction(ledger, t)).toBe(false);
    expect(checkMove({ ledger, orchidDir: dir, root: dir }, t, "ready").ok).toBe(true);
  });

  it("someone else's issue that cannot be reproduced is labelled and not worked; the owner's becomes a question", async () => {
    const ledger = new Ledger(":memory:");
    ledger.setSetting("github.access", JSON.stringify({ login: "owner" }));
    ledger.setSetting("github.author:8", "stranger");
    ledger.setSetting("github.author:9", "owner");
    const theirs = ledger.addTask({ id: "GH-8", title: "Slow", status: "planned", issue: 8 });
    const mine = ledger.addTask({ id: "GH-9", title: "Odd", status: "planned", issue: 9 });
    expect(ownerFiled(ledger, 8)).toBe(false);
    expect(ownerFiled(ledger, 9)).toBe(true);
    expect(recordCantReproduce(ledger, theirs, "Startup takes 0.2s on a clean checkout.", "v1", false, { id: "owner", kind: "owner" })).toEqual({ dropped: true });
    const asked = recordCantReproduce(ledger, mine, "No crash with the given file.", "v1", true, { id: "owner", kind: "owner" });
    expect(asked.dropped).toBe(false);
    expect(ledger.getTask("GH-9")!.status).toBe("blocked");
    expect(ledger.getQuestion(asked.question!)!.text).toMatch(/could not reproduce issue #9/);
    // An outcome Orchid carries out is recommended, not more work for the owner (#285 F4).
    expect(ledger.getQuestion(asked.question!)!.recommended).toBe("Re-plan from the finding");
    expect(ledger.getQuestion(asked.question!)!.options).toContain("I'll add detail to the issue");

    const gh = new FakeIssueSource();
    gh.add({ number: 8, title: "Slow", labels: ["orchid"], state: "open" });
    gh.add({ number: 9, title: "Odd", labels: ["orchid"], state: "open" });
    const config: OrchidConfig = { ...DEFAULT_CONFIG, github: { repo: "me/app", label: "orchid", roadmap: false } };
    await syncGitHub(ledger, config, gh);
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(8)!).toMatchObject({ state: "open" });
    expect(gh.issues.get(8)!.labels).toContain(CANT_REPRODUCE_LABEL);
    expect(gh.posted.filter((c) => c.number === 8).map((c) => c.body)).toEqual(["Not reproduced, so Orchid is not working on this: Startup takes 0.2s on a clean checkout. Add the steps that show it, and the owner can queue it again."]);
    expect(gh.issues.get(9)!.labels).not.toContain(CANT_REPRODUCE_LABEL);
  });
});

describe("close: every point checked on the default branch", () => {
  it("splits an issue into bullets, numbered points and Done when lines, outside code blocks", () => {
    expect(issueChecklist(BODY, "Tabs")).toEqual(["tabs count as one column", "2. errors name the column", '`lex("\\t")` returns one token']);
    expect(issueChecklist("Just a sentence.", "Tabs")).toEqual(["Tabs"]);
  });

  it("an unticked point plans the task again, with or without a reason; one only left out or with no evidence does not (#613 review)", () => {
    const ledger = testLedger(path.join(tempRepo(), ".orchid", "orchid.db"));
    const check = (id: string, checklist: string) => {
      ledger.addTask({ id, title: "Tabs", status: "done" });
      recordLanding(ledger, id, { commit: "c1" });
      recordVerification(ledger, ledger.getTask(id)!, { commit: "c1", ...parseVerification(`## Proof\n- npm test => ran\n## Checklist\n${checklist}\n`), actor: "v1" }, { id: "owner", kind: "owner" });
      return ledger.getTask(id)!.status;
    };
    expect(check("A", "- [ ] tabs count as one column => they count as two")).toBe("planned");
    expect(check("B", "- [ ] tabs count as one column")).toBe("planned");
    expect(check("C", "- [x] tabs count as one column =>")).toBe("done");
    expect(check("D", "- [x] tabs count as one column => seen")).toBe("done");
  });

  it("counts the first explicit failure after missing evidence on the same point and commit (#635)", () => {
    const ledger = testLedger(path.join(tempRepo(), ".orchid", "orchid.db"));
    ledger.addTask({ id: "A", title: "Tabs", status: "done" });
    recordLanding(ledger, "A", { commit: "c1" });
    const check = (line: string) => recordVerification(ledger, ledger.getTask("A")!, { commit: "c1", ...parseVerification(`## Proof\n- npm test => ran\n## Checklist\n${line}\n`), actor: "v1" }, { id: "owner", kind: "owner" });

    check("- [x] Tabs =>");
    expect(ledger.getTask("A")!.status).toBe("done");
    expect(ledger.listEvents({ kind: "task.verify_failed" })).toHaveLength(0);
    check("- [ ] Tabs => they count as two");
    expect(ledger.getTask("A")!.status).toBe("planned");
    expect(ledger.listEvents({ kind: "task.verify_failed" })).toHaveLength(1);
    expect(ledger.listEvents({ kind: "task.verified" })).toHaveLength(2);
  });

  it("records a repeated check of the same commit once, and counts it once; a new landing is checked again (#635)", () => {
    const repo = tempRepo();
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const owner = { id: "owner", kind: "owner" as const };
    ledger.addTask({ id: "A", title: "Tabs", status: "done" });
    recordLanding(ledger, "A", { commit: "c1" });
    const check = (commit: string, evidence = "they count as two") => recordVerification(ledger, ledger.getTask("A")!, { commit, ...parseVerification(`## Proof\n- npm test => ran\n## Checklist\n- [ ] Tabs => ${evidence}\n`), actor: "v1" }, owner);
    const rows = () => ledger.listEvents({ kind: "task.verified" });
    check("c1");
    expect(ledger.getTask("A")!.status).toBe("planned");
    // The verifier re-runs the command (it exits 1 while a point is left) with other wording: one row, one failed check.
    check("c1", "still two");
    expect(rows()).toHaveLength(1);
    expect(ledger.listEvents({ kind: "task.verify_failed" })).toHaveLength(1);
    // Done again, or landed again, the same commit is a new check.
    ledger.updateTask("A", { status: "done" });
    check("c1");
    expect(rows()).toHaveLength(2);
    clearLanding(ledger, "A");
    recordLanding(ledger, "A", { commit: "c1" });
    check("c1");
    expect(rows()).toHaveLength(3);
    check("c2");
    expect(rows()).toHaveLength(4);
  });

  it("the third failed check asks the owner instead of planning the task again; their answer settles it, and other work goes on (#613 review)", () => {
    const repo = tempRepo();
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const owner = { id: "owner", kind: "owner" as const };
    const runNext = () => {
      const n = nextWork(ledger, DEFAULT_CONFIG, path.join(repo, ".orchid"), repo);
      return n.action === "wait" ? n.reason : n.action;
    };
    const fail = (id: string) => {
      ledger.updateTask(id, { status: "done" });
      clearLanding(ledger, id);
      recordLanding(ledger, id, { commit: "c1" });
      recordVerification(ledger, ledger.getTask(id)!, { commit: "c1", ...parseVerification("## Proof\n- npm test => ran\n## Checklist\n- [ ] Tabs => they count as two\n"), actor: "v1" }, owner);
      return ledger.getTask(id)!.status;
    };
    const asked = () => ledger.listQuestions("open").filter((q) => q.agent_id?.startsWith("closecheck:"));
    for (const id of ["A", "B"]) {
      ledger.addTask({ id, title: "Tabs", issue: id === "A" ? 7 : undefined });
      expect([fail(id), fail(id)]).toEqual(["planned", "planned"]);
      expect(asked()).toEqual([]);
      expect(fail(id)).toBe("done");
      const q = asked()[0]!;
      expect(q.text).toMatch(/^Close [AB] \(Tabs\) anyway\? Its check on main failed 3 times\. What is still wrong: Tabs: they count as two/);
      // No verifier is asked for meanwhile, the project is not finished, and other work goes on.
      expect(awaitingVerification(ledger)).toEqual([]);
      expect(runNext()).toContain(`${id} failed its check and waits for the owner's answer to question #${q.id}`);
      ledger.addTask({ id: `${id}-next`, title: "Other work", status: "ready" });
      expect(runNext()).toBe("open");
      ledger.updateTask(`${id}-next`, { status: "dropped" });
      expect(retryUnclosed(ledger)).toEqual([]);

      // No, with their words: planned again, told to the orchestrator. The next failure asks again.
      ledger.addQuestionNote(q.id, "Count a tab as one", 60_000);
      ledger.answerQuestion(q.id, "Rejected", owner);
      expect(retryUnclosed(ledger)).toEqual([{ task: id, question: q.id }]);
      expect(retryUnclosed(ledger)).toEqual([]);
      expect(ledger.getTask(id)!.status).toBe("planned");
      expect(ownerDecisions(ledger, "orchid", 0, Date.now()).text).toContain(`The owner wants ${id} fixed, not closed as it is: "Count a tab as one"`);
      expect(fail(id)).toBe("done");
      const again = asked()[0]!;
      expect(again.id).not.toBe(q.id);

      // Yes: closed as it is. Nothing asks for a verifier again.
      ledger.answerQuestion(again.id, "Approved", owner);
      expect(retryUnclosed(ledger)).toEqual([]);
      expect(ledger.getTask(id)!.status).toBe("done");
      expect(awaitingVerification(ledger)).toEqual([]);
      expect(asked()).toEqual([]);
    }
    expect(runNext()).toBe(ROADMAP_MAY_BE_DONE);
  });

  it("a yes to closing anyway is to that landing: a later one gets a verifier, its own count, and keeps the issue open (#613 review)", async () => {
    const ledger = testLedger(path.join(tempRepo(), ".orchid", "orchid.db"));
    const owner = { id: "owner", kind: "owner" as const };
    const gh = new FakeIssueSource();
    const n = gh.add({ title: "Tabs", labels: ["orchid"], body: "- Tabs\n" }).number;
    const config: OrchidConfig = { ...DEFAULT_CONFIG, github: { repo: "me/app", label: "orchid", roadmap: false } };
    ledger.addTask({ id: "T1", title: "Tabs", issue: n });
    const run = ledger.startRun({ task_id: "T1", kind: "test", command: "npm test", cwd: "/r", commit_sha: "c1", clean: true });
    ledger.finishRun(run.id, 0, 1);
    const land = (commit: string) => {
      ledger.updateTask("T1", { status: "done" });
      clearLanding(ledger, "T1"); // as `orchid task done` does
      recordLanding(ledger, "T1", { commit });
    };
    const fail = (commit: string) => {
      land(commit);
      recordVerification(ledger, ledger.getTask("T1")!, { commit, ...parseVerification("## Proof\n- npm test => ran\n## Checklist\n- [ ] Tabs => two\n"), actor: "v1" }, owner);
      return ledger.getTask("T1")!.status;
    };
    const waiting = () => awaitingVerification(ledger).map((t) => t.id);
    expect(["c1", "c2", "c3"].map(fail)).toEqual(["planned", "planned", "done"]);
    ledger.answerQuestion(ledger.listQuestions("open")[0]!.id, "yes", owner);
    expect(waiting()).toEqual([]);
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("closed");

    // A regression: planned again, its issue reopened, and its fix lands.
    ledger.updateTask("T1", { status: "planned", stream_id: null });
    await syncGitHub(ledger, config, gh);
    land("c4");
    expect(waiting()).toEqual(["T1"]);
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("open");
    expect(["c4", "c5", "c6"].map(fail)).toEqual(["planned", "planned", "done"]);
    expect(ledger.listQuestions("open")).toHaveLength(1);
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("open");
  });

  it("reads the verifier's report, and lists the points it has not checked", () => {
    const ledger = new Ledger(":memory:");
    const t = ledger.addTask({ id: "GH-7", title: "Tabs", status: "done", issue: 7 });
    ledger.setSetting("github.body:7", BODY);
    const report = parseVerification(`## Proof\n- npm test -- lex => 3 passed\n## Checklist\n- [x] tabs count as one column => test/lex.test.ts tab width\n- [ ] 2. errors name the column => still says line only\n- [x] lex returns one token =>\n`);
    expect(report.proof).toBe("npm test -- lex => 3 passed");
    expect(report.points.map((p) => p.ok)).toEqual([true, false, false]);
    recordLanding(ledger, "GH-7", { commit: "c1" });
    recordVerification(ledger, ledger.getTask("GH-7")!, { commit: "c1", proof: report.proof, points: report.points, actor: "v1" }, { id: "owner", kind: "owner" });
    expect(uncheckedPoints(ledger, t, taskChecklist(ledger, t))).toEqual(["2. errors name the column", '`lex("\\t")` returns one token']);
  });
});

describe("after: CI failing in the reproducing test reopens the issue", () => {
  it("matches a failure by test file or name", () => {
    const r = { command: "x", output: "y", test: "test/lex.test.ts", actor: "v", at: "" };
    expect(failsReproduction(r, [{ path: "test/other.test.ts" }])).toBeUndefined();
    expect(failsReproduction(r, [{ path: "test/lex.test.ts", title: "tab width" }])).toBeDefined();
    expect(failsReproduction({ ...r, test: undefined }, [{ path: "test/lex.test.ts" }])).toBeUndefined();
  });

  it("plans the task again and reopens its closed issue, citing the CI run", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    gh.add({ number: 7, title: "Tabs", labels: ["orchid"], state: "closed", stateReason: "completed" });
    const t = ledger.addTask({ id: "GH-7", title: "Tabs", status: "done", issue: 7 });
    recordReproduction(ledger, t, { command: "npm test", output: "2 columns", test: "test/lex.test.ts", actor: "v1" }, { id: "owner", kind: "owner" });
    ledger.setSetting("github.closed:GH-7", "done");
    const ci: CiSource = { checkRuns: async () => [], failures: async () => [{ path: "test/lex.test.ts", title: "tab width", url: "https://ci/run/1" }] };
    const config: OrchidConfig = { ...DEFAULT_CONFIG, github: { repo: "me/app", label: "orchid", roadmap: false } };
    const r = await syncGitHub(ledger, config, gh, { ci, baseHead: "beefcafe1234" });
    expect(r.regressed).toEqual(["GH-7"]);
    expect(ledger.getTask("GH-7")!.status).toBe("planned");
    expect(gh.issues.get(7)!.state).toBe("open");
    expect(gh.posted.at(-1)!.body).toBe("Reopened: GH-7 is planned again in Orchid. CI on main failed in its reproducing test test/lex.test.ts on beefcafe12 (https://ci/run/1).");
  });
});

describe("the verifier's commands", () => {
  async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin = "") {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), echoRuns: false, stdin: async () => stdin });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("orchid next asks for a reproduction before planning, then a verifier once the work landed; verify closes the loop", async () => {
    const repo = tempRepo();
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    ledger.addTask({ id: "GH-7", title: "Tabs", status: "planned", issue: 7, lane: "fix" });
    ledger.setSetting("github.body:7", "- tabs count as one column\n- errors name the column\n");
    ledger.close();
    expect((await orchid(repo, ["next"])).out).toMatch(/^Reproduce issue #7 first: .*orchid:verifier/);
    expect((await orchid(repo, ["task", "repro", "GH-7", "--command", "npm test", "--output", "2 columns", "--test", "test/lex.test.ts"], { ORCHID_ACTOR: "v1" })).out).toBe("GH-7: issue #7 reproduced with `npm test`; test/lex.test.ts stays in the suite.");
    expect((await orchid(repo, ["next"])).out).not.toMatch(/Reproduce/);

    const l2 = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l2.updateTask("GH-7", { status: "done" });
    recordLanding(l2, "GH-7", { commit: "c1" });
    l2.close();
    expect((await orchid(repo, ["next"])).out).toMatch(/1 landed task\(s\) wait for a verifier.*GH-7 \(issue #7\)/);
    const checklist = (await orchid(repo, ["task", "checklist", "GH-7"])).out;
    expect(checklist).toContain("- [ ] tabs count as one column =>");
    const report = path.join(tempDir(), "report.md");
    writeFileSync(report, "## Proof\n- npm test => 3 passed\n## Checklist\n- [x] tabs count as one column => tab width test\n");
    const partial = await orchid(repo, ["task", "verify", "GH-7", "--file", report]);
    expect(partial.code).toBe(1);
    expect(partial.out).toMatch(/^GH-7: report recorded, checked on [0-9a-f]{10} \(exit 1 means a point is left. Rerun only with a corrected report\); 1 point\(s\) left, so the issue stays open: "errors name the column"/);
    writeFileSync(report, "## Proof\n- npm test => 3 passed\n## Checklist\n- [x] tabs count as one column => tab width test\n- [x] errors name the column => column test\n");
    // On stdin too: a verifier leaves no file behind (#610).
    expect((await orchid(repo, ["task", "verify", "GH-7", "--file", "-"], {}, readFileSync(report, "utf8"))).out).toMatch(/^GH-7: every point checked on [0-9a-f]{10}\.$/);
    expect((await orchid(repo, ["task", "show", "GH-7"])).out).toMatch(/Status verified/);
  });
});
