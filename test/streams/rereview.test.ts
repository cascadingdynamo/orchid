import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { setTaskMode } from "../../src/ledger/modes.js";
import { landReady } from "../../src/streams/land.js";
import { mapAt } from "../../src/streams/pre-merge.js";
import { finishBlindReview, preMergeReview, type BlindReview } from "../../src/streams/blind-review.js";
import { reviewReuse } from "../../src/streams/rereview.js";
import { dropObject, git, tempRepo, testProject } from "../helpers.js";
import { critical, landEnv } from "./merge-world.js";

/**
 * Scoped re-reviews (#339 P6). Class: review effort spent again on unchanged work, and the danger
 * of reused review evidence going stale. Guard: one table, a row per condition (a)–(e) of
 * src/streams/rereview.ts, each failing it alone; every row but the reuse rows runs a full review.
 */

const write = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};
const commitAll = (repo: string, msg: string) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
};

/** main with code and documentation; the branch `pr` changes src/a.ts and docs/guide/pr.md. A full review passed its head. */
function repoWithReviewedPr() {
  const repo = tempRepo();
  const map = {
    areas: [
      { name: "authority", code: ["src/authority/**"], docs: ["docs/a.md"], review: "before-merge" },
      { name: "held-docs", code: ["docs/guide/held/**"], docs: ["docs/a.md"], review: "before-merge" },
      { name: "landing", code: ["src/land/**"], docs: ["docs/guide/landing.md"], review: "before-merge" },
      { name: "app", code: ["src/a.ts"], docs: ["docs/guide/app.md"] },
      { name: "other", code: ["src/other.ts"], docs: ["docs/guide/use.md"] },
    ],
  };
  write(repo, "docs/doc-map.json", JSON.stringify(map));
  for (const f of ["README.md", "ROADMAP.md", "CHANGELOG.md", "CLAUDE.md", ".orchid-rules/worker.md", "docs/principles.md", "docs/decisions/d.md", "docs/guide/use.md", "docs/guide/held/x.md", "docs/guide/landing.md", "docs/guide/app.md"]) write(repo, f, `# ${f}\n`);
  write(repo, "docs/guide/pr.md", "# pr\n\none\n\ntwo\n\nthree\n");
  write(repo, "src/a.ts", "export const a = 1;\n");
  write(repo, "src/other.ts", "export const other = 1;\n");
  commitAll(repo, "init");
  git(repo, "checkout", "-q", "-b", "pr");
  write(repo, "src/a.ts", "export const a = 2;\n");
  write(repo, "docs/guide/pr.md", "# pr\n\none\n\ntwo\n\nthree, said by the PR\n");
  commitAll(repo, "feat: a");
  const reviewed = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  const ledger = testProject(repo).ledger;
  ledger.addStream({ id: "s" });
  ledger.addTask({ id: "T1", title: "a", status: "done", stream_id: "s" });
  const prior: BlindReview = { stream: "s", when: "before-merge", start: git(repo, "rev-parse", "main"), head: reviewed, status: "done", findings: [], verdict: "clean", round: 1 };
  return { repo, ledger, reviewed, prior };
}

/** Commit `change` on main, then merge main into the branch (with `inMerge` done before the merge commit). */
function mergeMain(repo: string, change: (repo: string) => void, inMerge?: (repo: string) => void): { head: string; base: string } {
  change(repo);
  commitAll(repo, "chore: main moves");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "pr");
  if (inMerge) {
    try {
      git(repo, "merge", "-q", "--no-commit", "--no-ff", "main");
    } catch {
      // A conflict: inMerge resolves it.
    }
    inMerge(repo);
    commitAll(repo, "Merge main");
  } else git(repo, "merge", "-q", "--no-edit", "--no-ff", "main");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  return { head, base };
}

type World = ReturnType<typeof repoWithReviewedPr>;
type Row = [name: string, change: (repo: string) => void, expect: RegExp | "reuse", o?: { inMerge?: (repo: string) => void; setup?: (w: World) => void; prior?: (w: World) => BlindReview; base?: (w: World) => string; head?: (w: World) => string }];

const guideEdit = (r: string) => write(r, "docs/guide/use.md", "# use, clearer\n");

