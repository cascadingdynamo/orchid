import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { enterIdle, ROADMAP_DONE } from "../../src/actors/index.js";
import { ALLOW, DENY } from "../../src/authority/approval.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { ownerState } from "../../src/owner/snapshot.js";
import { preMergeReview, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { recordVerification } from "../../src/streams/verify.js";
import { git, testEnv } from "../helpers.js";
import { approvalWorld, said } from "./approval-world.js";

const waitFor = (ok: () => boolean, what: string) => vi.waitFor(() => void (ok() || expect.fail(`waited for ${what}`)), { timeout: 5000, interval: 10 });

/**
 * #709: a reviewer asks to delete its scratch files. The class: optional cleanup that holds a
 * finished check, or stays on the owner's list when nobody can use the answer any more.
 */
describe("a reviewer's cleanup never holds its review (#709)", () => {
  const RM = "rm -rf scratch";

  async function reviewing(approvalWaitMs = 0) {
    const t = await approvalWorld(DEFAULT_CONFIG, true, approvalWaitMs);
    const commit = (text: string) => {
      writeFileSync(path.join(t.place, "a.txt"), text);
      git(t.place, "add", "a.txt");
      git(t.place, "commit", "-qm", text.trim());
      return git(t.place, "rev-parse", "HEAD");
    };
    const head = commit("one\n");
    requestPreMergeReview(t.ledger, "s1", { head, areas: [] });
    /** A reviewer that has left scratch files in its place. */
    const reviewer = async (id: string) => {
      const place = await t.reviewer(id);
      mkdirSync(path.join(place, "scratch"));
      writeFileSync(path.join(place, "scratch", "notes.txt"), "what I tried\n");
      return path.join(place, "scratch", "notes.txt");
    };
    const FINDING = ["review", "finding", "s1", "--title", "Crash on an empty file", "--scenario", "open an empty file", "--evidence", "node a.js => TypeError", "--relevance", "plan", "--impact", "it crashes", "--cause", "no empty check"];
    const reviews = () => t.ledger.eventsSince(0, "stream.reviewed").map((e) => e.payload);
    const owner = () => ownerState({ ledger: t.ledger, root: t.repo, config: t.config, supervisor: t.supervisor() });
    const ended = (id: string) => waitFor(() => t.ledger.eventsSince(0, "worker.ended").some((e) => e.payload.agent === id), `${id} to end`);
    /** `orchid status` as the owner reads it while Orchid runs. */
    const status = async () => {
      const out: string[] = [];
      await runCli(["status"], { cwd: t.repo, env: testEnv(), out: (l) => out.push(l), err: (l) => out.push(l), supervision: () => ({ running: true, pid: process.pid, token: null, discord: false, at: new Date().toISOString() }) });
      return out.join("\n");
    };
    return { ...t, commit, head, reviewer, FINDING, reviews, owner, ended, status };
  }

  it("the request returns at once, and the owner reads that the review doesn't wait for it", async () => {
    const t = await reviewing(60_000);
    const notes = await t.reviewer("r1");
    const before = Date.now();
    const r = await t.run("r1", RM);
    expect(Date.now() - before).toBeLessThan(30_000);
    expect(said(r)).toContain("Your review does not wait for this");
    expect(existsSync(notes)).toBe(true);
    expect(t.open()[0]!.text).toContain("The review does not wait for this");
    // The status says the same: the reviewer works on, while the question stays listed.
    const status = await t.status();
    expect(status).toContain("`r1`: working");
    expect(status).not.toContain("waiting for your answer");
    expect(status).toContain(`#${t.open()[0]!.id} from approval:`);
  });

  it("a task worker's delete, which its work may need, still waits for the owner", async () => {
    const t = await reviewing(60_000);
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    const running = t.run("w1", "rm -rf health");
    await waitFor(() => t.open().length === 1, "the question");
    expect(t.open()[0]!.text).not.toContain("does not wait for this");
    expect(await t.status()).toContain(`waiting for your answer to question #${t.open()[0]!.id}`);
    t.answer(t.open()[0]!.id, "Allow")();
    expect((await running).allow).toBe(true);
    expect(existsSync(path.join(t.place, "health"))).toBe(false);
  });

  it("unanswered: the findings and verdict are recorded once, the files stay, and once the reviewer ends nothing waits on the owner", async () => {
    const t = await reviewing();
    const notes = await t.reviewer("r1");
    await t.run("r1", RM);
    const q = t.open()[0]!;
    await t.as("r1", ...t.FINDING);
    await t.as("r1", "review", "done", "s1", "--flagged", "naming");
    // Its reviewer still runs, so it could still use the answer.
    expect(t.owner().waiting.map((w) => w.question?.id)).toEqual([q.id]);
    t.session("r1").endTurn();
    await t.ended("r1");
    expect(t.reviews()).toMatchObject([{ stream: "s1", commit: t.head, verdict: "issues", flagged: ["naming"] }]);
    expect(t.reviews()[0]!.findings).toHaveLength(1);
    expect(existsSync(notes)).toBe(true);
    // The question list, the state line and the next action agree.
    expect(await t.cli("question", "list")).not.toContain(`#${q.id}`);
    expect(t.owner().waiting).toEqual([]);
    expect(t.owner().line).not.toContain("Waiting on you");
    expect(await t.cli("next")).not.toMatch(/waits for the owner's answer|blind review/i);
    // The history stays.
    const shown = await t.cli("question", "show", String(q.id));
    expect(shown).toContain(RM);
    expect(shown).toContain("Withdrawn: the review it was asked for is over and the worker that asked has ended, so nothing would use an answer.");
  });

  it("denied: the files stay, the reviewer is told once, and the review is recorded as usual", async () => {
    const t = await reviewing();
    const notes = await t.reviewer("r1");
    await t.run("r1", RM);
    t.answer(t.open()[0]!.id, DENY)();
    expect(said(await t.run("r1", RM))).toContain("The owner denied this command");
    await t.as("r1", "review", "done", "s1");
    t.session("r1").endTurn();
    await t.ended("r1");
    expect(existsSync(notes)).toBe(true);
    expect(t.reviews()).toMatchObject([{ commit: t.head, verdict: "clean" }]);
    expect(t.owner().waiting).toEqual([]);
  });

  it("a restarted reviewer: the review goes on without the answer, one is recorded, and an unrelated question stays", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.as("r1", ...t.FINDING);
    await t.run("r1", RM);
    const q = t.open()[0]!;
    const other = t.ledger.askQuestion({ kind: "confirm", text: "Ship the site?", recommend: "approve", why: "The checks pass." });
    await t.restart();
    // A replacement alone proves nothing: the review still waits, so the request stays.
    await t.reviewer("r2");
    expect(t.open().map((x) => x.id)).toEqual([q.id]);
    await t.as("r2", "review", "done", "s1");
    t.session("r2").endTurn();
    await t.ended("r2");
    expect(t.reviews()).toMatchObject([{ commit: t.head, verdict: "issues" }]);
    expect(preMergeReview(t.ledger, "s1")!.findings).toHaveLength(1);
    expect(t.ledger.getQuestion(q.id)!.status).toBe("cancelled");
    expect(t.owner().waiting.map((w) => w.question?.id)).toEqual([other.id]);
    expect(await t.cli("question", "list")).toContain("Ship the site?");
  });

  it("the review ends while its asker's session is gone: withdrawn on the next look, with Orchid stopped in between too", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.run("r1", RM);
    const q = t.open()[0]!;
    // The owner records the review in the terminal while Orchid is stopped.
    await t.supervisor().stop();
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    await t.cli("review", "done", "s1");
    await t.restart();
    expect(t.ledger.getQuestion(q.id)!.status).toBe("cancelled");
    expect(t.owner().waiting).toEqual([]);
  });

  it("a new commit to review: the old review's request is withdrawn, since no reviewer of it can come", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.run("r1", RM);
    const q = t.open()[0]!;
    await t.restart(() => void requestPreMergeReview(t.ledger, "s1", { head: t.commit("two\n"), areas: [] }));
    expect(t.ledger.getQuestion(q.id)!.status).toBe("cancelled");
  });

  it("a task worker's request is kept while its task is open, and withdrawn once the task is done", async () => {
    const t = await reviewing();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    await t.run("w1", "rm -rf health");
    const q = t.open()[0]!;
    await t.restart();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    t.ledger.updateTask("T1", { status: "done" });
    await waitFor(() => t.ledger.getQuestion(q.id)!.status === "cancelled", "the request to be withdrawn");
    expect(await t.cli("question", "show", String(q.id))).toContain("Withdrawn: T1 is done and the worker that asked has ended");
    expect(existsSync(path.join(t.place, "health"))).toBe(true);
  });

  it("in Maintenance the owner sees the real state: an unrelated decision while one waits, and nothing left over from the last review", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.run("r1", RM);
    const other = t.ledger.askQuestion({ kind: "confirm", text: "Ship the site?", recommend: "approve", why: "The checks pass." });
    await t.restart(() => void enterIdle(t.ledger, ROADMAP_DONE));
    // The review is still to be done, so its reviewer's request stays in the count.
    expect(t.owner().waitingCount).toBe(2);
    await t.cli("review", "done", "s1");
    await waitFor(() => t.owner().waitingCount === 1, "the request to be withdrawn");
    expect(t.owner().line).toMatch(new RegExp(`^Waiting on you \\(1\\): question #${other.id} "Ship the site\\?"`));
    t.answer(other.id, "approve")();
    expect(t.owner().line).toContain("the roadmap is done (Maintenance)");
  });

  it("a verifier's request is kept while its check is still to come, though its task is done, and withdrawn once the check is recorded", async () => {
    const t = await reviewing();
    t.ledger.updateTask("T1", { status: "done" });
    await t.cli("agent", "register", "--id", "v1", "--role", "worker", "--kind", "reviewer", "--verify", "T1");
    await t.supervisor().startWorker({ agent: "v1", type: "orchid:verifier", prompt: "Check it." });
    const place = t.ledger.getAgent("v1")!.worktree_path!;
    writeFileSync(path.join(place, "scratch"), "tried\n");
    await t.run("v1", RM);
    const q = t.open()[0]!;
    await t.restart();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.ledger.getQuestion(q.id)!.status).toBe("open");
    recordVerification(t.ledger, t.ledger.getTask("T1")!, { commit: "abc", proof: "p => ok", points: [], actor: "owner" }, { id: "owner", kind: "owner" });
    await waitFor(() => t.ledger.getQuestion(q.id)!.status === "cancelled", "the request to be withdrawn");
    expect(existsSync(path.join(place, "scratch"))).toBe(true);
  });

  describe("a reviewer of finished tasks, which starts once they are done", () => {
    /** Restricted mode: every command but a read needs the owner's yes, so the review does wait for one. */
    const RESTRICTED: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
    const CHECK = "node build.js";
    async function finished(config = DEFAULT_CONFIG) {
      const t = await approvalWorld(config, config === DEFAULT_CONFIG);
      writeFileSync(path.join(t.place, "build.js"), 'require("node:fs").writeFileSync("built", "");\n');
      git(t.place, "add", "build.js");
      git(t.place, "commit", "-qm", "build");
      for (const id of ["T1", "T2"]) t.ledger.updateTask(id, { status: "done" });
      const reviewer = async (id: string, task?: string) => {
        t.ledger.registerAgent({ id, role: "worker", kind: "reviewer", task_id: task, stream_id: "s1", worktree_path: t.place, status: "queued" });
        await t.supervisor().startWorker({ agent: id, type: "orchid:reviewer", prompt: "Review it." });
      };
      const status = (id: number) => t.ledger.getQuestion(id)!.status;
      return { ...t, get ledger() { return t.ledger; }, reviewer, status };
    }

    for (const task of ["T1", undefined]) {
      const of = task ? "one task" : "the whole stream";
      it(`${of}: the owner stops Orchid, allows its command in the terminal, and the next reviewer runs it once`, async () => {
        const t = await finished(RESTRICTED);
        await t.reviewer("r1", task);
        await t.run("r1", CHECK);
        const q = t.open()[0]!;
        await t.supervisor().stop();
        await t.cli("question", "answer", String(q.id), ALLOW);
        await t.restart();
        await t.reviewer("r2", task);
        expect(said(await t.run("r2", CHECK))).toBe("");
        expect(existsSync(path.join(t.place, "built"))).toBe(true);
      });

      it(`${of}: its request goes away once its review is recorded`, async () => {
        const t = await finished();
        await t.reviewer("r1", task);
        mkdirSync(path.join(t.place, "scratch"));
        writeFileSync(path.join(t.place, "scratch", "notes.txt"), "tried\n");
        await t.run("r1", RM);
        const q = t.open()[0]!;
        await t.as("r1", "task", "review", "T1", "--verdict", "clean");
        if (!task) await t.as("r1", "task", "review", "T2", "--verdict", "clean");
        await t.ends("r1");
        await waitFor(() => t.status(q.id) === "cancelled", "the request to be withdrawn");
      });

      it(`${of}: its request goes away once the work it reviewed is taken up again`, async () => {
        const t = await finished(RESTRICTED);
        await t.reviewer("r1", task);
        await t.run("r1", CHECK);
        const q = t.open()[0]!;
        await t.ends("r1");
        t.ledger.updateTask("T1", { status: "ready" });
        await waitFor(() => t.status(q.id) === "cancelled", "the request to be withdrawn");
        expect(await t.cli("question", "show", String(q.id))).toContain("Withdrawn: T1 was taken up again after the review began and the worker that asked has ended");
      });
    }

    for (const task of ["T1", undefined])
      it(`another task of the stream, not finished yet, made ready is no new work: the request of ${task ? "one task's" : "the stream's"} reviewer stays until that one runs`, async () => {
        const t = await finished(RESTRICTED);
        t.ledger.addTask({ id: "T3", title: "Next", status: "planned", stream_id: "s1" });
        await t.reviewer("r1", task);
        await t.run("r1", CHECK);
        const q = t.open()[0]!;
        await t.ends("r1");
        t.ledger.updateTask("T3", { status: "ready" });
        await new Promise((r) => setTimeout(r, 50));
        expect(t.status(q.id)).toBe("open");
        t.ledger.updateTask("T3", { status: "running" });
        await waitFor(() => t.status(q.id) === "cancelled", "the request to be withdrawn");
      });

    for (const task of ["T1", undefined])
      it.each([
        ["reopened before the review began, made ready", ["running", "done", "ready", "blocked"], ["ready"], "open"],
        ["at work since before the review began, paused and taken up", ["running"], ["paused", "running"], "open"],
        ["both reviewed ones, dropped", ["planned"], [], "cancelled"],
      ] as const)(`the request of ${task ? "one task's" : "the stream's"} reviewer, with another task of the stream %s`, async (_what, before, after, status) => {
        const t = await finished(RESTRICTED);
        t.ledger.addTask({ id: "T3", title: "Next", status: before[0], stream_id: "s1" });
        for (const s of before.slice(1)) t.ledger.updateTask("T3", { status: s });
        await t.reviewer("r1", task);
        await t.run("r1", CHECK);
        const q = t.open()[0]!;
        await t.ends("r1");
        for (const s of after) t.ledger.updateTask("T3", { status: s });
        if (status === "cancelled") for (const id of ["T1", "T2", "T3"]) t.ledger.updateTask(id, { status: "dropped" });
        await new Promise((r) => setTimeout(r, 100));
        await waitFor(() => t.status(q.id) === status, `the request to be ${status}`);
      });

    it("the whole stream: a task built and still being checked keeps the request until it is reviewed too", async () => {
      const t = await finished(RESTRICTED);
      t.ledger.updateTask("T2", { status: "verifying" });
      await t.reviewer("r1");
      await t.as("r1", "task", "review", "T1", "--verdict", "clean");
      await t.run("r1", CHECK);
      const q = t.open()[0]!;
      await t.ends("r1");
      await new Promise((r) => setTimeout(r, 50));
      expect(t.status(q.id)).toBe("open");
      await t.reviewer("r2");
      await t.as("r2", "task", "review", "T2", "--verdict", "clean");
      await t.ends("r2");
      await waitFor(() => t.status(q.id) === "cancelled", "the request to be withdrawn");
    });

    it("the whole stream: one task still to review keeps the request; one passed before it began need not be passed again", async () => {
      const t = await finished(RESTRICTED);
      await t.reviewer("r1");
      await t.as("r1", "task", "review", "T1", "--verdict", "clean");
      await t.run("r1", CHECK);
      const first = t.open()[0]!;
      await t.ends("r1");
      await new Promise((r) => setTimeout(r, 50));
      expect(t.status(first.id)).toBe("open");
      await t.reviewer("r2");
      await t.as("r2", "task", "review", "T2", "--verdict", "clean");
      await t.run("r2", "npm test");
      const second = t.open().at(-1)!;
      await t.ends("r2");
      await waitFor(() => t.status(first.id) === "cancelled" && t.status(second.id) === "cancelled", "both requests to be withdrawn");
    });
  });

  for (const [name, line] of [
    ["the verdict", `${RM} && orchid review done s1`],
    ["a finding", `orchid review finding s1 --title x --scenario s --evidence e --relevance plan --impact i --cause c; ${RM}`],
    ["a task's review", `${RM}; orchid task review T1 --verdict clean`],
    ["a verification", `orchid task verify T1 --commit abc --file report.txt && ${RM}`],
  ] as const) {
    it(`a line that also records ${name} is sent back to be split, and the owner is not asked`, async () => {
      const t = await reviewing();
      const notes = await t.reviewer("r1");
      expect(said(await t.run("r1", line))).toMatch(/also records a check's result.*Record the result on its own first/);
      expect(t.open()).toEqual([]);
      expect(existsSync(notes)).toBe(true);
    });
  }

  it("a delete whose text only mentions a review is asked about as before", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.run("r1", `echo "orchid review done s1 comes next" && ${RM}`);
    expect(t.open()).toHaveLength(1);
  });

  it("a second end of a recorded review changes nothing and says so", async () => {
    const t = await reviewing();
    await t.reviewer("r1");
    await t.as("r1", "review", "done", "s1", "--flagged", "naming");
    await expect(t.as("r1", "review", "done", "s1")).rejects.toThrow(/already recorded/);
    expect(t.reviews()).toMatchObject([{ flagged: ["naming"] }]);
    expect(preMergeReview(t.ledger, "s1")!.flagged).toEqual(["naming"]);
  });

  it("the reviewer's brief says to record first and leave scratch files where they are", async () => {
    const t = await reviewing();
    const brief = await t.cli("review", "brief", "s1");
    expect(brief).toContain("as soon as your checks finish");
    expect(brief).toContain("Leave the files you made where they are");
  });
});
