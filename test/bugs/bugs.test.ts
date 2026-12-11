import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bugFingerprint, bugHits, bugReport, getBug, listBugs, recordBug, reportFingerprint } from "../../src/bugs/bugs.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { OWNER } from "../../src/authority/index.js";
import { healAfterFailure } from "../../src/streams/heal.js";
import { recordFinding, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { dropObject, git, tempDir, tempRepo, testEnv, runPassed, runFailed } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: testEnv(env),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    jobs,
    jobPollMs: 10,
    echoRuns: false,
    stdin: async () => stdin ?? "",
  });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));

/** A repo with a script that fails the way its argument says, with output that changes every run. */
function repoWithFailure(config: Record<string, unknown> = {}) {
  const repo = tempRepo();
  writeFileSync(
    path.join(repo, "fail.sh"),
    [
      'echo "run at $(date +%s%N) in $PWD"',
      'echo " FAIL  test/parser.test.ts > parses $1"',
      'echo "AssertionError: expected undefined to equal 3"',
      'echo "    at parse ($PWD/src/parser.ts:$((RANDOM % 90 + 10)):7)"',
      'echo " Tests  1 failed | 12 passed (13)"',
      "exit 1",
    ].join("\n") + "\n",
  );
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "script");
  return repo;
}

describe("bug fingerprints", () => {
  it("leave a failed run whose output has no error lines unrecorded; only a deliberate report takes plain text", () => {
    const l = new Ledger(path.join(tempDir(), "orchid.db"));
    expect(recordBug(l, DEFAULT_CONFIG, { text: "build done\n3 files", kind: "test", source: "orchid-run" })).toEqual({ action: "ignored" });
    expect(recordBug(l, DEFAULT_CONFIG, { text: "build done\n3 files", kind: "error", source: "cli", report: true })).toMatchObject({ action: "new", bug: { title: "build done" } });
    expect(recordBug(l, DEFAULT_CONFIG, { text: " \n", kind: "error", source: "cli", report: true })).toEqual({ action: "ignored" });
    l.close();
  });

  it("keep plain reports that use an error word apart, titled by their first lines; real errors in a report still dedupe", () => {
    const a = reportFingerprint("Dropped clip jumps back to the start\nExpected it to stay where dropped.");
    const b = reportFingerprint("Volume slider resets after export\nExpected it to stay where dropped.");
    expect(a).toMatchObject({ title: "Dropped clip jumps back to the start" });
    expect(b).toMatchObject({ title: "Volume slider resets after export" });
    expect(a!.fingerprint).not.toBe(b!.fingerprint);
    const trace = "TypeError: x is not iterable\n    at f (/w/a/src/a.js:2:9)";
    const c = reportFingerprint(`first try\n${trace}`);
    expect(c).toMatchObject({ title: "TypeError: x is not iterable" });
    expect(reportFingerprint(`second try, other words\n${trace.replace("/w/a", "/home/b")}`)!.fingerprint).toBe(c!.fingerprint);
  });

  it("ignore paths, line numbers, ids and timings, but not the error", () => {
    const a = bugFingerprint("FAIL /home/a/app/test/x.test.ts:12:3\nAssertionError: expected 1 to be 2\n    at run (/home/a/app/src/x.ts:40:9)\nDuration 1.2s");
    const b = bugFingerprint("FAIL C:\\\\work\\\\app\\\\test\\\\x.test.ts:99:1\nAssertionError: expected 1 to be 2\n    at run (C:\\\\work\\\\app\\\\src\\\\x.ts:41:2)\nDuration 9s");
    const c = bugFingerprint("FAIL /home/a/app/test/x.test.ts:12:3\nTypeError: cannot read properties of undefined\n    at run (/home/a/app/src/x.ts:40:9)");
    expect(a!.fingerprint).toBe(b!.fingerprint);
    expect(a!.fingerprint).not.toBe(c!.fingerprint);
    expect(bugFingerprint("all good\n3 passed")).toBeUndefined();
  });
});

