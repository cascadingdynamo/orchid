import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { NEXT_RELEASE } from "../../src/direction/goals.js";
import { inboxLines } from "../../src/direction/inbox-card.js";
import { recordServes } from "../../src/direction/record.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { taskDoneWhen } from "../../src/ledger/selfcheck.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { blindBrief, evidenceLines, finishBlindReview, findingEvidence, recordFinding, requestBlindReview, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { tempDir, tempRepo, testEnv, testProject } from "../helpers.js";

/**
 * Review findings go through the one admission path (#623): a correction to what the owner asked
 * for is fixed, anything else waits for the owner with the context to decide, one root cause is
 * one task, and the follow-up cap holds. The reviewers here are fake: findings are recorded the
 * way `orchid review finding` records them.
 */

const at = { root: ".", config: DEFAULT_CONFIG };
const REQUEST = "Build a Markdown link checker CLI.\n- Report broken relative links and #fragments, as JSON.\n- Do not check external URLs: no network calls.";

/** The link checker run: the owner's request, and the task built from it in stream `id`. */
function linkChecker(ledger: Ledger, id = "link-checker", status: "done" | "running" = "done") {
  ledger.setSetting("relay:m1", JSON.stringify({ channelId: "c1", text: REQUEST }));
  ledger.addStream({ id, branch: `orchid/${id}` });
  ledger.addTask({ id: "LC", title: "Markdown link checker CLI", status, stream_id: id });
  recordServes(ledger, "LC", { kind: "request", ref: "https://discord.com/channels/g/c1/m1" }, "owner");
}

const timeout = {
  title: "--timeout above 2147483647 ms becomes 1 ms, so every URL times out",
  scenario: "Run with --timeout 3000000000: every external URL is reported as timed out.",
  evidence: "$ mdlinks --timeout 3000000000 README.md\nhttps://example.com: timeout",
  relevance: "outside",
  impact: "Only with an absurd --timeout, in URL checking the request excludes.",
  cause: "the timeout is passed to setTimeout unclamped",
};
const json = {
  title: "--json prints nothing for a broken #fragment",
  scenario: "A link to a missing heading is reported in text mode but missing from --json output.",
  evidence: "$ mdlinks --json doc.md\n[]",
  relevance: "request",
  impact: "JSON users never see broken fragments, which the request asks for.",
  cause: "the JSON writer skips fragment results",
};

describe("review findings go through admission (#623)", () => {
  it("the link checker case: after landing, every finding waits in the inbox for the owner, a correction included", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger);
    ledger.updateStream("link-checker", { status: "merged" });
    requestBlindReview(ledger, "link-checker");
    // The reviewer sees the owner's request, exclusions included, and how to classify.
    const brief = blindBrief(ledger, "link-checker");
    expect(brief).toContain("## The owner's request (the authority: it wins over the goal below)");
    expect(brief).toContain("> - Do not check external URLs: no network calls.");
    expect(brief).toContain("--relevance <kind>");

    const excluded = recordFinding(ledger, "link-checker", timeout, "rev-1", undefined, at);
    expect(excluded).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, stream_id: null, parent: "LC" });
    // A label alone never makes work after landing: the owner promotes it, advised by the card.
    const fix = recordFinding(ledger, "link-checker", json, "rev-1", undefined, at);
    expect(fix).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, stream_id: null });
    expect(inboxLines(ledger, fix)[0]).toBe("Relevance: your request is not met.");
    expect(ledger.listEvents({ kind: "task.admitted" })).toEqual([]);
    ledger.close();
  });

  it("before merge: the correction is a fix in the stream, the improvement goes to the inbox and holds nothing", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger, "lc", "running");
    requestPreMergeReview(ledger, "lc", { head: "a".repeat(40), areas: ["authority"] });
    const out = recordFinding(ledger, "lc", timeout, "rev-1", undefined, at);
    expect(out).toMatchObject({ status: "inbox", stream_id: null });
    expect(taskDoneWhen(ledger, out)).toEqual([]);
    expect(finishBlindReview(ledger, "lc", "rev-1")).toMatchObject({ verdict: "clean" });
    requestPreMergeReview(ledger, "lc", { head: "b".repeat(40), areas: ["authority"] });
    const fix = recordFinding(ledger, "lc", json, "rev-2", undefined, at);
    expect(fix).toMatchObject({ status: "ready", stream_id: "lc" });
    expect(taskDoneWhen(ledger, fix)).toEqual([`The failure the reviewer recorded for ${fix.id} no longer reproduces with the recorded steps`]);
    expect(taskDoneWhen(ledger, ledger.addTask({ id: "PRE-lc-42", title: fix.title, status: "ready", stream_id: "lc" }))).toEqual([]);
    expect(finishBlindReview(ledger, "lc", "rev-2")).toMatchObject({ verdict: "issues" });
    ledger.close();
  });

  it("two findings with one named root cause become one task, showing both, at the graver relevance", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger, "lc", "running");
    requestPreMergeReview(ledger, "lc", { head: "a".repeat(40), areas: ["authority"] });
    const a = recordFinding(ledger, "lc", { ...json, relevance: "improvement" }, "rev-1", undefined, at);
    expect(a).toMatchObject({ status: "inbox", stream_id: null });
    const b = recordFinding(ledger, "lc", { ...json, title: "--json drops fragment errors in nested files", evidence: "$ mdlinks --json sub/\n[]", relevance: "security", cause: "The JSON writer skips fragment results." }, "rev-1", undefined, at);
    expect(b.id).toBe(a.id);
    expect(ledger.listTasks().filter((t) => t.id.startsWith("PRE-"))).toHaveLength(1);
    // The graver relevance wins, and a correction before merge is fixed in its stream.
    expect(findingEvidence(ledger, a.id)!.relevance).toBe("security");
    expect(ledger.getTask(a.id)).toMatchObject({ status: "ready", stream_id: "lc" });
    // The second finding's evidence is shown wherever the first's is.
    const lines = evidenceLines(ledger, a.id).join("\n");
    expect(lines).toContain("**Same cause:** --json drops fragment errors in nested files");
    expect(lines).toContain("$ mdlinks --json sub/");
    expect(inboxLines(ledger, ledger.getTask(a.id)!)).toContain("Same cause: --json drops fragment errors in nested files");
    expect(finishBlindReview(ledger, "lc", "rev-1")).toMatchObject({ findings: [a.id], verdict: "issues" });
    ledger.close();
  });

  it("the same finding sent again at a graver relevance takes it, and a later review that meets it again is not clean (#635)", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger, "lc", "running");
    requestPreMergeReview(ledger, "lc", { head: "a".repeat(40), areas: ["authority"] });
    const a = recordFinding(ledger, "lc", { ...json, relevance: "improvement" }, "rev-1", undefined, at);
    expect(a).toMatchObject({ status: "inbox", stream_id: null });
    expect(finishBlindReview(ledger, "lc", "rev-1")).toMatchObject({ findings: [a.id], verdict: "clean" });
    // Round 2 meets the open improvement and re-sends it, word for word, as a request.
    requestPreMergeReview(ledger, "lc", { head: "b".repeat(40), areas: ["authority"] });
    expect(recordFinding(ledger, "lc", json, "rev-2", undefined, at)).toMatchObject({ id: a.id, status: "ready", stream_id: "lc" });
    expect(findingEvidence(ledger, a.id)).toMatchObject({ relevance: "request" });
    expect(findingEvidence(ledger, a.id)!.also).toBeUndefined();
    expect(ledger.listEvents({ kind: "stream.blind_finding" })).toHaveLength(1);
    expect(finishBlindReview(ledger, "lc", "rev-2")).toMatchObject({ findings: [a.id], verdict: "issues" });
    ledger.close();
  });

  it("a repeat that turns a finding into a correction in round 3 is in the owner's round notice at once (#635)", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger, "lc", "running");
    const told = () => ledger.listEvents({ kind: "stream.premerge_rounds" });
    for (const [round, head] of ["a", "b"].entries()) {
      requestPreMergeReview(ledger, "lc", { head: head.repeat(40), areas: ["authority"] });
      if (round === 0) recordFinding(ledger, "lc", { ...json, relevance: "improvement" }, "rev-1", undefined, at);
      finishBlindReview(ledger, "lc", `rev-${round + 1}`);
    }
    requestPreMergeReview(ledger, "lc", { head: "c".repeat(40), areas: ["authority"] });
    expect(told()).toHaveLength(0);
    const a = recordFinding(ledger, "lc", json, "rev-3", undefined, at);
    expect(told()).toHaveLength(1);
    expect(String(told()[0]!.payload.text)).toContain(`round 3 for lc still has ${a.id}`);
    ledger.close();
  });

  it("the follow-up cap applies to findings: the parent pauses and the owner is asked", () => {
    const ledger = new Ledger(":memory:");
    linkChecker(ledger, "lc", "running");
    requestPreMergeReview(ledger, "lc", { head: "a".repeat(40), areas: ["authority"] });
    const capped = { ...at, config: { ...DEFAULT_CONFIG, followUpCap: 2 } };
    recordFinding(ledger, "lc", json, "rev-1", undefined, capped);
    recordFinding(ledger, "lc", { ...json, title: "Exit code is 0 with broken links", cause: "exit code ignores results" }, "rev-1", undefined, capped);
    expect(ledger.getTask("LC")!.status).toBe("blocked");
    expect(ledger.listQuestions("open").map((q) => q.agent_id)).toEqual(["followups:LC"]);
    // While the owner reviews them, a further correction is not admitted into the stream.
    const third = recordFinding(ledger, "lc", { ...json, title: "Fragments are case-sensitive", cause: "slugs not lower-cased" }, "rev-1", undefined, capped);
    expect(third).toMatchObject({ status: "inbox", stream_id: null });
    ledger.close();
  });
});

