import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { runCli } from "../../src/cli/app.js";
import { landedOutcomes, measureRework, refreshRework, reworkLine, reworkRatio } from "../../src/streams/rework.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { JobQueue } from "../../src/jobs/queue.js";

function commit(repo: string, file: string, text: string, message: string) {
  writeFileSync(path.join(repo, file), text);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", message);
}

describe("rework ratio", () => {
  it("counts commits that fix the stream's own earlier lines, not review fixes or edits to older code (#103 rule 6)", () => {
    const repo = tempRepo();
    const start = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "orchid/lex");
    commit(repo, "lex.ts", "a\nb\nc\n", "feat: lexer");
    commit(repo, "parse.ts", "p\n", "feat: parser");
    commit(repo, "lex.ts", "a\nB\nc\n", "feat: tweak");
    commit(repo, "parse.ts", "P\n", "fix review comments");
    commit(repo, "lex.ts", "a\nB\nC\n", "address the reviewer's feedback");
    commit(repo, "parse.ts", "Q\n", "fix: the review gate");
    commit(repo, "README.md", "changed\n", "docs: readme");
    const r = measureRework(repo, start, "orchid/lex")!;
    expect(r.total).toBe(7);
    // Only review comments, feedback or findings wording marks a review fix; "the review gate" is ordinary rework.
    expect(r.commits.map((c) => [c.subject, c.why])).toEqual([
      ["feat: tweak", "touches earlier lines"],
      ["fix: the review gate", "touches earlier lines"],
    ]);
    expect(r).not.toHaveProperty("high");
    expect(reworkLine(r, { landed: true, foundAfterLanding: 0, reverted: false })).toBe("rework 2 of 7 · 0 found after landing · not reverted");
  });

  it("is kept on the stream, never flagged or logged as high, and shown only once the stream has landed, next to findings after landing and a revert", () => {
    const repo = tempRepo();
    const start = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "orchid/clean");
    commit(repo, "a.ts", "a\n", "feat: a");
    commit(repo, "b.ts", "b\n", "feat: b");
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "clean", branch: "orchid/clean" });
    expect(refreshRework(ledger, "clean", repo, start)).toMatchObject({ rework: 0, total: 2 });
    commit(repo, "a.ts", "A\n", "fixup! feat: a");
    commit(repo, "b.ts", "B\n", "feat: b again");
    expect(refreshRework(ledger, "clean", repo, start)?.rework).toBe(2);
    expect(ledger.listEvents({ kind: "stream.rework_high", limit: 10 })).toHaveLength(0);
    // Measured at each done move, but not shown before landing: there is no outcome yet to set it beside.
    expect(reworkLine(reworkRatio(ledger, "clean"), landedOutcomes(ledger, "clean"))).toBe("");
    ledger.updateStream("clean", { status: "merged" });
    expect(reworkLine(reworkRatio(ledger, "clean"), landedOutcomes(ledger, "clean"))).toBe("rework 2 of 4 · 0 found after landing · not reverted");
    ledger.addTask({ id: "REV-clean-1", title: "undo is lost", status: "inbox", lane: "fix" });
    ledger.addStream({ id: "clean-revert", branch: "revert/clean" });
    expect(landedOutcomes(ledger, "clean")).toEqual({ landed: true, foundAfterLanding: 1, reverted: true });
    expect(reworkLine(reworkRatio(ledger, "clean"), landedOutcomes(ledger, "clean"))).toBe("rework 2 of 4 · 1 found after landing · reverted");
  });

  it("orchid status shows a landed stream's rework to the owner, never to an agent", async () => {
    const repo = tempRepo();
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addStream({ id: "lex", branch: "orchid/lex" });
    l.addStream({ id: "wip", branch: "orchid/wip" });
    l.updateStream("lex", { status: "merged" });
    const r = { rework: 1, total: 4, ratio: 0.25, commits: [] };
    l.setSetting("stream.rework:lex", JSON.stringify(r));
    l.setSetting("stream.rework:wip", JSON.stringify(r));
    l.close();
    const status = async (env: NodeJS.ProcessEnv) => {
      const out: string[] = [];
      const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
      await runCli(["status", "--no-reconcile"], { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => out.push(t), jobs, jobPollMs: 10, echoRuns: false });
      jobs.close();
      return out.join("\n");
    };
    const owner = await status({});
    expect(owner).toContain("lex: rework 1 of 4 · 0 found after landing · not reverted");
    // A stream that has not landed has no outcome to set it beside yet.
    expect(owner).not.toMatch(/wip: rework/);
    expect(await status({ ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" })).not.toMatch(/rework/);
    expect(await status({ ORCHID_ROLE: "orchestrator" })).not.toMatch(/rework/);
  });
});
