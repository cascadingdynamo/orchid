import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { doneWhenLines, isPromiseDoc, parseSelfCheck, selfCheckProblems, taskDoneWhen } from "../../src/ledger/selfcheck.js";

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
      "it names 1 of 3 likely ways the change fails, each with a test",
      "these changed docs have no promise pinned by a test: docs/guide/sum.md",
    ]);
    expect(selfCheckProblems(undefined, [], [])).toEqual(["no self-check is recorded"]);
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