describe("bugs by class", () => {
  it("count the same failure in one task as one case, and file one root-cause item once it shows up in a second stream", async () => {
    const repo = repoWithFailure();
    await orchid(repo, ["stream", "open", "parser"]);
    await orchid(repo, ["stream", "open", "cli"]);
    await orchid(repo, ["task", "add", "T1", "Parser", "--stream", "parser", "--status", "running"]);
    await orchid(repo, ["task", "add", "T2", "CLI", "--stream", "cli", "--status", "running"]);
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh empty"]));
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh empty"]));
    let l = ledgerOf(repo);
    expect(listBugs(l)).toHaveLength(1);
    expect(l.getTask("BUG-1")).toBeUndefined();
    l.close();

    const second = await orchid(repo, ["run", "test", "--task", "T2", "--", "sh fail.sh empty"]);
    expect(second.err).toContain("this failure (bug #1) has now shown up in T1, T2. BUG-1 in the inbox is for finding its root cause once.");
    // A different failure is a different bug.
    await runFailed(orchid(repo, ["run", "test", "--task", "T2", "--", "sh fail.sh other"]));
    l = ledgerOf(repo);
    expect(l.getTask("BUG-1")).toMatchObject({ status: "inbox", lane: "fix", title: expect.stringContaining("seen in T1, T2") });
    expect(bugHits(l, 1)).toHaveLength(3);
    expect(listBugs(l)).toHaveLength(2);
    l.close();
  });

  it("hold the root cause when git can't list what its branch changed (#293)", async () => {
    const repo = repoWithFailure({ enforcement: "block", gates: { selfcheck: "off" }, bugs: { rootCauseAt: 1 } });
    await orchid(repo, ["stream", "open", "parser"]);
    await orchid(repo, ["task", "add", "T1", "Parser", "--stream", "parser", "--status", "running"]);
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh empty"]));
    git(repo, "checkout", "-q", "-b", "fix/bug-1");
    writeFileSync(path.join(repo, "parser.test.js"), "require('node:assert').ok(true);\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "fix with a test");
    await orchid(repo, ["task", "update", "BUG-1", "--status", "verifying", "--force"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "BUG-1", "--", "true"]));
    // main's tree is gone: the branch point is found, but the list of changed files is not.
    dropObject(repo, "main^{tree}");
    const refused = await orchid(repo, ["task", "done", "BUG-1"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/BUG-1 fixes bug #1 .* needs a regression test, but Orchid can't tell whether one changed: git could not list the files this branch changes since [0-9a-f]{7}\./);
  });

  it("need a regression test to finish the root cause, reopen when the bug comes back, and keep the lesson in the stream's notes", async () => {
    const repo = repoWithFailure({ enforcement: "block", gates: { selfcheck: "off" }, bugs: { rootCauseAt: 1 } });
    await orchid(repo, ["stream", "open", "parser"]);
    await orchid(repo, ["task", "add", "T1", "Parser", "--stream", "parser", "--status", "running"]);
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh empty"]));
    // The fix lands on its own branch, with no test.
    git(repo, "checkout", "-q", "-b", "fix/bug-1");
    writeFileSync(path.join(repo, "parser.js"), "module.exports = () => 3;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "fix");
    await orchid(repo, ["task", "update", "BUG-1", "--status", "verifying", "--force"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "BUG-1", "--", "true"]));
    const refused = await orchid(repo, ["task", "done", "BUG-1"]);
    expect(refused.err).toMatch(/BUG-1 fixes bug #1 .* needs a regression test that reproduces it: no test file changed on this branch/);

    writeFileSync(path.join(repo, "parser.test.js"), "require('node:assert').equal(require('./parser')(), 3);\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "regression test");
    await runPassed(orchid(repo, ["run", "test", "--task", "BUG-1", "--", "true"]));
    const done = await orchid(repo, ["task", "done", "BUG-1"]);
    expect(done.out).toBe("BUG-1: built");
    expect(done.err).toContain('Bug #1 is marked fixed. Record what to remember so it does not come back: orchid bug lesson 1 "<one line>"');
    const fixedAt = git(repo, "rev-parse", "HEAD");
    await orchid(repo, ["bug", "lesson", "1", "Empty input reaches parse(); guard it at the entry, not in each caller."]);
    expect(readFileSync(path.join(repo, ".orchid", "streams", "parser", "NOTES.md"), "utf8")).toContain("Lesson from bug #1");

    // It comes back.
    const back = await orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh empty"]);
    expect(back.err).toContain(`bug #1 was fixed at ${fixedAt.slice(0, 10)} and is back. It is reopened as BUG-1.`);
    const l = ledgerOf(repo);
    expect(getBug(l, 1)).toMatchObject({ status: "open", reopened: 1, fixed_commit: fixedAt });
    expect(l.getTask("BUG-1")!.status).toBe("inbox");
    expect(bugReport(l, 7).regressed.map((b) => b.id)).toEqual([1]);
    l.close();
    expect((await orchid(repo, ["bug", "report"])).out).toContain("Fixes that did not hold:\n- #1");
  });

  it("take errors and stack traces from agents, and tell them a known bug's lesson", async () => {
    const repo = tempRepo();
    const trace = "TypeError: Cannot read properties of undefined (reading 'id')\n    at render (/w/a/src/ui/List.tsx:44:12)\n    at mount (/w/a/src/ui/App.tsx:9:3)";
    expect((await orchid(repo, ["bug", "add", "-"], {}, trace)).out).toBe("Bug #1: TypeError: Cannot read properties of undefined (reading 'id')");
    await orchid(repo, ["bug", "lesson", "1", "List items can be undefined while loading."]);
    const again = await orchid(repo, ["bug", "add", trace.replace(/\/w\/a/g, "/home/b/other").replace("44:12", "51:2")]);
    expect(again.out).toContain("Bug #1 again (2 hits)");
    expect(again.out).toContain("Lesson from its fix: List items can be undefined while loading.");
    expect((await orchid(repo, ["bug", "add", "-"], {}, "  \n")).err).toContain("Nothing to report");
  });

  it("take plain-text reports of bugs that are not crashes, counted on recurrence like errors (#39)", async () => {
    const repo = tempRepo();
    const report = "The timeline scrolls back to the start when you drop a clip\nDrag any clip onto track 2 at 00:41; the view jumps to 00:00.";
    expect((await orchid(repo, ["bug", "add", report])).out).toBe("Bug #1: The timeline scrolls back to the start when you drop a clip");
    // The same report with other numbers is the same bug.
    expect((await orchid(repo, ["bug", "add", report.replace("00:41", "01:17")])).out).toContain("Bug #1 again (2 hits)");
    // Error-shaped reports still fingerprint by their error lines only.
    const trace = "TypeError: x is not iterable\n    at f (/w/a/src/a.js:2:9)";
    expect((await orchid(repo, ["bug", "add", `first try\n${trace}`])).out).toBe("Bug #2: TypeError: x is not iterable");
    expect((await orchid(repo, ["bug", "add", `second try, other words\n${trace}`])).out).toContain("Bug #2 again (2 hits)");
  });
});

describe("bug fingerprints", () => {
  it("catch TypeError, AssertionError and RangeError lines, and title the bug with the error line", () => {
    for (const head of ["TypeError: x is not iterable", "AssertionError: expected 2 to equal 3", "RangeError: Invalid time value"]) {
      const fp = bugFingerprint(`/r/src/a.js:2\n  if (!s) throw new Error(...)\n        ^\n\n${head}\n    at f (/r/src/a.js:2:9)`);
      expect(fp?.title).toBe(head);
    }
  });
});

describe("flaky tests", () => {
  it("are detected when one commit both passes and fails, and do not count against retries or repeated failures", async () => {
    const repo = repoWithFailure({ repeatFailureLimit: 2 });
    writeFileSync(path.join(repo, "flaky.sh"), 'if [ -f .pass ]; then rm .pass; exit 0; fi\ntouch .pass\nsh fail.sh flaky\n');
    writeFileSync(path.join(repo, ".gitignore"), ".pass\n.orchid/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "flaky");
    await orchid(repo, ["task", "add", "T1", "x", "--status", "running"]);
    await runFailed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh flaky.sh"]));
    const pass = await orchid(repo, ["run", "test", "--task", "T1", "--", "sh flaky.sh"]);
    expect(pass.err).toContain("both passed and failed on this commit: it is flaky");
    const third = await orchid(repo, ["run", "test", "--task", "T1", "--", "sh flaky.sh"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "sh flaky.sh"]));
    expect(third.err).not.toMatch(/failed the same way/);
    const l = ledgerOf(repo);
    expect(l.getTask("T1")!.status).toBe("running");
    expect(bugHits(l, 1).every((h) => h.flaky === 1)).toBe(true);
    // A worker that failed on it is not charged a retry.
    const w = l.registerAgent({ role: "worker", id: "w1", task_id: "T1", status: "running" });
    l.updateAgent(w.id, { status: "failed", last_summary: "tests fail" });
    expect(healAfterFailure(l, { ...DEFAULT_CONFIG, retryBudget: 0 }, l.getAgent("w1")!, "failed")).toMatchObject({ action: "respawn" });
    expect(l.getAgent("w1")!.last_summary).toMatch(/flaky test, not counted/);
    expect(bugReport(l, 7).flaky).toHaveLength(1);
    l.close();

    // Said once per commit, not after every run.
    expect(third.err).not.toContain("it is flaky");
    const rep = await orchid(repo, ["run", "test", "--repeat", "4", "--", "sh flaky.sh"]);
    expect(rep.err).toContain("2 of 4 passed: flaky.");
    expect(rep.err).not.toContain("Confirm with --repeat");
    expect((await orchid(repo, ["bug", "list"])).out).toMatch(/0 hit\(s\) \(\+\d+ flaky\)/);
  });
});

describe("findings of the pre-merge review", () => {
  /** A stream branch whose pre-merge review of `found` reproduced `titles`, one fix task each. */
  async function preMergeFindings(titles: string[]) {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement: "block", gates: { selfcheck: "off" } }));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "config");
    await orchid(repo, ["stream", "open", "parser"]);
    await orchid(repo, ["task", "add", "T1", "Parser", "--stream", "parser", "--status", "running"]);
    git(repo, "checkout", "-q", "-b", "orchid/parser");
    const found = git(repo, "rev-parse", "HEAD");
    const l = ledgerOf(repo);
    requestPreMergeReview(l, "parser", { head: found, areas: ["authority"] });
    const ids = titles.map((title) => recordFinding(l, "parser", { title, scenario: "Parsing an empty file crashes.", evidence: "$ node parse.js ''\nTypeError", relevance: "plan", impact: "a crash", cause: title }, "rev-1", undefined, { root: ".", config: DEFAULT_CONFIG }).id);
    l.close();
    return { repo, found, ids };
  }

  it("make a pre-merge finding's fix add a test that names it; the owner may pass one exact commit without one (#339 P2)", async () => {
    const { repo, found, ids } = await preMergeFindings(["Empty input crashes"]);
    expect(ids).toEqual(["PRE-parser-1"]);

    // A changed test that does not name the finding is not its test.
    writeFileSync(path.join(repo, "parser.js"), "module.exports = (s) => s ?? '';\n");
    writeFileSync(path.join(repo, "parser.test.js"), "require('node:assert').ok(true);\n");
    git(repo, "add", "parser.js", "parser.test.js");
    git(repo, "commit", "-q", "-m", "fix: empty input");
    await orchid(repo, ["task", "update", "PRE-parser-1", "--status", "verifying", "--force"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-1", "--", "true"]));
    const refused = await orchid(repo, ["task", "done", "PRE-parser-1"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`PRE-parser-1 fixes a finding of the pre-merge review of ${found.slice(0, 10)}, so it needs a test that fails there and names PRE-parser-1 (in its name or a comment)`);
    // Another finding's id that starts the same way is not this one's.
    writeFileSync(path.join(repo, "parser.test.js"), "// PRE-parser-10 and PRE-parser-1x\nrequire('node:assert').ok(true);\n");
    git(repo, "commit", "-qam", "test: another finding");
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-1", "--", "true"]));
    expect((await orchid(repo, ["task", "done", "PRE-parser-1"])).err).toContain("names PRE-parser-1 (in its name or a comment): none of this branch's tests does");
    writeFileSync(path.join(repo, "parser.test.js"), "// PRE-parser-1: empty input, one row of the input table\nrequire('node:assert').equal(require('./parser')(undefined), '');\n");
    git(repo, "commit", "-qam", "test: empty input");
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-1", "--", "true"]));
    expect((await orchid(repo, ["task", "done", "PRE-parser-1"])).out).toBe("PRE-parser-1: built");

  });

  it("let the owner pass a finding that can't be tested deterministically, for one exact commit only (#339 P2)", async () => {
    const { repo } = await preMergeFindings(["Empty input crashes", "A race on reload"]);
    let l: Ledger;
    git(repo, "commit", "-q", "--allow-empty", "-m", "fix: reload race");
    await orchid(repo, ["task", "update", "PRE-parser-2", "--status", "verifying", "--force"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-2", "--", "true"]));
    const asked = await orchid(repo, ["task", "done", "PRE-parser-2", "--reason", "a timing race; no deterministic test"]);
    expect(asked.code).toBe(1);
    const q = Number(/the owner is asked \(question #(\d+)\)/.exec(asked.err)?.[1]);
    const askedAt = git(repo, "rev-parse", "HEAD");
    // An open question is not a yes: the gate still refuses.
    expect((await orchid(repo, ["task", "done", "PRE-parser-2"])).code).toBe(1);
    l = ledgerOf(repo);
    expect(l.getQuestion(q)!.text).toContain(`[${askedAt.slice(0, 10)}]`);
    l.answerQuestion(q, "yes", OWNER);
    l.close();
    // The yes covers that commit only: a new commit is refused again.
    git(repo, "commit", "-q", "--allow-empty", "-m", "chore: another commit");
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-2", "--", "true"]));
    expect((await orchid(repo, ["task", "done", "PRE-parser-2"])).err).toContain("names PRE-parser-2");
    git(repo, "reset", "-q", "--hard", askedAt);
    await runPassed(orchid(repo, ["run", "test", "--task", "PRE-parser-2", "--", "true"]));
    expect((await orchid(repo, ["task", "done", "PRE-parser-2"])).out).toBe("PRE-parser-2: built");
  });

  it("hold a finding's fix when git can't list what its branch changed (#339 P2, #322)", async () => {
    const { repo, ids } = await preMergeFindings(["Empty input crashes"]);
    writeFileSync(path.join(repo, "parser.test.js"), `// ${ids[0]}\nrequire('node:assert').ok(true);\n`);
    git(repo, "add", "parser.test.js");
    git(repo, "commit", "-q", "-m", "test: empty input");
    await orchid(repo, ["task", "update", ids[0]!, "--status", "verifying", "--force"]);
    await runPassed(orchid(repo, ["run", "test", "--task", ids[0]!, "--", "true"]));
    // main's tree is gone: the branch point is found, but the list of changed files is not.
    dropObject(repo, "main^{tree}");
    const refused = await orchid(repo, ["task", "done", ids[0]!]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/PRE-parser-1 fixes a finding of the pre-merge review .* but Orchid can't tell whether one changed: git could not list the files this branch changes since [0-9a-f]{7}\./);
  });
});
