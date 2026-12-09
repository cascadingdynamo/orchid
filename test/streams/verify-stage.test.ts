import { describe, expect, it } from "vitest";
import type { CliRunner } from "../../src/forge/cli.js";
import { makeForge } from "../../src/forge/forge.js";
import { GlabCiSource, GlabPullRequests } from "../../src/forge/gitlab.js";
import { TeaPullRequests } from "../../src/forge/gitea.js";
import { checksState, GhPullRequests, type PullRequests } from "../../src/forge/pulls.js";
import { GhCiSource, type CiSource } from "../../src/github/ci.js";
import { landReady } from "../../src/streams/land.js";
import { ciWait } from "../../src/streams/merge.js";
import { recordWait } from "../../src/streams/pressure.js";
import { cancelledByOrchid, NOT_READY_LABEL, syncVerifyStage, syncVerifyStages, verifyStage } from "../../src/streams/verify-stage.js";
import { finish, landEnv, world, type World } from "./merge-world.js";

/**
 * Verification by lifecycle state (#339 P4, P5): Orchid marks its own PR not ready to land while
 * its head goes back for fixes, cancels that exact head's CI runs, and takes the mark off (starting
 * cancelled runs again) when the head is a landing candidate once more. Required checks are never
 * passed by skipping.
 */

const BRANCH = "orchid/parser";
const readyCalls = (w: World) => w.pulls.calls.filter((c) => c.startsWith("ready"));
const labels = (w: World) => w.pulls.prs[0]!.labels ?? [];

async function opened() {
  const w = await world();
  const env = landEnv(w);
  finish(w);
  await landReady(env);
  expect(w.pulls.prs).toHaveLength(1);
  const stream = () => env.ledger.getStream("parser")!;
  return { w, env, stream };
}