describe("an inbox card gives the owner what to decide with (#623)", () => {
  it("shows relevance, impact and the orchestrator's recommendation, and says when there is none", async () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: "owner-1", project, notifier: new MemoryNotifier(), pollMs: 0 });
    await bot.start();
    try {
      const ledger = project.ledger;
      linkChecker(ledger);
      ledger.updateStream("link-checker", { status: "merged" });
      requestBlindReview(ledger, "link-checker");
      const t = recordFinding(ledger, "link-checker", timeout, "rev-1", undefined, at);
      await bot.sync();
      const card = () => client.inChannel("inbox").find((m) => m.content.startsWith(`**Inbox: ${t.id}**`))!;
      expect(card().content).toContain("Relevance: outside your request.");
      expect(card().content).toContain(`Impact: ${timeout.impact}`);
      expect(card().content).toContain("No recommendation from the orchestrator yet.");

      // The orchestrator recommends with the existing command; the card is re-drawn in place.
      const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
      const err: string[] = [];
      const code = await runCli(["task", "update", t.id, "--recommend", "drop", "--why", "URL checking is outside the request."], { cwd: repo, env: testEnv(), out: () => {}, err: (x) => err.push(x), jobs, jobPollMs: 10, echoRuns: false, stdin: async () => "" });
      jobs.close();
      expect(code, err.join("\n")).toBe(0);
      await bot.sync();
      expect(card().content).toContain("Orchestrator recommends: Drop. URL checking is outside the request.");
      expect(card().content).not.toContain("No recommendation");
      expect(card().buttons!.map((b) => b.label)).toEqual(["Promote", "Drop"]);
      // The terminal shows the same lines.
      expect(inboxLines(ledger, ledger.getTask(t.id)!)).toEqual(["Relevance: outside your request.", `Impact: ${timeout.impact}`, "Orchestrator recommends: Drop. URL checking is outside the request."]);
    } finally {
      await bot.stop();
    }
  });
});
