import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { syncGitHub } from "../../src/github/record.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { wrappedRun } from "../../src/jobs/kinds.js";
import { blindBrief, blindReview, evidenceKey, finishBlindReview, pendingBlindReviews, recordFinding } from "../../src/streams/blind-review.js";
import { afterMerged } from "../../src/streams/merge.js";
import { git, tempRepo } from "../helpers.js";

function landed() {
  const repo = tempRepo();
  const start = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "orchid/lex");
  writeFileSync(path.join(repo, "lex.ts"), "export const lex = (s: string) => s.split(' ');\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: lexer");
  const head = git(repo, "rev-parse", "HEAD");
  const ledger = new Ledger(":memory:");
  ledger.addStream({ id: "lex", branch: "orchid/lex" });
  ledger.setSetting("stream.start:lex", start);
  ledger.addTask({ id: "T1", title: "Tabs count as one column", status: "done", stream_id: "lex", issue: 7 });
  ledger.setSetting("github.body:7", "The lexer drops tabs.\n\n- tabs count as one column\n- errors name the column\n");
  ledger.updateStream("lex", { status: "merged" });
  afterMerged(ledger, "lex", repo);
  return { ledger, repo, start, head };
}

describe("blind review of a landed stream", () => {
  it("is asked for when a stream lands, with the diff pinned before cleanup can delete the branch", () => {
    const { ledger, start, head } = landed();
    expect(blindReview(ledger, "lex")).toMatchObject({ status: "pending", start, head });
    expect(pendingBlindReviews(ledger).map((r) => r.stream)).toEqual(["lex"]);
  });

  it("briefs the reviewer with the goal and the diff only, never the author's notes or plan", () => {
    const { ledger, start, head } = landed();
    const brief = blindBrief(ledger, "lex");
    expect(brief).toContain(`git diff ${start}..${head}`);
    expect(brief).toContain("- Tabs count as one column (issue #7)");
    expect(brief).toContain("  - errors name the column");
    expect(brief).not.toMatch(/NOTES\.md|HANDOFF|\.orchid\/plans/);
    // The plan's class answer is checked from the code, without reading it (#339 P1).
    expect(brief).toContain("Is the rule this diff changes made in one place?");
    // Guard (#636): the reviewer is told the wrapped test command, so it does not run tests bare.
    expect(brief).toContain(wrappedRun("orchid", "test", null));
  });

  it("records a repeated finding once: the same finding sent again changes nothing; another with the same cause still joins (#635)", () => {
    const { ledger } = landed();
    const at = { root: ".", config: DEFAULT_CONFIG };
    const finding = { title: "Tabs at the start are dropped", scenario: "A file that starts with a tab loses its first column.", evidence: "$ node -e 'lex(\"\\tx\")'\n[ 'x' ]", relevance: "improvement", impact: "the first column is lost", cause: "split on space only" };
    const rows = () => ledger.listEvents({ kind: "stream.blind_finding" });
    const first = recordFinding(ledger, "lex", finding, "r1", undefined, at);
    // The reviewer re-runs the same command: one row, one task, nothing joined.
    expect(recordFinding(ledger, "lex", finding, "r1", undefined, at).id).toBe(first.id);
    expect(rows()).toHaveLength(1);
    expect(JSON.parse(ledger.getSetting(evidenceKey(first.id)) ?? "{}").also).toBeUndefined();
    // A different finding with the same root cause is still its own row, joined to the task, once.
    const other = { ...finding, title: "Tabs in the middle are dropped", scenario: "a\tb lexes as one token." };
    recordFinding(ledger, "lex", other, "r1", undefined, at);
    recordFinding(ledger, "lex", other, "r1", undefined, at);
    expect(rows()).toHaveLength(2);
    expect(rows().at(-1)!.payload).toMatchObject({ task: first.id, same_cause: true });
  });

  it("turns each reproduced finding into an inbox task with its evidence, filed as an issue", async () => {
    const { ledger } = landed();
    expect(() => recordFinding(ledger, "lex", { title: "x", scenario: "", evidence: "", relevance: "plan", impact: "i", cause: "c" }, "r1", undefined, { root: ".", config: DEFAULT_CONFIG })).toThrow(/failure scenario/);
    const t = recordFinding(ledger, "lex", { title: "Tabs at the start are dropped", scenario: "A file that starts with a tab loses its first column.", evidence: "$ node -e 'lex(\"\\tx\")'\n[ 'x' ]", relevance: "improvement", impact: "the first column is lost", cause: "split on space only" }, "r1", undefined, { root: ".", config: DEFAULT_CONFIG });
    expect(t).toMatchObject({ id: "REV-lex-1", status: "inbox", lane: "fix", parent: "T1" });
    // An improvement: the owner decides, so the review holds nothing.
    expect(finishBlindReview(ledger, "lex", "r1")).toMatchObject({ status: "done", verdict: "clean", findings: ["REV-lex-1"] });
    expect(pendingBlindReviews(ledger)).toEqual([]);
    const gh = new FakeIssueSource();
    const config: OrchidConfig = { ...DEFAULT_CONFIG, github: { repo: "me/app", label: "orchid", roadmap: false } };
    await syncGitHub(ledger, config, gh);
    const issue = [...gh.issues.values()].find((i) => i.title === "Tabs at the start are dropped")!;
    expect(issue.body).toContain("**Scenario:** A file that starts with a tab loses its first column.");
    expect(issue.body).toContain("[ 'x' ]");
  });
});