describe("a landing candidate and a head sent back", () => {
  it("a finished stream's PR is a candidate: no label, nothing cancelled", async () => {
    const { w, env, stream } = await opened();
    w.ci.set(w.head(), null);
    await landReady(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    expect(readyCalls(w)).toEqual([]);
    expect(labels(w)).not.toContain(NOT_READY_LABEL);
    expect(w.ci.cancelled).toEqual([]);
  });

  it("changes requested: the PR is labelled not ready and the runs of exactly its head are cancelled, once", async () => {
    const { w, env, stream } = await opened();
    const head = w.head();
    w.ci.set(head, null);
    await landReady(env);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(env);
    expect(verifyStage(env.ledger, stream())).toMatchObject({ stage: "working", head });
    expect(labels(w)).toContain(NOT_READY_LABEL);
    expect(w.ci.cancelled).toEqual([{ sha: head, branch: BRANCH, pr: 100 }]);
    expect(env.ledger.listEvents({ kind: "stream.verify_stage" }).at(-1)!.payload).toMatchObject({ stage: "working", sha: head });
    // Only on a change of stage: another pass neither labels nor cancels again.
    await landReady(env);
    expect(w.ci.cancelled).toHaveLength(1);
    expect(readyCalls(w)).toEqual(["ready 100 false"]);
    expect(env.ledger.listEvents({ kind: "stream.verify_stage" })).toHaveLength(2);
  });

  it("a review withdrawn with no new push, on a forge whose label removal starts a run: that run counts, nothing is rerun too", async () => {
    const { w, env, stream } = await opened();
    // As GitHub with a workflow on `unlabeled`: taking the label off starts the head's run.
    const pulls = Object.assign(Object.create(w.pulls) as PullRequests, {
      setReadyToLand: async (n: number, ready: boolean) => {
        await w.pulls.setReadyToLand(n, ready);
        // Its first check reports before the test jobs do.
        if (ready) w.ci.runs.set(w.head(), [...(w.ci.runs.get(w.head()) ?? []), { name: "plan", status: "in_progress", conclusion: null }]);
      },
    });
    const e = { ...env, pulls };
    w.ci.set(w.head(), null);
    await landReady(e);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(e);
    w.pulls.reviews.set(100, []);
    await landReady(e);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    expect(labels(w)).not.toContain(NOT_READY_LABEL);
    await landReady(e);
    w.ci.runs.set(w.head(), [{ name: "plan", status: "completed", conclusion: "success" }, { name: "ubuntu-latest · Node 22", status: "completed", conclusion: "cancelled" }, { name: "ubuntu-latest · Node 22", status: "completed", conclusion: "success" }]);
    await landReady(e);
    await landReady(e);
    expect(readyCalls(w)).toEqual(["ready 100 false", "ready 100 true"]);
    expect(w.ci.rerun).toEqual([]);
  });

  it("a review withdrawn with no new push, on a forge whose label removal starts no run: the cancelled run starts again once, and the wait says Orchid cancelled it (review of #445)", async () => {
    const { w, env, stream } = await opened();
    const head = w.head();
    w.ci.set(head, null);
    await landReady(env);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(env);
    w.pulls.reviews.set(100, []);
    const back = await landReady(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    // The pass that sees it come back says why CI is not green: not "failed", but cancelled by Orchid.
    expect(back[0]!.lines.join(" ")).toContain(`Orchid cancelled CI on ${head.slice(0, 7)} when it went back for fixes, so its checks did not finish. Rerun them on the forge, or push a new commit`);
    // Nothing else ran the head, so a later pass starts the cancelled run again, once.
    await landReady(env);
    expect(w.ci.rerun).toEqual([1010]);
    for (let i = 0; i < 3; i++) await landReady(env);
    expect(w.ci.rerun).toEqual([1010]);
    // It runs again, so the wait is CI's own again.
    expect(cancelledByOrchid(env.ledger, "parser", head)).toBeUndefined();
  });

  it("a cancelled run the forge refuses to start again is asked for once, not every pass", async () => {
    const { w, env } = await opened();
    w.ci.set(w.head(), null);
    await landReady(env);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(env);
    w.ci.refuseRerun.add(1010);
    w.pulls.reviews.set(100, []);
    for (let i = 0; i < 5; i++) await landReady(env);
    expect(w.ci.rerun).toEqual([1010]);
    expect(env.ledger.listEvents({ kind: "stream.verify_stage" }).at(-1)!.payload.did).toEqual(["could not start again 1010: rerun them on the forge"]);
  });

  it("where no label comes off, the cancelled runs start again, each tried once even when the forge refuses one (review of #445)", async () => {
    const { w, env, stream } = await opened();
    const pulls = Object.assign(Object.create(w.pulls) as PullRequests, { setReadyToLand: undefined });
    const e = { ...env, pulls };
    w.ci.runs.set(w.head(), [{ name: "a", status: "in_progress", conclusion: null }, { name: "b", status: "queued", conclusion: null }]);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(e);
    expect(w.ci.cancelled).toHaveLength(1);
    w.ci.refuseRerun.add(1011);
    w.pulls.reviews.set(100, []);
    await landReady(e);
    await landReady(e);
    await landReady(e);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    expect(w.ci.rerun).toEqual([1010, 1011]);
    expect(env.ledger.listEvents({ kind: "stream.verify_stage" }).at(-1)!.payload.did).toEqual([`started again 1010 on ${w.head().slice(0, 7)}`, "could not start again 1011: rerun them on the forge"]);
  });

  it("a fix pushed before its task is marked done is the next candidate: its runs are neither cancelled nor started twice", async () => {
    const { w, env, stream } = await opened();
    const first = w.head();
    // Between two passes: a fix task appears, and its fix is pushed as a new head.
    env.ledger.addTask({ id: "PRE-parser-1", title: "Fix the finding", status: "ready", stream_id: "parser" });
    w.commitOnBranch("fix: the finding");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    const fix = w.head();
    expect(fix).not.toBe(first);
    w.ci.set(fix, null);
    await landReady(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("working");
    expect(w.ci.cancelled).toEqual([]);
    env.ledger.updateTask("PRE-parser-1", { status: "done" });
    await landReady(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    expect(readyCalls(w)).toEqual(["ready 100 false", "ready 100 true"]);
    expect(w.ci.rerun).toEqual([]);
  });

  it("a forge that refuses the label is logged once per head, not every pass", async () => {
    const { w, env, stream } = await opened();
    const pulls = Object.assign(Object.create(w.pulls) as PullRequests, {
      setReadyToLand: async () => {
        throw new Error("HTTP 403: Resource not accessible by integration");
      },
    });
    env.ledger.addTask({ id: "PRE-parser-1", title: "Fix", status: "ready", stream_id: "parser" });
    for (let i = 0; i < 3; i++) await syncVerifyStages({ ...env, pulls });
    expect(env.ledger.listEvents({ kind: "stream.verify_stage_failed" })).toHaveLength(1);
    w.commitOnBranch("fix: more");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    for (let i = 0; i < 2; i++) await syncVerifyStages({ ...env, pulls });
    expect(env.ledger.listEvents({ kind: "stream.verify_stage_failed" })).toHaveLength(2);
    // Still not recorded, so a forge that recovers gets the label on the next pass.
    await syncVerifyStages(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("working");
    expect(labels(w)).toContain(NOT_READY_LABEL);
  });

  it("a fix task makes the head not ready even though the land pass no longer merges the stream; a new head is not rerun", async () => {
    const { w, env, stream } = await opened();
    const first = w.head();
    w.ci.set(first, null);
    env.ledger.addTask({ id: "PRE-parser-1", title: "Fix the finding", status: "ready", stream_id: "parser" });
    await landReady(env);
    expect(verifyStage(env.ledger, stream())).toMatchObject({ stage: "working", why: "tasks not done: PRE-parser-1" });
    expect(labels(w)).toContain(NOT_READY_LABEL);
    expect(w.ci.cancelled).toEqual([{ sha: first, branch: BRANCH, pr: 100 }]);
    // The fix is pushed as a new head and the task is done: that head is the candidate.
    w.commitOnBranch("fix: the finding");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    env.ledger.updateTask("PRE-parser-1", { status: "done" });
    await landReady(env);
    expect(verifyStage(env.ledger, stream()).stage).toBe("candidate");
    expect(labels(w)).not.toContain(NOT_READY_LABEL);
    expect(w.ci.rerun).toEqual([]);
  });

  it("cancels only the head that was sent back: findings on an older head cancel nothing on the PR's new head", async () => {
    const { w, env, stream } = await opened();
    recordWait(env.ledger, env, "parser", { number: 100, headSha: "0".repeat(40) }, [{ kind: "findings", text: "" }], Date.now(), []);
    await syncVerifyStage(env, stream());
    expect(labels(w)).toContain(NOT_READY_LABEL);
    expect(w.ci.cancelled).toEqual([]);
  });

  it("never touches a PR that is not Orchid's own", async () => {
    const { w, env } = await opened();
    const theirs = await w.pulls.create({ head: "someone/feature", base: "main", title: "Theirs", body: "" });
    w.ci.set(w.head(), null);
    w.pulls.reviews.set(100, ["alice"]);
    w.pulls.reviews.set(theirs.number, ["bob"]);
    await landReady(env);
    await landReady(env);
    expect(w.pulls.calls.filter((c) => c.includes(String(theirs.number)))).toEqual([]);
    expect(w.ci.cancelled.map((c) => c.branch)).toEqual([BRANCH]);
  });

  it("a forge that can neither label nor cancel leaves CI as it is, and the pass goes on", async () => {
    const { w, env, stream } = await opened();
    const pulls = Object.assign(Object.create(w.pulls) as PullRequests, { setReadyToLand: undefined });
    const ci: CiSource = { checkRuns: (sha) => w.ci.checkRuns(sha) };
    env.ledger.addTask({ id: "PRE-parser-1", title: "Fix", status: "ready", stream_id: "parser" });
    expect(await syncVerifyStage({ ...env, pulls, ci }, stream())).toContain("not ready to land");
    expect(readyCalls(w)).toEqual([]);
    expect(w.ci.cancelled).toEqual([]);
  });

  it("a project that lands without PRs gets no label and no cancel", async () => {
    const w = await world({ merge: { requirePr: false, requiredChecks: ["ubuntu-latest · Node 22"] } });
    finish(w);
    expect(await landReady(landEnv(w))).toEqual([]);
    expect(w.pulls.calls).toEqual([]);
    expect(w.ci.cancelled).toEqual([]);
  });
});

describe("a skipped required check is not a pass", () => {
  it("only skipped: not green, said so, and the land pass reads it as CI to fix", async () => {
    const s = checksState([{ name: "win", status: "completed", conclusion: "skipped" }, { name: "linux", status: "completed", conclusion: "success" }], ["win", "linux"]);
    expect(s).toMatchObject({ green: false, skipped: ["win"], passed: ["linux"] });
    // A run that passed on the same commit counts, as a rerun does.
    expect(checksState([{ name: "win", status: "completed", conclusion: "skipped" }, { name: "win", status: "completed", conclusion: "success" }], ["win"]).green).toBe(true);
    // Without a required list nothing changes: a skipped job among others is not a failure.
    expect(checksState([{ name: "a", status: "completed", conclusion: "skipped" }, { name: "b", status: "completed", conclusion: "success" }]).green).toBe(true);
    const w = await world();
    w.ci.set("abc", "skipped");
    expect(await ciWait({ pulls: w.pulls, ci: w.ci, config: landEnv(w).config }, "main", "abc")).toMatchObject({ kind: "ci-failed", text: expect.stringContaining("skipped, which is not a pass: ubuntu-latest · Node 22") });
  });
});

/** Answers each call from a list of [match, reply] rules and records the calls. */
function fakeCli(rules: [RegExp, unknown][]): { run: CliRunner; calls: string[] } {
  const calls: string[] = [];
  const run: CliRunner = async (bin, args) => {
    const line = [bin, ...args].join(" ");
    calls.push(line);
    for (const [re, reply] of rules)
      if (re.test(line)) {
        if (reply instanceof Error) throw reply;
        return typeof reply === "string" ? reply : JSON.stringify(reply);
      }
    return "";
  };
  return { run, calls };
}

describe("each forge", () => {
  const SHA = "a".repeat(40);
  it("GitHub cancels the unfinished runs of exactly that commit, branch and repository", async () => {
    const run = (id: number, more: Record<string, unknown>) => ({ id, name: `CI ${id}`, status: "queued", head_sha: SHA, head_branch: BRANCH, head_repository: { full_name: "Me/App" }, ...more });
    const { run: cli, calls } = fakeCli([
      [/GET repos\/me\/app\/actions\/runs/, { workflow_runs: [run(1, {}), run(2, { status: "in_progress" }), run(3, { status: "completed" }), run(4, { head_sha: "b".repeat(40) }), run(5, { head_branch: "main" }), run(6, { head_repository: { full_name: "fork/app" } }), run(7, { status: "waiting" })] }],
      [/runs\/7\/cancel/, new Error("HTTP 409: Cannot cancel a workflow run that is completed.")],
      [/runs\/2\/rerun/, new Error("HTTP 403: This workflow run is too old to rerun.")],
    ]);
    const ci = new GhCiSource("me/app", "gh", cli);
    expect(await ci.cancelRuns({ sha: SHA, branch: BRANCH, pr: 100 })).toEqual([{ id: 1, name: "CI 1" }, { id: 2, name: "CI 2" }]);
    expect(calls[0]).toContain(`head_sha=${SHA}`);
    expect(calls.filter((c) => c.includes("/cancel"))).toEqual(["gh api -X POST repos/me/app/actions/runs/1/cancel", "gh api -X POST repos/me/app/actions/runs/2/cancel", "gh api -X POST repos/me/app/actions/runs/7/cancel"]);
    // One refused rerun does not stop the rest, and the result says which started.
    expect(await ci.rerunRuns([2, 1])).toEqual([1]);
    expect(calls.slice(-2)).toEqual(["gh api -X POST repos/me/app/actions/runs/2/rerun", "gh api -X POST repos/me/app/actions/runs/1/rerun"]);
  });

  it("GitHub labels the PR not ready, and taking a label that is not there off is fine", async () => {
    const { run, calls } = fakeCli([[/DELETE/, new Error("HTTP 404: Label does not exist")]]);
    const pulls = new GhPullRequests("me/app", run);
    await pulls.setReadyToLand(7, false);
    await pulls.setReadyToLand(7, true);
    expect(calls).toEqual([`gh api -X POST repos/me/app/issues/7/labels -f labels[]=${NOT_READY_LABEL}`, `gh api -X DELETE repos/me/app/issues/7/labels/${encodeURIComponent(NOT_READY_LABEL)}`]);
    const failing = new GhPullRequests("me/app", fakeCli([[/DELETE/, new Error("HTTP 403: Forbidden")]]).run);
    await expect(failing.setReadyToLand(7, true)).rejects.toThrow(/403/);
  });

  it("GitLab cancels unfinished pipelines of that commit on the branch or the merge request's refs, and starts one when ready", async () => {
    const p = (id: number, more: Record<string, unknown>) => ({ id, status: "running", ref: BRANCH, sha: SHA, ...more });
    const { run, calls } = fakeCli([[/GET projects\/me%2Fapp\/pipelines/, [p(1, {}), p(2, { ref: "refs/merge-requests/100/head", status: "pending" }), p(3, { status: "success" }), p(4, { ref: "main" }), p(5, { sha: "b".repeat(40) }), p(6, { ref: "refs/merge-requests/99/head" })]]]);
    const ci = new GlabCiSource("me/app", undefined, run);
    expect((await ci.cancelRuns({ sha: SHA, branch: BRANCH, pr: 100 })).map((r) => r.id)).toEqual([1, 2]);
    expect(calls.filter((c) => c.includes("/cancel"))).toEqual(["glab api -X POST projects/me%2Fapp/pipelines/1/cancel", "glab api -X POST projects/me%2Fapp/pipelines/2/cancel"]);
    const retry = new GlabCiSource("me/app", undefined, fakeCli([[/pipelines\/1\/retry/, new Error("HTTP 403")]]).run);
    expect(await retry.rerunRuns([1, 2])).toEqual([2]);
    const pulls = new GlabPullRequests("me/app", undefined, run);
    await pulls.setReadyToLand(100, false);
    await pulls.setReadyToLand(100, true);
    expect(calls.slice(-3)).toEqual([`glab api -X PUT projects/me%2Fapp/merge_requests/100 -f add_labels=${NOT_READY_LABEL}`, `glab api -X PUT projects/me%2Fapp/merge_requests/100 -f remove_labels=${NOT_READY_LABEL}`, "glab api -X POST projects/me%2Fapp/merge_requests/100/pipelines"]);
  });

  it("Gitea labels by id (made when first needed); it has no API to cancel a run, and says so", async () => {
    const { run, calls } = fakeCli([
      [/GET .*labels\?/, []],
      [/POST .*repos\/me\/app\/labels$/, { id: 12 }],
    ]);
    const pulls = new TeaPullRequests("me/app", { run });
    await pulls.setReadyToLand(5, false);
    expect(calls.at(-1)).toBe("tea api -X POST -F labels=[12] repos/me/app/issues/5/labels");
    await pulls.setReadyToLand(5, true);
    expect(calls.at(-1)).toBe("tea api -X DELETE repos/me/app/issues/5/labels/12");
    const gitea = makeForge("gitea", "me/app");
    expect(gitea.features.cancelCi).toBe(false);
    expect(gitea.ci().cancelRuns).toBeUndefined();
    expect(gitea.notes.join(" ")).toMatch(/no API to cancel an Actions run/);
  });

  it("guard: every forge can mark a PR, and each forge that says it can cancel has the call", () => {
    for (const kind of ["github", "gitlab", "gitea"] as const) {
      const f = makeForge(kind, "me/app");
      expect(typeof f.pulls().setReadyToLand, kind).toBe("function");
      expect(typeof f.ci().cancelRuns === "function", kind).toBe(f.features.cancelCi);
      expect(typeof f.ci().rerunRuns === "function", kind).toBe(f.features.cancelCi);
    }
  });
});