const ROWS: Row[] = [
  ["reuse: main changes only a user guide", guideEdit, "reuse"],
  ["reuse: main adds a guide in a subfolder", (r) => write(r, "docs/guide/more/new.md", "# new\n"), "reuse"],
  // (a) The merge commit is not the clean merge.
  ["(a) an edit made inside the merge commit", guideEdit, /not a clean merge: it changes src\/other\.ts/, { inMerge: (r) => write(r, "src/other.ts", "export const other = 2;\n") }],
  ["(a) a conflict resolved in the merge", (r) => write(r, "docs/guide/pr.md", "# pr\n\none\n\ntwo\n\nthree, said by main\n"), /main changed files the PR changes too \(docs\/guide\/pr\.md\)/, { inMerge: (r) => write(r, "docs/guide/pr.md", "# pr\n") }],
  // (b) main changed a PR file, and the merge was clean.
  ["(b) main changes a file the PR changes, without a conflict", (r) => write(r, "docs/guide/pr.md", "# pr, retitled\n\none\n\ntwo\n\nthree\n"), /main changed files the PR changes too \(docs\/guide\/pr\.md\)/],
  // (c) Anything but a user guide.
  ["(c) main changes one .ts file", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /main changed src\/other\.ts, which is not documentation/],
  ["(c) main changes agents' rules (.orchid-rules/)", (r) => write(r, ".orchid-rules/worker.md", "# new rules\n"), /main changed \.orchid-rules\/worker\.md, which is not documentation/],
  ["(c) main changes the doc map", (r) => write(r, "docs/doc-map.json", JSON.stringify({ areas: [] })), /main changed docs\/doc-map\.json, which is not documentation/],
  ["(c) main changes a decision record", (r) => write(r, "docs/decisions/d.md", "# d2\n"), /main changed docs\/decisions\/d\.md/],
  ["(c) main changes the principles", (r) => write(r, "docs/principles.md", "# p2\n"), /main changed docs\/principles\.md/],
  ["(c) main changes README.md", (r) => write(r, "README.md", "# app 2\n"), /main changed README\.md/],
  ["(c) main changes ROADMAP.md", (r) => write(r, "ROADMAP.md", "# r2\n"), /main changed ROADMAP\.md/],
  ["(c) main changes CHANGELOG.md", (r) => write(r, "CHANGELOG.md", "# c2\n"), /main changed CHANGELOG\.md/],
  ["(c) main changes CLAUDE.md", (r) => write(r, "CLAUDE.md", "# c2\n"), /main changed CLAUDE\.md/],
  ["(c) main adds a guide that is not markdown", (r) => write(r, "docs/guide/run.sh", "echo\n"), /main changed docs\/guide\/run\.sh/],
  ["(c) main puts a symlink at a guide's name", (r) => symlinkSync("../../src/a.ts", path.join(r, "docs/guide/link.md")), /docs\/guide\/link\.md is a symlink on main/],
  // (d) Risk and critical areas.
  ["(d) the stream has high-risk work", guideEdit, /high-risk or strict work \(T1\)/, { setup: (w) => w.ledger.updateTask("T1", { risk: "high" }) }],
  ["(d) a task is strict for one gate", guideEdit, /high-risk or strict work \(T1\)/, { setup: (w) => setTaskMode(w.ledger, loadConfig(w.repo), "T1", "regression", "strict", "owner") }],
  ["(d) a task is strict for every gate", guideEdit, /high-risk or strict work \(T1\)/, { setup: (w) => setTaskMode(w.ledger, loadConfig(w.repo), "T1", "all", "strict", "owner") }],
  ["(d) main changes the guide of a before-merge area", (r) => write(r, "docs/guide/landing.md", "# landing, now promising more\n"), /main's changes touch before-merge areas \(landing\)/],
  ["(d) main changes the guide of the PR's own area", (r) => write(r, "docs/guide/app.md", "# app, now promising more\n"), /main changed the docs of the PR's own areas \(app\)/],
  ["(d) main's changes touch a before-merge area", (r) => write(r, "docs/guide/held/x.md", "# held 2\n"), /main's changes touch before-merge areas \(held-docs\)/],
  // (e) The review reused must be a reviewer's full review that passed on the exact parent.
  ["(e) the passed review is of another head than the merge's first parent", guideEdit, /is not one merge on top of the reviewed/, { prior: (w) => ({ ...w.prior, head: w.prior.start }) }],
  ["(e) the earlier review was itself a reuse", guideEdit, /was itself reused/, { prior: (w) => ({ ...w.prior, reused: { from: w.prior.start!, merge: w.prior.start!, files: [] } }) }],
  ["(e) the earlier review was the owner's own", guideEdit, /was the owner's own, which covers that commit only/, { prior: (w) => ({ ...w.prior, byOwner: true }) }],
  ["(e) a head that adds a commit after the merge", guideEdit, /is not one merge on top of the reviewed/, {
    head: (w) => {
      git(w.repo, "checkout", "-q", "pr");
      git(w.repo, "commit", "-q", "--allow-empty", "-m", "fix: more");
      const h = git(w.repo, "rev-parse", "HEAD");
      git(w.repo, "checkout", "-q", "main");
      return h;
    },
  }],
  ["(e) the merged commit is not on the forge's base", guideEdit, /is not on main/, { base: (w) => w.prior.start! }],
  // Fail closed: a git read that fails is "not certain".
  ["a failed git read", guideEdit, /can't tell whether the review of .* still holds/, { base: () => "f".repeat(40) }],
];

describe("scoped re-reviews: a passed review covers a clean main merge of user guides only (#339 P6)", () => {
  it.each(ROWS)("%s", (_name, change, want, o = {}) => {
    const w = repoWithReviewedPr();
    o.setup?.(w);
    const merged = mergeMain(w.repo, change, o.inMerge);
    const base = o.base ? o.base(w) : merged.base;
    const head = o.head ? o.head(w) : merged.head;
    const prior = o.prior ? o.prior(w) : w.prior;
    const d = reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", prior, { headSha: head, baseSha: base }, mapAt(w.repo, merged.base));
    if (want === "reuse") expect(d).toMatchObject({ reuse: true, merge: merged.base, files: [expect.stringMatching(/^docs\/guide\//)] });
    else {
      expect(d?.reuse).toBe(false);
      expect(d && !d.reuse ? d.why : "").toMatch(want);
    }
  });

  it("reuses nothing when there is no passed review of an earlier head", () => {
    const w = repoWithReviewedPr();
    const merged = mergeMain(w.repo, guideEdit);
    const at = { headSha: merged.head, baseSha: merged.base };
    const map = mapAt(w.repo, merged.base);
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", undefined, at, map)).toBeUndefined();
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", { ...w.prior, verdict: "issues" }, at, map)).toBeUndefined();
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", { ...w.prior, status: "pending", verdict: undefined }, at, map)).toBeUndefined();
  });

  it("runs a full review when the merge's objects can't be read", () => {
    const w = repoWithReviewedPr();
    const merged = mergeMain(w.repo, guideEdit);
    dropObject(w.repo, `${merged.head}^{tree}`);
    const d = reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", w.prior, { headSha: merged.head, baseSha: merged.base }, mapAt(w.repo, merged.base));
    expect(d).toMatchObject({ reuse: false, why: expect.stringContaining("can't tell whether the review of") });
  });
});

describe("the landing check reuses a passed pre-merge review for a guides-only main merge (#339 P6)", () => {
  /** A critical PR whose pre-merge review passed; then main moves with `file` and the branch merges main. */
  async function passedThenMerged(file: string, text: string) {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    await landReady(env);
    const reviewed = w.head();
    finishBlindReview(env.ledger, "parser", "rev-1");
    write(w.repo, file, text);
    commitAll(w.repo, "chore: main moves");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "checkout", "-q", "orchid/parser");
    git(w.repo, "merge", "-q", "--no-edit", "--no-ff", "main");
    git(w.repo, "checkout", "-q", "main");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    return { w, env, reviewed };
  }

  it("lands the merged head on the review of the head before, recorded as reused and not a new round", async () => {
    const { w, env, reviewed } = await passedThenMerged("docs/guide/use.md", "# use\n");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("merged");
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "done", verdict: "clean", round: 1, reused: { from: reviewed, files: ["docs/guide/use.md"] } });
    const ev = env.ledger.listEvents({ kind: "stream.premerge_review_reused" });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ stream: "parser", reviewed_head: reviewed, main_files: ["docs/guide/use.md"], round: 1 });
    // One pre-merge review was asked for, of the head before; the other request is the post-merge review.
    expect(env.ledger.listEvents({ kind: "stream.blind_review_requested" }).filter((e) => (e.payload as { before_merge?: boolean }).before_merge)).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(true);
  });

  it("asks for a full review, saying why, when main changed code", async () => {
    const { w, env } = await passedThenMerged("lexer.ts", "export const lex = 1;\n");
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain(`waits for a blind review of ${w.head().slice(0, 7)}`);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", round: 2 });
    const asked = env.ledger.listEvents({ kind: "stream.blind_review_requested" }).at(-1)!.payload as { full_because?: string };
    expect(asked.full_because).toMatch(/main changed lexer\.ts, which is not documentation/);
    expect(env.ledger.listEvents({ kind: "stream.premerge_review_reused" })).toHaveLength(0);
  });
});
