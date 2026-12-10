import { describe, expect, it } from "vitest";
import type { CliRunner } from "../../src/forge/cli.js";
import { makeForge } from "../../src/forge/forge.js";
import { GlabCiSource, GlabPullRequests } from "../../src/forge/gitlab.js";
import { TeaPullRequests } from "../../src/forge/gitea.js";
import { checksState, GhPullRequests, type PullRequests } from "../../src/forge/pulls.js";
import { GhCiSource, type CiSource } from "../../src/github/ci.js";
import { landReady } from "../../src/streams/land.js";
import { ciWait } from "../../src/streams/merge.js";
import { integrationPressure, pressureLines, recordWait, waitLabel } from "../../src/streams/pressure.js";
import { cancelledByOrchid, clearStage, noRunnerWait, NOT_READY_LABEL, syncVerifyStage, syncVerifyStages, verifyStage } from "../../src/streams/verify-stage.js";
import { finish, landEnv, UBUNTU, world, type World } from "./merge-world.js";

/**
 * Verification by lifecycle state (#339 P4, P5): Orchid marks its own PR not ready to land while
 * its head goes back for fixes, cancels that exact head's CI runs, and takes the mark off (starting
 * cancelled runs again) when the head is a landing candidate once more. Required checks are never
 * passed by skipping.
 */

const BRANCH = "orchid/parser";
const readyCalls = (w: World) => w.pulls.calls.filter((c) => c.startsWith("ready"));
const labels = (w: World) => w.pulls.prs[0]!.labels ?? [];

