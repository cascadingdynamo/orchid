import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { landReady } from "../../src/streams/land.js";
import { REFETCH } from "../../src/streams/pre-merge.js";
import { headWaits, isActionable, waitLabel } from "../../src/streams/pressure.js";
import { finishOffer } from "../../src/streams/finish.js";
import { ownsPath } from "../../src/streams/next.js";
import { blindBrief, blindReview, finishBlindReview, pendingBlindReviews, preMergeReview, recordFinding, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { syncGitHub } from "../../src/github/record.js";
import { dropObject, git } from "../helpers.js";
import { landEnv, critical, heldForReview } from "./merge-world.js";

/**
 * Review before merge for critical areas (#110): which PRs a fresh blind review must pass first,
 * and where the gate reads the doc map from.
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("review before merge for critical areas (#110)", () => {
  it("holds a PR touching a before-merge area until a fresh blind review passes its head; findings go back to the stream", async () => {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    expect((await landReady(env))[0]!.action).toBe("opened");
    w.ci.set(w.head(), "success");
    const held = await landReady(env);
    expect(held[0]!.action).toBe("waiting");
    expect(held[0]!.lines.join(" ")).toContain(`changes critical areas (authority), so PR #100 waits for a blind review of ${w.head().slice(0, 7)}`);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ when: "before-merge", status: "pending", head: w.head() });
    expect(pendingBlindReviews(env.ledger).map((r) => [r.stream, r.when])).toEqual([["parser", "before-merge"]]);
    expect(blindBrief(env.ledger, "parser")).toContain("before it merges");
    // The owner's own merge waits too, and no review is asked twice for one head.
    expect(await w.orchid("stream", "merge", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("waits for a blind review") });
    expect(env.ledger.listEvents({ kind: "stream.blind_review_requested" })).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(false);

    // A fake reviewer (no real agent) reproduces a problem: a fix task in the stream, not an issue.
    const fix = recordFinding(env.ledger, "parser", { title: "Grant skips the owner check", scenario: "A worker grants itself merge.", evidence: "$ orchid grant w1 merge\ngranted", relevance: "security", impact: "a worker merges its own PR", cause: "grant skips requireOwner" }, "rev-1", undefined, env);
    expect(fix).toMatchObject({ id: "PRE-parser-1", status: "ready", lane: "fix", stream_id: "parser" });
    expect(finishBlindReview(env.ledger, "parser", "rev-1")).toMatchObject({ when: "before-merge", verdict: "issues", flaggedApproved: false });
    expect(await landReady(env)).toEqual([]);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    const gh = new FakeIssueSource();
    await syncGitHub(env.ledger, { ...env.config, github: { repo: "me/app", label: "orchid", roadmap: false } }, gh);
    expect([...gh.issues.values()].map((i) => i.title)).not.toContain("Grant skips the owner check");

    // The stream fixes it and pushes; the new head gets a fresh review, which passes with a note.
    w.commitOnBranch("fix: owner check in grant");
    env.ledger.updateTask("PRE-parser-1", { status: "done" });
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain(`waits for a blind review of ${w.head().slice(0, 7)}`);
    const passed = finishBlindReview(env.ledger, "parser", "rev-2", ["the grant message is vague"]);
    expect(passed).toMatchObject({ verdict: "clean", flagged: ["the grant message is vague"], flaggedApproved: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ before_merge: true, flagged_approved: true });
    expect((await landReady(env))[0]!.action).toBe("merged");
    // The post-merge blind review still runs.
    expect(blindReview(env.ledger, "parser")).toMatchObject({ status: "pending" });
    expect(blindReview(env.ledger, "parser")!.when).toBeUndefined();
    expect(pendingBlindReviews(env.ledger).map((r) => [r.stream, r.when])).toEqual([["parser", undefined]]);
  });

  it("lets an ordinary PR through with no review before merge, and still reviews it after", async () => {
    const w = await critical("lexer.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.action).toBe("merged");
    expect(preMergeReview(env.ledger, "parser")).toBeUndefined();
    expect(blindReview(env.ledger, "parser")).toMatchObject({ status: "pending" });
    // A post-merge review records flagged-and-approved too.
    expect(finishBlindReview(env.ledger, "parser", "rev-1", ["edge case looked odd"])).toMatchObject({ verdict: "clean", flaggedApproved: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ before_merge: false, flagged_approved: true });
  });

  it("records the owner's own review as theirs", async () => {
    const { w, env } = await heldForReview();
    expect(await w.orchid("review", "done", "parser")).toMatchObject({ code: 0 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "done", verdict: "clean", byOwner: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ by_owner: true, before_merge: true });
  });

  it("refuses a finding once the pre-merge review is done, instead of opening a review of a stream that has not landed", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("review", "done", "parser")).code).toBe(0);
    expect(() => recordFinding(env.ledger, "parser", { title: "late", scenario: "s", evidence: "e", relevance: "plan", impact: "i", cause: "c" }, "rev-1", undefined, env)).toThrow(/no blind review waiting/);
    expect(await w.orchid("review", "finding", "parser", "--title", "late", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c")).toMatchObject({ code: 1, err: expect.stringContaining("no blind review waiting") });
    expect(blindReview(env.ledger, "parser")).toBeUndefined();
    expect(env.ledger.listTasks().map((t) => t.id)).not.toContain("REV-parser-1");
  });

  it("reads the base from the forge: moving the local base refs back past the doc map doesn't skip the review", async () => {
    const w = await critical("src/authority/grant.ts");
    // While the checks are read, an agent points both base refs at the commit before the map existed.
    const before = git(w.repo, "rev-parse", "main~1");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.ci.onCheck = () => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", before);
      git(w.repo, "update-ref", "refs/heads/main", before);
    };
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain("changes critical areas (authority)");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  // Packed or loose, the map can't be read: the test must not depend on how git stores objects (#259).
  it.each([["loose objects", false], ["objects packed by git gc", true]])("holds the PR when the base's doc map can't be read, not only when it doesn't parse (%s)", async (_, packed) => {
    const w = await critical("src/authority/grant.ts");
    // The base lists docs/doc-map.json, but as a gitlink to a commit this repository doesn't have:
    // \`git ls-tree\` sees the path and \`git cat-file blob\` fails, wherever git keeps its objects.
    git(w.repo, "rm", "-q", "--cached", "docs/doc-map.json");
    git(w.repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},docs/doc-map.json`);
    git(w.repo, "commit", "-q", "-m", "docs: unreadable map");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    // The branch holds that main, so nothing else holds it (#622: a PR behind main waits for main first).
    git(w.repo, "checkout", "-q", "orchid/parser");
    git(w.repo, "merge", "-q", "--no-edit", "main");
    git(w.repo, "checkout", "-q", "main");
    if (packed) {
      for (const repo of [w.repo, w.remote]) {
        git(repo, "gc", "-q", "--prune=now");
        // gc really packed everything: no loose objects are left for the test to lean on.
        expect(git(repo, "count-objects", "-v")).toMatch(/^count: 0$/m);
      }
    }
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    // The gate reader names what is there instead of a file (#322): a link, never a map with no areas.
    expect(r[0]!.lines.join(" ")).toMatch(/can't tell whether it changes a critical area, because docs\/doc-map\.json at .* is a submodule link, not a file/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("holds the PR when git can't list what the branch changes (#293)", async () => {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    // The head's tree is gone from the object store: the branch point is found, but the diff fails.
    dropObject(w.repo, `${w.head()}^{tree}`);
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    expect(r[0]!.lines.join(" ")).toContain(`can't tell whether it changes a critical area, because git could not list the files ${w.head().slice(0, 7)} changes since ${git(w.repo, "merge-base", "main", w.head()).slice(0, 7)}. ${REFETCH}`);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("counts a change to a before-merge area's code as critical", async () => {
    const w = await critical("docs/doc-map.json");
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/old/**"], docs: ["docs/authority.md"], review: "before-merge" }, { name: "parser", code: ["lexer.ts"], docs: ["README.md"] }] }));
    git(w.repo, "commit", "-q", "-am", "docs: narrow the authority area");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain("critical areas (the review fields of docs/doc-map.json)");
  });

  it("keeps the files that enforce the review, and the forge and ledger code, in before-merge areas of Orchid's own doc map", () => {
    const map = JSON.parse(readFileSync(new URL("../../docs/doc-map.json", import.meta.url), "utf8")) as { areas: { code: string[]; review?: string }[] };
    const critical = map.areas.filter((a) => a.review === "before-merge").flatMap((a) => a.code);
    for (const f of ["src/cli/honesty.ts", "src/authority/review-gate.ts", "src/docs/docs-config.ts", "src/streams/pre-merge.ts", "src/streams/blind-review.ts", "src/forge/pulls.ts", "src/forge/gitlab.ts", "src/ledger/ledger.ts", "src/ledger/schema.ts", "src/authority/actor.ts"]) {
      expect(ownsPath(critical, f), f).toBe(true);
    }
  });

  it("counts a change to the doc map's review fields as critical", async () => {
    const w = await critical("docs/doc-map.json");
    // The branch drops the field: the base's map still holds it, and the change itself is held.
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/**"], docs: ["docs/authority.md"] }] }));
    git(w.repo, "commit", "-q", "-am", "docs: drop the review field");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain("critical areas (the review fields of docs/doc-map.json)");
  });

  it("fails closed when the base's doc map does not parse", async () => {
    const w = await critical("lexer.ts");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), "{ not json");
    git(w.repo, "commit", "-q", "-am", "docs: broken map");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "checkout", "-q", "orchid/parser");
    git(w.repo, "merge", "-q", "--no-edit", "main");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    expect(r[0]!.lines.join(" ")).toMatch(/can't tell whether it changes a critical area, because docs\/doc-map\.json at .* does not parse \(.*\)\. Fix docs\/doc-map\.json on main; Orchid tries again on its own\./);
  });

  /** The PR held at its third pre-merge review round, of its real head. */
  async function roundThree() {
    const { w, env } = await heldForReview();
    requestPreMergeReview(env.ledger, "parser", { head: "a".repeat(40), areas: ["authority"] });
    w.commitOnBranch("fix: round three");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    await landReady(env);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", round: 3, head: w.head() });
    return { w, env };
  }
  const issue = { scenario: "A worker grants itself merge.", evidence: "$ orchid grant w1 merge\ngranted", impact: "a worker merges its own PR" };

  it("from round 3, a remaining security defect keeps the PR held and tells the owner (#623)", async () => {
    const { w, env } = await roundThree();
    const fix = recordFinding(env.ledger, "parser", { ...issue, title: "Grant skips the owner check", relevance: "security", cause: "grant skips requireOwner" }, "rev-3", undefined, env);
    expect(fix).toMatchObject({ status: "ready", stream_id: "parser" });
    // The owner is told when it is found (Discord posts this event to them).
    const told = env.ledger.listEvents({ kind: "stream.premerge_rounds" });
    expect(told).toHaveLength(1);
    expect(String(told[0]!.payload.text)).toContain(`Owner: pre-merge review round 3 for parser still has ${fix.id} (a security defect) open`);
    expect(finishBlindReview(env.ledger, "parser", "rev-3")).toMatchObject({ verdict: "issues" });
    // It blocks: the stream works on the fix, and the PR does not merge.
    await landReady(env);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect(env.ledger.listEvents({ kind: "stream.premerge_rounds" })).toHaveLength(1);
  });

  it("from round 3, only improvements let the PR merge: they wait in the inbox for the owner (#623)", async () => {
    const { w, env } = await roundThree();
    const later = recordFinding(env.ledger, "parser", { ...issue, title: "The grant message is vague", relevance: "improvement", cause: "message wording" }, "rev-3", undefined, env);
    expect(later).toMatchObject({ status: "inbox", stream_id: null });
    expect(finishBlindReview(env.ledger, "parser", "rev-3")).toMatchObject({ verdict: "clean", findings: [later.id] });
    // A second party: the PR waits until the orchestrator has looked at it with the request in view.
    const waiting = (await landReady(env))[0]!;
    expect(waiting.action).toBe("waiting");
    expect(waiting.lines.join(" ")).toContain(`waits for the orchestrator's look at ${later.id}`);
    // The orchestrator's own to-do, never a finish task that could build the improvement into the PR.
    expect(headWaits(env.ledger, "parser")!.kinds).toEqual(["orchestrator"]);
    expect(finishOffer(env.ledger, env.config)).toBeUndefined();
    // No slot is kept for a fix round that never comes, and the stream list says what it waits for.
    expect(isActionable("orchestrator")).toBe(false);
    expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).toBe("waiting for the orchestrator's look at review findings");
    // The look can't wait forever: `orchid next` gives it to the orchestrator as its own step.
    expect((await w.orchid("next")).out).toContain(`Look at the pre-merge findings of stream parser the blind review did not call corrections: ${later.id}. Its PR waits for you.`);
    expect((await w.orchid("task", "update", later.id, "--recommend", "note", "--why", "Wording only; nothing breaks.")).code).toBe(0);
    expect((await landReady(env))[0]!.action).toBe("merged");
    expect(w.pulls.prs[0]!.merged).toBe(true);
    expect(env.ledger.listEvents({ kind: "stream.premerge_rounds" })).toHaveLength(0);
  });

  it("the orchestrator marks a mislabelled pre-merge finding a correction: fixed in the stream, and the PR waits (#623)", async () => {
    const { w, env } = await roundThree();
    const real = recordFinding(env.ledger, "parser", { ...issue, title: "Grant works for anyone", relevance: "improvement", cause: "grant has no owner check" }, "rev-3", undefined, env);
    const extra = recordFinding(env.ledger, "parser", { ...issue, title: "Grant could also revoke", relevance: "outside", cause: "no revoke command" }, "rev-3", undefined, env);
    expect(real).toMatchObject({ status: "inbox", stream_id: null });
    finishBlindReview(env.ledger, "parser", "rev-3");
    // Outside the request is scope only the owner adds: never made stream work by a mark.
    expect(await w.orchid("task", "update", extra.id, "--correction")).toMatchObject({ code: 1, err: expect.stringContaining("outside the owner's request") });
    expect(env.ledger.getTask(extra.id)).toMatchObject({ status: "inbox", stream_id: null });
    expect((await w.orchid("task", "update", real.id, "--correction")).code).toBe(0);
    expect(env.ledger.getTask(real.id)).toMatchObject({ status: "ready", stream_id: "parser" });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ verdict: "issues" });
    await landReady(env);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    // From round 3 the owner hears of it, as of any open correction.
    expect(String(env.ledger.listEvents({ kind: "stream.premerge_rounds" }).at(-1)?.payload.text ?? "")).toContain(`${real.id} (marked a correction by the orchestrator)`);
  });

  it("a correction held in the inbox by the follow-up cap waits for the owner's decision, never a finish task (#623)", async () => {
    const { w, env } = await roundThree();
    const capped = { ...env, config: { ...env.config, followUpCap: 1 } };
    // A parent still at work: the cap pauses it once it has one open follow-up.
    env.ledger.updateTask("T1", { status: "running" });
    const first = recordFinding(env.ledger, "parser", { ...issue, title: "Grant ignores --expires", relevance: "plan", cause: "expires flag unread" }, "rev-3", undefined, capped);
    const held = recordFinding(env.ledger, "parser", { ...issue, title: "Grant skips the owner check", relevance: "security", cause: "grant skips requireOwner" }, "rev-3", undefined, capped);
    expect(first).toMatchObject({ status: "ready", stream_id: "parser" });
    expect(held).toMatchObject({ status: "inbox", stream_id: null });
    finishBlindReview(env.ledger, "parser", "rev-3");
    // The stream's own work is done; the owner has the follow-ups question.
    env.ledger.updateTask(first.id, { status: "done" });
    env.ledger.updateTask("T1", { status: "done" });
    const text = (await landReady(env))[0]!.lines.join(" ");
    expect(text).toContain(`waits for your decision on ${held.id}`);
    // The owner's wait: no finish task while they decide.
    expect(headWaits(env.ledger, "parser")!.kinds).toEqual(["owner"]);
    expect(finishOffer(env.ledger, env.config)).toBeUndefined();
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("from round 3, an open plan correction is told to the owner too (#623)", async () => {
    const { env } = await roundThree();
    const fix = recordFinding(env.ledger, "parser", { ...issue, title: "Grant ignores --expires", relevance: "plan", cause: "expires flag unread" }, "rev-3", undefined, env);
    expect(fix).toMatchObject({ status: "ready", stream_id: "parser" });
    expect(String(env.ledger.listEvents({ kind: "stream.premerge_rounds" }).at(-1)?.payload.text ?? "")).toContain(`${fix.id} (the accepted plan is broken) open`);
  });

  it("from review round 3, a finding's fix is a class round, and the owner's notice names the plan's class (#339 P3)", async () => {
    const { w, env } = await heldForReview();
    const finding = { title: "Grant skips the owner check", scenario: "A worker grants itself merge.", evidence: "$ orchid grant w1 merge\ngranted", relevance: "security", impact: "a worker merges its own PR", cause: "grant skips requireOwner" };
    const early = recordFinding(env.ledger, "parser", finding, "rev-1", undefined, env);
    finishBlindReview(env.ledger, "parser", "rev-1");
    expect((await w.orchid("task", "show", early.id)).out).not.toContain("Class round");
    for (const h of ["a", "b"]) requestPreMergeReview(env.ledger, "parser", { head: h.repeat(40), areas: ["authority"] });
    const late = recordFinding(env.ledger, "parser", { ...finding, cause: "grant reads the role from the caller" }, "rev-3", undefined, env);
    finishBlindReview(env.ledger, "parser", "rev-3");
    const shown = (await w.orchid("task", "show", late.id)).out;
    expect(shown).toContain("Class round: pre-merge review round 3 of parser found this, so a point fix may not be enough. Before fixing:");
    expect(shown).toContain('- Write the class analysis (the "Class and foundation" section of `orchid spec template`) in T1\'s plan if it has none, or correct it if this finding proves it wrong.');
    expect(shown).toContain("- Name the structural option: stop patching and change the structure, so the rule is made in one place.");
    expect(shown).toContain("- A point fix can still be right: say why in the stream's notes.");

    // The next round's notice names the class the plan gives.
    for (const t of [early, late]) env.ledger.updateTask(t.id, { status: "done" });
    writeFileSync(path.join(w.repo, ".orchid", "plans", "T1.md"), "# T1\n\n## Class and foundation\n- Class: 1, re-implementing\u200b another `program`'s\u0007 parser.\n");
    w.commitOnBranch("fix: round four");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    await landReady(env);
    // Round 4 finds a security defect again: the owner's notice names it and the plan's class.
    const again = recordFinding(env.ledger, "parser", { ...finding, cause: "grant trusts the environment" }, "rev-4", undefined, env);
    const told = String(env.ledger.listEvents({ kind: "stream.premerge_rounds" }).at(-1)!.payload.text);
    expect(told).toContain(`Owner: pre-merge review round 4 for parser still has ${again.id} (a security defect) open`);
    // The plan's words, quoted as code with control and format characters gone.
    expect(told).toContain("Its plan says the class is ``1, re-implementing another `program`'s parser.`` (the plan's words).");
  });
});
