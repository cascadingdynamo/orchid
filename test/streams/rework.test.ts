import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { measureRework, refreshRework, reworkLine, reworkRatio } from "../../src/streams/rework.js";
import { git, tempRepo } from "../helpers.js";

function commit(repo: string, file: string, text: string, message: string) {
  writeFileSync(path.join(repo, file), text);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", message);
}

describe("rework ratio", () => {
  it("counts commits that fix the stream's own earlier lines or say they fix a review, not edits to older code", () => {
    const repo = tempRepo();
    const start = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "orchid/lex");
    commit(repo, "lex.ts", "a\nb\nc\n", "feat: lexer");
    commit(repo, "parse.ts", "p\n", "feat: parser");
    commit(repo, "lex.ts", "a\nB\nc\n", "feat: tweak");
    commit(repo, "notes.txt", "n\n", "fix review comments");
    commit(repo, "README.md", "changed\n", "docs: readme");
    const r = measureRework(repo, start, "orchid/lex")!;
    expect(r.total).toBe(5);
    expect(r.commits.map((c) => [c.subject, c.why])).toEqual([
      ["feat: tweak", "touches earlier lines"],
      ["fix review comments", "message"],
    ]);
    expect(r.ratio).toBeCloseTo(0.4);
    expect(r.high).toBe(true);
    expect(reworkLine(r)).toBe("rework 2 of 5 (high)");
  });

  it("a stream that only adds is not flagged; the result is kept on the stream and a high one is logged once", () => {
    const repo = tempRepo();
    const start = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "orchid/clean");
    commit(repo, "a.ts", "a\n", "feat: a");
    commit(repo, "b.ts", "b\n", "feat: b");
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "clean", branch: "orchid/clean" });
    expect(refreshRework(ledger, "clean", repo, start)).toMatchObject({ rework: 0, total: 2, high: false });
    expect(reworkRatio(ledger, "clean")?.total).toBe(2);
    commit(repo, "a.ts", "A\n", "fixup! feat: a");
    commit(repo, "b.ts", "B\n", "feat: b again");
    expect(refreshRework(ledger, "clean", repo, start)?.high).toBe(true);
    refreshRework(ledger, "clean", repo, start);
    expect(ledger.listEvents({ kind: "stream.rework_high", limit: 10 })).toHaveLength(1);
  });
});
