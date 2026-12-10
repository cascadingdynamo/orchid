import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { landReady } from "../../src/streams/land.js";
import { mapAt } from "../../src/streams/pre-merge.js";
import { finishBlindReview, preMergeReview, type BlindReview } from "../../src/streams/blind-review.js";
import { reviewReuse } from "../../src/streams/rereview.js";
import { dropObject, git, tempRepo, testProject } from "../helpers.js";
import { critical, landEnv } from "./merge-world.js";

/**
 * Scoped re-reviews (#339 P6). Class: review effort spent again on unchanged work, and the danger
 * of reused review evidence going stale. Guard: one table, a row per condition (a)–(e) of
 * src/streams/rereview.ts, each failing it alone; every row but the first must run a full review.
 */

const write = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};
const commitAll = (repo: string, msg: string) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
};

/**
 * main holds a small module graph; the branch `pr` changes src/a.ts (which imports src/util.ts and,
 * through src/barrel.ts, src/deep.ts; src/user.ts imports it). A full review passed the branch head.
 */
function repoWithReviewedPr() {
  const repo = tempRepo();
  const map = { areas: [{ name: "authority", code: ["src/authority/**"], docs: ["docs/a.md"], review: "before-merge" }, { name: "app", code: ["src/**"], docs: ["README.md"] }] };
  write(repo, "docs/doc-map.json", JSON.stringify(map));
  write(repo, "package.json", JSON.stringify({ name: "app", dependencies: { lodash: "1" } }));
  write(repo, "README.md", "# app\n");
  write(repo, "src/util.ts", "export const util = 1;\n");
  write(repo, "src/deep.ts", "export const deep = 1;\n");
  write(repo, "src/barrel.ts", 'export * from "./deep.js";\n');
  write(repo, "src/a.ts", 'import { util } from "./util.js";\nimport { deep } from "./barrel.js";\nimport fs from "node:fs";\nexport const a = util + deep;\n');
  write(repo, "src/user.ts", 'import { a } from "./a.js";\nexport const user = a;\n');
  write(repo, "src/other.ts", 'import _ from "lodash";\nexport const other = 1;\n');
  write(repo, "src/authority/grant.ts", "export const grant = 1;\n");
  commitAll(repo, "init");
  git(repo, "checkout", "-q", "-b", "pr");
  write(repo, "src/a.ts", 'import { util } from "./util.js";\nimport { deep } from "./barrel.js";\nimport fs from "node:fs";\nexport const a = util + deep + 1;\n');
  commitAll(repo, "feat: a");
  const reviewed = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  const project = testProject(repo);
  const ledger = project.ledger;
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

const ROWS: Row[] = [
  ["reuse: main changes a module the PR neither uses nor is used by", (r) => write(r, "src/other.ts", "export const other = 2;\n"), "reuse"],
  // (a) The merge commit is not the clean merge: it hides an edit of its own.
  ["(a) an edit made inside the merge commit", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /not a clean merge: it changes src\/util\.ts/, { inMerge: (r) => write(r, "src/util.ts", "export const util = 2;\n") }],
  // (a) A conflict, resolved by hand: the file both sides changed fails (b) before (a) can be asked.
  ["(a) a conflict resolved in the merge", (r) => write(r, "src/a.ts", "export const a = 0;\n"), /main changed files the PR changes too \(src\/a\.ts\)/, { inMerge: (r) => write(r, "src/a.ts", "export const a = 9;\n") }],
  // (b) main changed a PR file, and the merge was clean.
  ["(b) main changes a file the PR changes, without a conflict", (r) => write(r, "src/a.ts", '// header\nimport { util } from "./util.js";\nimport { deep } from "./barrel.js";\nimport fs from "node:fs";\nexport const a = util + deep;\n'), /main changed files the PR changes too \(src\/a\.ts\)/],
  // (c) What the PR's code imports changed.
  ["(c) main changes a file the PR's code imports", (r) => write(r, "src/util.ts", "export const util = 2;\n"), /the PR's src\/a\.ts uses src\/util\.ts, which the base changed/],
  ["(c) main changes a file the PR's code imports through a re-export", (r) => write(r, "src/deep.ts", "export const deep = 2;\n"), /the PR's src\/a\.ts uses src\/deep\.ts/],
  ["(c) main changes a file that imports the PR's code", (r) => write(r, "src/user.ts", 'import { a } from "./a.js";\nexport const user = a + 1;\n'), /the base's src\/user\.ts uses src\/a\.ts, which the PR changed/],
  ["(c) main adds a file that imports the PR's code", (r) => write(r, "src/new.ts", 'export { a } from "./a.js";\n'), /the base's src\/new\.ts uses src\/a\.ts/],
  ["(c) main changes a file that isn't a module", (r) => write(r, "README.md", "# app 2\n"), /README\.md is not a JS or TS module/],
  ["(c) main's code imports by a computed name", (r) => write(r, "src/other.ts", "export const load = (n: string) => import(n);\n"), /src\/other\.ts imports a module by a computed name/],
  ["(c) main's code imports a package that is no dependency", (r) => write(r, "src/other.ts", 'import x from "@/lib/x";\nexport const other = x;\n'), /src\/other\.ts imports @\/lib\/x, which is no Node built-in or dependency/],
  // (d) Risk and critical areas.
  ["(d) the stream has high-risk work", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /high-risk or strict work \(T1\)/, { setup: (w) => w.ledger.updateTask("T1", { risk: "high" }) }],
  ["(d) main's changes touch a before-merge area", (r) => write(r, "src/authority/grant.ts", "export const grant = 2;\n"), /main's changes touch before-merge areas \(authority\)/],
  // (e) The review reused must have passed on the exact parent, and been a full review.
  ["(e) the passed review is of another head than the merge's first parent", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /is not one merge on top of the reviewed/, { prior: (w) => ({ ...w.prior, head: w.prior.start }) }],
  ["(e) the earlier review was itself a reuse", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /was itself reused/, { prior: (w) => ({ ...w.prior, reused: { from: w.prior.start!, merge: w.prior.start!, files: [] } }) }],
  ["(e) a head that adds a commit after the merge", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /is not one merge on top of the reviewed/, {
    head: (w) => {
      git(w.repo, "checkout", "-q", "pr");
      git(w.repo, "commit", "-q", "--allow-empty", "-m", "fix: more");
      const h = git(w.repo, "rev-parse", "HEAD");
      git(w.repo, "checkout", "-q", "main");
      return h;
    },
  }],
  ["(e) the merged commit is not on the forge's base", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /is not on main/, { base: (w) => w.prior.start! }],
  // Fail closed: a git read that fails is "not certain".
  ["a failed git read", (r) => write(r, "src/other.ts", "export const other = 2;\n"), /can't tell whether the review of .* still holds/, { base: () => "f".repeat(40) }],
];

describe("scoped re-reviews: a passed review covers a clean, unrelated main merge, and nothing else (#339 P6)", () => {
  it.each(ROWS)("%s", (_name, change, want, o = {}) => {
    const w = repoWithReviewedPr();
    o.setup?.(w);
    const merged = mergeMain(w.repo, change, o.inMerge);
    const base = o.base ? o.base(w) : merged.base;
    const head = o.head ? o.head(w) : merged.head;
    const prior = o.prior ? o.prior(w) : w.prior;
    const d = reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", prior, { headSha: head, baseSha: base }, mapAt(w.repo, merged.base));
    if (want === "reuse") expect(d).toMatchObject({ reuse: true, merge: merged.base, files: ["src/other.ts"] });
    else {
      expect(d?.reuse).toBe(false);
      expect(d && !d.reuse ? d.why : "").toMatch(want);
    }
  });

  it("reuses nothing when there is no passed review of an earlier head", () => {
    const w = repoWithReviewedPr();
    const merged = mergeMain(w.repo, (r) => write(r, "src/other.ts", "export const other = 2;\n"));
    const at = { headSha: merged.head, baseSha: merged.base };
    const map = mapAt(w.repo, merged.base);
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", undefined, at, map)).toBeUndefined();
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", { ...w.prior, verdict: "issues" }, at, map)).toBeUndefined();
    expect(reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", { ...w.prior, status: "pending", verdict: undefined }, at, map)).toBeUndefined();
  });

  it("runs a full review when the merge's objects can't be read", () => {
    const w = repoWithReviewedPr();
    const merged = mergeMain(w.repo, (r) => write(r, "src/other.ts", "export const other = 2;\n"));
    dropObject(w.repo, `${merged.head}^{tree}`);
    const d = reviewReuse(w.ledger, w.repo, loadConfig(w.repo), "s", w.prior, { headSha: merged.head, baseSha: merged.base }, mapAt(w.repo, merged.base));
    expect(d).toMatchObject({ reuse: false, why: expect.stringContaining("can't tell whether the review of") });
  });
});

describe("the landing check reuses a passed pre-merge review for a clean, unrelated main merge (#339 P6)", () => {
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
    const { w, env, reviewed } = await passedThenMerged("lexer.ts", "export const lex = 1;\n");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("merged");
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "done", verdict: "clean", round: 1, reused: { from: reviewed, files: ["lexer.ts"] } });
    const ev = env.ledger.listEvents({ kind: "stream.premerge_review_reused" });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ stream: "parser", reviewed_head: reviewed, main_files: ["lexer.ts"], round: 1 });
    // One pre-merge review was asked for, of the head before; the other request is the post-merge review.
    expect(env.ledger.listEvents({ kind: "stream.blind_review_requested" }).filter((e) => (e.payload as { before_merge?: boolean }).before_merge)).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(true);
  });

  it("asks for a full review, saying why, when main's changes touch a before-merge area", async () => {
    const { w, env } = await passedThenMerged("src/authority/helper.ts", "export const h = 1;\n");
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain(`waits for a blind review of ${w.head().slice(0, 7)}`);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", round: 2 });
    const asked = env.ledger.listEvents({ kind: "stream.blind_review_requested" }).at(-1)!.payload as { full_because?: string };
    expect(asked.full_because).toMatch(/before-merge areas \(authority\)/);
    expect(env.ledger.listEvents({ kind: "stream.premerge_review_reused" })).toHaveLength(0);
  });
});