async function opened(config: Record<string, unknown> = {}) {
  const w = await world(config);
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

/**
 * #260: a required job cancelled before any step ran is runner capacity, not a verification
 * result. Class: a capacity cancellation counted as a verification failure. Guard: checksState
 * reads it from the forge's step data only (CheckRun.started === false), the land pass reruns it
 * once per head and check through #445's rerun call, and a runner still unavailable after that is
 * an infrastructure blocker with its own wording, never "CI failed".
 */
describe("a required check no runner took (#260)", () => {
  const noRunner = (id: number, name = UBUNTU) => ({ name, status: "completed", conclusion: "cancelled", started: false, id });
  const MAC = "macos-latest · Node 22";

  it("is rerun once with no manual step; still no runner after that is an infrastructure blocker, said with the check and the commit", async () => {
    const { w, env } = await opened();
    const head = w.head();
    const short = head.slice(0, 7);
    // No stage record yet, so the rerun record must survive the stage sync that writes one.
    clearStage(env.ledger, "parser");
    w.ci.runs.set(head, [noRunner(77)]);
    const first = await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([77]);
    expect(first[0]!.waits).toEqual([{ kind: "ci-queued", text: `CI on ${short} is not green (no runner took: ${UBUNTU}). Orchid reran ${UBUNTU} once for this commit.` }]);
    // The rerun waits for a runner: an ordinary wait, and nothing is rerun again.
    w.ci.runs.set(head, [noRunner(77), { name: UBUNTU, status: "queued", conclusion: null }]);
    await landReady(env);
    // No runner takes the rerun either: not rerun a second time, and reported as infrastructure.
    w.ci.runs.set(head, [noRunner(77), noRunner(77)]);
    const last = await landReady(env);
    for (let i = 0; i < 3; i++) await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([77]);
    const blocker = `no runner was available for ${UBUNTU} on ${short}, even after Orchid reran it once`;
    expect(last[0]!.waits).toEqual([{ kind: "ci-queued", blocker, text: `CI on ${short} is not green (no runner took: ${UBUNTU}). Infrastructure blocker: ${blocker}. Rerun it on the forge when runners are free; it is not a failed check.` }]);
    // Wherever CI waits are reported: the stream list and board label, and status, next and the board's lines.
    const stream = env.ledger.getStream("parser")!;
    expect(waitLabel(env.ledger, stream)).toBe("blocked: no CI runner");
    const lines = pressureLines(integrationPressure(env.ledger, env.config));
    expect(lines).toContain(`Infrastructure blocker on PR #100: ${blocker}. Rerun it on the forge when runners are free; it is not a failed check.`);
    const status = await w.orchid("status", "--no-reconcile");
    expect(status.out).toContain(`Infrastructure blocker on PR #100: ${blocker}.`);
    // Not CI to fix: it does not count as one of Orchid's stuck PRs.
    expect(integrationPressure(env.ledger, env.config).stuck).toEqual([]);
    // A new head gets its own one rerun.
    expect(await noRunnerWait(env, stream, { number: 100, headSha: "b".repeat(40) }, [noRunner(78) as never])).toEqual({ text: `Orchid reran ${UBUNTU} once for this commit` });
    expect(w.ci.rerunJobIds).toEqual([77, 78]);
  });

  it("guard: a job that started and was cancelled, timed out, or whose steps the forge did not report is a failure, never rerun", async () => {
    for (const run of [
      { name: UBUNTU, status: "completed", conclusion: "cancelled", started: true, id: 5 },
      { name: UBUNTU, status: "completed", conclusion: "timed_out", started: false, id: 5 },
      { name: UBUNTU, status: "completed", conclusion: "cancelled", id: 5 },
    ]) {
      const { w, env } = await opened();
      w.ci.runs.set(w.head(), [run]);
      const r = await landReady(env);
      expect(r[0]!.waits?.map((x) => x.kind)).toEqual(["ci-failed"]);
      expect(w.ci.rerunJobIds).toEqual([]);
      expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).toBe("CI failed");
    }
    // One attempt that started makes the check failed, whatever the others did.
    expect(checksState([noRunner(1), { name: "a", status: "completed", conclusion: "failure", started: true }].map((r) => ({ ...r, name: "a" })), ["a"])).toMatchObject({ failed: ["a"], noRunner: [] });
    expect(checksState([noRunner(1), noRunner(2)].map((r) => ({ ...r, name: "a" })), ["a"])).toMatchObject({ failed: [], noRunner: ["a"], green: false });
    expect(checksState([noRunner(1), { name: "a", status: "completed", conclusion: "success" }].map((r) => ({ ...r, name: "a" })), ["a"]).green).toBe(true);
  });

  it("a head sent back for fixes is not rerun, even where the forge could not cancel it", async () => {
    const { w, env } = await opened();
    const ci: CiSource = { checkRuns: (sha) => w.ci.checkRuns(sha), rerunJobs: (ids) => w.ci.rerunJobs(ids) };
    const e = { ...env, ci };
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(e);
    await landReady(e);
    w.ci.runs.set(w.head(), [noRunner(77)]);
    await landReady(e);
    expect(w.ci.rerunJobIds).toEqual([]);
    // Once it is a candidate again, its one rerun happens.
    w.pulls.reviews.set(100, []);
    await landReady(e);
    await landReady(e);
    expect(w.ci.rerunJobIds).toEqual([77]);
  });

  it("reruns exactly the stuck job: a job of the same run that passed is not run again (review of #460)", async () => {
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [{ name: UBUNTU, status: "completed", conclusion: "success", id: 1 }, noRunner(2, MAC)]);
    for (const job of [1, 2]) w.ci.runOfJob.set(job, 55);
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([2]);
    expect(w.ci.rerun).toEqual([]);
    expect(w.ci.runs.get(head)!.filter((r) => r.name === UBUNTU)).toHaveLength(1);
    expect(w.ci.runs.get(head)!.filter((r) => r.name === MAC).map((r) => r.status)).toEqual(["completed", "queued"]);
  });

  it("guard: a real failure in the same run is never rerun with it; the wait stays CI failed (review of #460)", async () => {
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [{ name: UBUNTU, status: "completed", conclusion: "failure", started: true, id: 1 }, noRunner(2, MAC)]);
    for (const job of [1, 2]) w.ci.runOfJob.set(job, 55);
    const r = await landReady(env);
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([]);
    expect(w.ci.rerun).toEqual([]);
    expect(w.ci.runs.get(head)).toHaveLength(2);
    expect(r[0]!.waits).toEqual([{ kind: "ci-failed", text: `CI on ${head.slice(0, 7)} is not green (failed: ${UBUNTU}; no runner took: ${MAC}).` }]);
    expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).toBe("CI failed");
  });

  it("guard: while another required check still runs or waits, nothing is rerun and the one retry is not spent (review of #460)", async () => {
    for (const status of ["in_progress", "queued"]) {
      const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
      const head = w.head();
      w.ci.runs.set(head, [{ name: UBUNTU, status, conclusion: null, id: 1 }, noRunner(2, MAC)]);
      await landReady(env);
      await landReady(env);
      expect(w.ci.rerunJobIds).toEqual([]);
      // Once the other check has passed, the stuck job gets its one rerun.
      w.ci.runs.set(head, [{ name: UBUNTU, status: "completed", conclusion: "success", id: 1 }, noRunner(2, MAC)]);
      await landReady(env);
      expect(w.ci.rerunJobIds).toEqual([2]);
    }
  });

  it("a head Orchid itself cancelled is not rerun as capacity: the wait says Orchid cancelled it", async () => {
    const { w, env } = await opened();
    const head = w.head();
    w.ci.runs.set(head, [{ name: UBUNTU, status: "queued", conclusion: null }]);
    await landReady(env);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(env);
    // Sent back: its queued run was cancelled before it started, which looks like capacity.
    expect(w.ci.runs.get(head)).toEqual([{ name: UBUNTU, status: "completed", conclusion: "cancelled", started: false, id: 1010 }]);
    await landReady(env);
    expect(w.ci.rerun).toEqual([]);
    expect(w.ci.rerunJobIds).toEqual([]);
    w.pulls.reviews.set(100, []);
    const back = await landReady(env);
    expect(back[0]!.lines.join(" ")).toContain(`Orchid cancelled CI on ${head.slice(0, 7)} when it went back for fixes`);
  });

  /** #461: a job Orchid cancelled while another check still runs. The wording reads the ungated list; the rerun only the gated one. */
  const cancelledWhileOtherRuns = async () => {
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [{ name: MAC, status: "queued", conclusion: null }]);
    await landReady(env);
    w.pulls.reviews.set(100, ["alice"]);
    await landReady(env);
    // Sent back: the queued macOS job was cancelled before it started; a new ubuntu job is still running.
    w.ci.runs.get(head)!.unshift({ name: UBUNTU, status: "in_progress", conclusion: null, id: 1 });
    w.pulls.reviews.set(100, []);
    return { w, env, head };
  };

  it("an Orchid-cancelled job while another check still runs says Orchid cancelled it, not that no runner took it (#461)", async () => {
    const { env, head } = await cancelledWhileOtherRuns();
    const back = await landReady(env);
    const text = back[0]!.lines.join(" ");
    expect(text).toContain(`Orchid cancelled CI on ${head.slice(0, 7)} when it went back for fixes`);
    expect(back[0]!.waits?.[0]!.text).toMatch(/^Orchid cancelled CI/);
  });

  it("guard: the same state reruns nothing and spends no retry (#461)", async () => {
    const { w, env } = await cancelledWhileOtherRuns();
    await landReady(env);
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([]);
    expect(w.ci.rerun).toEqual([]);
    expect(JSON.parse(env.ledger.getSetting("land.stage:parser") ?? "{}").noRunner).toBeUndefined();
  });

  /**
   * #527: a platform split into parts (#525) reports one required check, joined by a job that
   * fails when any part did not pass. Class: a part no runner took hidden behind a joined check
   * that failed. Guard: checksState reads the joined check's parts (`<name> · part i of n`), and a
   * joined failure whose only unpassed parts never started is no runner; the land pass reruns
   * those parts once (the joined job reruns as their dependent), and a part that really failed
   * leaves the check failed.
   */
  const PART1 = `${MAC} · part 1 of 2`;
  const PART2 = `${MAC} · part 2 of 2`;
  const joined = async (part2: { conclusion: string; started?: boolean }) => {
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [
      { name: UBUNTU, status: "completed", conclusion: "success", id: 1, run: 55 },
      { name: PART1, status: "completed", conclusion: "success", started: true, id: 4, run: 55 },
      { name: PART2, status: "completed", id: 5, run: 55, ...part2 },
      { name: MAC, status: "completed", conclusion: "failure", started: true, id: 3, run: 55 },
    ]);
    w.ci.dependents.set(5, [3]);
    return { w, env, head };
  };

  it("a part no runner took behind a joined check that failed is rerun once, the joined check with it; never CI failed (#527)", async () => {
    const { w, env, head } = await joined({ conclusion: "cancelled", started: false });
    const short = head.slice(0, 7);
    const first = await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([5]);
    expect(first[0]!.waits).toEqual([{ kind: "ci-queued", text: `CI on ${short} is not green (no runner took: ${MAC}). Orchid reran ${PART2} once for this commit.` }]);
    expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).not.toBe("CI failed");
    // The part and the joined job both run again; while they wait nothing else is rerun.
    expect(w.ci.runs.get(head)!.filter((r) => r.status === "queued").map((r) => r.name)).toEqual([PART2, MAC]);
    await landReady(env);
    // No runner takes the part again: the joined check fails again, and it is an infrastructure blocker.
    const runs = w.ci.runs.get(head)!.filter((r) => r.status !== "queued");
    w.ci.runs.set(head, [...runs, { name: PART2, status: "completed", conclusion: "cancelled", started: false, id: 6, run: 55 }, { name: MAC, status: "completed", conclusion: "failure", started: true, id: 7, run: 55 }]);
    const last = await landReady(env);
    for (let i = 0; i < 2; i++) await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([5]);
    const blocker = `no runner was available for ${PART2} on ${short}, even after Orchid reran it once`;
    expect(last[0]!.waits).toEqual([{ kind: "ci-queued", blocker, text: `CI on ${short} is not green (no runner took: ${MAC}). Infrastructure blocker: ${blocker}. Rerun it on the forge when runners are free; it is not a failed check.` }]);
    // The rerun parts pass: the joined check passes with them.
    w.ci.runs.set(head, [...w.ci.runs.get(head)!, { name: PART2, status: "completed", conclusion: "success", started: true, id: 8, run: 55 }, { name: MAC, status: "completed", conclusion: "success", started: true, id: 9, run: 55 }]);
    expect(checksState(w.ci.runs.get(head)!, [UBUNTU, MAC]).green).toBe(true);
  });

  it("guard: a part that really failed, or started and was cancelled, leaves the joined check failed and reruns nothing (#527)", async () => {
    for (const part2 of [
      { conclusion: "failure", started: true },
      { conclusion: "cancelled", started: true },
      { conclusion: "cancelled" },
    ]) {
      const { w, env, head } = await joined(part2);
      const r = await landReady(env);
      await landReady(env);
      expect(w.ci.rerunJobIds).toEqual([]);
      expect(r[0]!.waits).toEqual([{ kind: "ci-failed", text: `CI on ${head.slice(0, 7)} is not green (failed: ${MAC}).` }]);
      expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).toBe("CI failed");
    }
    // One part no runner took and another that failed: the joined check failed, nothing is rerun.
    const runs = [
      { name: PART1, status: "completed", conclusion: "failure", started: true, id: 4, run: 55 },
      { name: PART2, status: "completed", conclusion: "cancelled", started: false, id: 5, run: 55 },
      { name: MAC, status: "completed", conclusion: "failure", started: true, id: 3, run: 55 },
    ];
    expect(checksState(runs, [MAC])).toMatchObject({ failed: [MAC], noRunner: [], noRunnerJobs: [] });
    // A joined check with no parts reported is a plain failure; a part named like another check's is not read.
    expect(checksState([runs[2]!], [MAC])).toMatchObject({ failed: [MAC], noRunner: [] });
    expect(checksState([{ ...runs[1]!, name: `${MAC}x · part 2 of 2` }, runs[2]!], [MAC])).toMatchObject({ failed: [MAC], noRunner: [] });
    // A joined check that never ran itself is a plain no-runner check, rerun as before.
    expect(checksState([{ ...runs[2]!, conclusion: "cancelled", started: false }], [MAC])).toMatchObject({ noRunner: [MAC], noRunnerJobs: [{ id: 3 }] });
    // Parts matched only by a known run: with no run id on either side, the joined check is a plain failure (review of #530).
    const bare = runs.map(({ run: _run, ...r }) => r);
    expect(checksState([{ ...bare[0]!, conclusion: "success" }, bare[1]!, bare[2]!], [MAC])).toMatchObject({ failed: [MAC], noRunner: [] });
  });

  it("guard: a superseded run on the same commit never explains away or rescues the newest run's parts (review of #530)", async () => {
    // Old run 55: part 1 passed, part 2 no runner, joined failed. New run 56 (ready for review): part 1 FAILED, part 2 no runner.
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [
      { name: UBUNTU, status: "completed", conclusion: "success", id: 1, run: 56 },
      { name: PART1, status: "completed", conclusion: "success", started: true, id: 4, run: 55 },
      { name: PART2, status: "completed", conclusion: "cancelled", started: false, id: 5, run: 55 },
      { name: MAC, status: "completed", conclusion: "failure", started: true, id: 3, run: 55 },
      { name: PART1, status: "completed", conclusion: "failure", started: true, id: 14, run: 56 },
      { name: PART2, status: "completed", conclusion: "cancelled", started: false, id: 15, run: 56 },
      { name: MAC, status: "completed", conclusion: "failure", started: true, id: 13, run: 56 },
    ]);
    const r = await landReady(env);
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([]);
    expect(r[0]!.waits).toEqual([{ kind: "ci-failed", text: `CI on ${head.slice(0, 7)} is not green (failed: ${MAC}).` }]);
    // The newest run's parts no runner took: only its own job is rerun, never the superseded run's.
    w.ci.runs.get(head)!.find((x) => x.id === 14)!.conclusion = "success";
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([15]);
  });

  it("guard: only the superseded run has a part no runner took while the newest run still runs: nothing is rerun (review of #530)", async () => {
    const { w, env } = await opened({ merge: { requiredChecks: [UBUNTU, MAC] } });
    const head = w.head();
    w.ci.runs.set(head, [
      { name: UBUNTU, status: "completed", conclusion: "success", id: 1, run: 56 },
      { name: PART1, status: "completed", conclusion: "success", started: true, id: 4, run: 55 },
      { name: PART2, status: "completed", conclusion: "cancelled", started: false, id: 5, run: 55 },
      { name: MAC, status: "completed", conclusion: "failure", started: true, id: 3, run: 55 },
      { name: PART1, status: "in_progress", conclusion: null, id: 14, run: 56 },
      { name: PART2, status: "queued", conclusion: null, id: 15, run: 56 },
      { name: MAC, status: "queued", conclusion: null, id: 13, run: 56 },
    ]);
    await landReady(env);
    await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([]);
    expect(JSON.parse(env.ledger.getSetting("land.stage:parser") ?? "{}").noRunner).toBeUndefined();
  });

  it("guard: where the forge gives run and job ids, the newest run's newest job decides every check, as GitHub's merge box does (re-review of #530)", () => {
    const run = (id: number, runId: number, conclusion: string, more: Record<string, unknown> = {}) => ({ name: "ci", status: "completed", conclusion, started: true, id, run: runId, ...more });
    // An older run passed, a newer run on the same commit failed: not green.
    expect(checksState([run(1, 55, "success"), run(2, 56, "failure")], ["ci"])).toMatchObject({ green: false, failed: ["ci"] });
    // A job passed, then its rerun in the same run failed: not green.
    expect(checksState([run(1, 55, "success"), run(2, 55, "failure")], ["ci"])).toMatchObject({ green: false, failed: ["ci"] });
    // An older run failed, a newer one passed: green, in either order of the list.
    expect(checksState([run(1, 55, "failure"), run(2, 56, "success")], ["ci"]).green).toBe(true);
    expect(checksState([run(2, 56, "success"), run(1, 55, "failure")], ["ci"]).green).toBe(true);
    // A failed job whose rerun passed: green.
    expect(checksState([run(1, 55, "failure"), run(2, 55, "success")], ["ci"]).green).toBe(true);
    // An older run no runner took and a newer run that failed: failed, never rerun as capacity.
    expect(checksState([run(1, 55, "cancelled", { started: false }), run(2, 56, "failure")], ["ci"])).toMatchObject({ failed: ["ci"], noRunner: [], noRunnerJobs: [] });
    // An older failure and a newer run no runner took: capacity, and the rerun is the newer job.
    expect(checksState([run(1, 55, "failure"), run(2, 56, "cancelled", { started: false })], ["ci"])).toMatchObject({ failed: [], noRunner: ["ci"], noRunnerJobs: [{ id: 2 }] });
    // Accepted: a newer skipped run overrides an older pass.
    expect(checksState([run(1, 55, "success"), run(2, 56, "skipped")], ["ci"])).toMatchObject({ green: false, skipped: ["ci"] });
    // GitLab- and Gitea-shaped checks carry no ids: any run that passed still counts, as before.
    const bare = (conclusion: string) => ({ name: "ci", status: "completed", conclusion });
    expect(checksState([bare("success"), bare("failure")], ["ci"]).green).toBe(true);
    expect(checksState([bare("failure"), bare("success")], ["ci"]).green).toBe(true);
  });

  it("guard: a part missing from the run, with another no runner took, is a failure: the parts must number what their names say (review of #530)", async () => {
    const PART3 = `${MAC} · part 3 of 3`;
    const of3 = (n: number) => `${MAC} · part ${n} of 3`;
    const joinedFail = { name: MAC, status: "completed", conclusion: "failure", started: true, id: 3, run: 55 };
    const never = (name: string, id: number) => ({ name, status: "completed", conclusion: "cancelled", started: false, id, run: 55 });
    const ok = (name: string, id: number) => ({ name, status: "completed", conclusion: "success", started: true, id, run: 55 });
    // Part 2 of 3 never reported at all.
    expect(checksState([ok(of3(1), 4), never(PART3, 6), joinedFail], [MAC])).toMatchObject({ failed: [MAC], noRunner: [] });
    // Parts that disagree on how many there are.
    expect(checksState([ok(of3(1), 4), ok(of3(2), 5), never(PART2, 6), joinedFail], [MAC])).toMatchObject({ failed: [MAC], noRunner: [] });
    // All three there: no runner, and the rerun is that part's own job.
    expect(checksState([ok(of3(1), 4), ok(of3(2), 5), never(PART3, 6), joinedFail], [MAC])).toMatchObject({ failed: [], noRunner: [MAC], noRunnerJobs: [{ id: 6 }] });
    const { w, env } = await opened({ merge: { requiredChecks: [MAC] } });
    w.ci.runs.set(w.head(), [ok(of3(1), 4), never(PART3, 6), joinedFail]);
    const r = await landReady(env);
    expect(w.ci.rerunJobIds).toEqual([]);
    expect(r[0]!.waits?.map((x) => x.kind)).toEqual(["ci-failed"]);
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

  it("GitHub says a cancelled check never started only when no step ran and no runner was assigned, and reruns one job by its id (#260)", async () => {
    const check = (id: number, conclusion: string) => ({ id, name: `job ${id}`, status: "completed", conclusion, head_sha: SHA });
    const { run, calls } = fakeCli([
      [/check-runs/, { check_runs: [check(1, "cancelled"), check(2, "cancelled"), check(3, "cancelled"), check(4, "failure"), check(5, "cancelled"), check(6, "cancelled"), check(7, "cancelled"), check(9, "cancelled")] }],
      [/actions\/jobs\/1$/, { steps: [], runner_id: null, runner_name: null }],
      [/actions\/jobs\/2$/, { steps: [{ status: "completed", conclusion: "cancelled", started_at: "2026-12-09T10:00:00Z" }] }],
      [/actions\/jobs\/3$/, new Error("HTTP 404: Not Found")],
      [/actions\/jobs\/5$/, { steps: [{ status: "completed", conclusion: "success", started_at: null }] }],
      [/actions\/jobs\/6$/, { steps: [], runner_id: 31, runner_name: "GitHub Actions 31" }],
      [/actions\/jobs\/7$/, { steps: [], runner_id: 32, runner_name: null }],
      [/actions\/jobs\/9$/, { steps: [], runner_id: null, runner_name: "GitHub Actions 33" }],
      [/actions\/jobs\/8\/rerun/, new Error("HTTP 403: This job can not be rerun")],
    ]);
    const ci = new GhCiSource("me/app", "gh", run);
    const runs = await ci.checkRuns(SHA);
    expect(runs.map((r) => [r.id, r.started])).toEqual([[1, false], [2, true], [3, undefined], [4, undefined], [5, true], [6, true], [7, true], [9, true]]);
    // Only cancelled checks are looked up.
    expect(calls.filter((c) => c.includes("actions/jobs/"))).toHaveLength(7);
    // Exactly the job, never its run; one refused does not stop the rest.
    expect(await ci.rerunJobs([8, 1])).toEqual([1]);
    expect(calls.slice(-2)).toEqual(["gh api -X POST repos/me/app/actions/jobs/8/rerun", "gh api -X POST repos/me/app/actions/jobs/1/rerun"]);
  });

  it("GitHub says which workflow run a check belongs to from its link, so a joined check reads only its own run's parts (#527)", async () => {
    const { run } = fakeCli([
      [/check-runs/, { check_runs: [
        { id: 3, name: "mac", status: "completed", conclusion: "failure", head_sha: SHA, html_url: "https://github.com/me/app/actions/runs/55/job/3" },
        { id: 4, name: "status", status: "completed", conclusion: "success", head_sha: SHA, html_url: "https://example.com/checks/4" },
      ] }],
    ]);
    const runs = await new GhCiSource("me/app", "gh", run).checkRuns(SHA);
    expect(runs.map((r) => r.run)).toEqual([55, undefined]);
    // A part no runner took in another run of the same commit says nothing about this joined check.
    const joinedRun = { name: "mac", status: "completed", conclusion: "failure", started: true, id: 3, run: 55 };
    const part = { name: "mac · part 1 of 1", status: "completed", conclusion: "cancelled", started: false, id: 5 };
    expect(checksState([joinedRun, { ...part, run: 56 }], ["mac"])).toMatchObject({ failed: ["mac"], noRunner: [] });
    expect(checksState([joinedRun, { ...part, run: 55 }], ["mac"])).toMatchObject({ failed: [], noRunner: ["mac"], noRunnerJobs: [{ name: "mac · part 1 of 1", id: 5 }] });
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
