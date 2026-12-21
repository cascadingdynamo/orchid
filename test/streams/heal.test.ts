import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FakeIssueSource, syncIssues } from "../../src/github/issues.js";

import { failureSignature, healAfterFailure } from "../../src/streams/heal.js";
import { withFinding } from "../../src/ledger/questions.js";
import { questionButtons, questionText } from "../../src/discord/question-view.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";

import { addWorktree, git, tempDir, tempRepo, testLedger, testProject, testQueue, testEnv } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

async function waitFor(cond: () => boolean, what = "condition", ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = testQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: testEnv(env),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    jobs,
    jobPollMs: 10,
    echoRuns: false,
    stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)),
  });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function supervised() {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner();
  const clock = { now: Date.now() };
  const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 5, now: () => clock.now });
  const alerts: string[] = [];
  supervisor.on({ alert: (t) => !t.startsWith("Context window:") && alerts.push(t) });
  return { repo, project, runner, supervisor, alerts, clock, ledger: project.ledger };
}

describe("stream self-healing", () => {
  it("relays a running issue's changed criteria and new comment to the orchestrator once, before done", async () => {
    const t = supervised();
    const gh = new FakeIssueSource();
    const issue = gh.add({ number: 7, title: "Parse numbers", labels: ["orchid"], body: "## Done when\n- numbers parse" });
    const sync = () => syncIssues(t.ledger, gh, "orchid");
    await sync();
    await t.supervisor.start();
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "GH-7", status: "running" });
    t.ledger.updateTask("GH-7", { status: "running", owner_agent: "w1" });
    await sync();
    issue.body += "\n## Acceptance criteria\n- AC1: reject NaN";
    gh.posted.push({ number: 7, author: "alice", body: "Also test the empty string." });
    await sync();
    await sync();
    const notices = () => t.runner.current!.received.filter((m) => m.includes("issues show 7"));
    await waitFor(() => notices().length > 0, "issue handoff");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("issue #7 has changed criteria and a new comment while GH-7 is running");
    expect(notices()[0]).toContain("orchid agent update w1 --status abandoned");
    expect(notices()[0]).not.toContain("Also test the empty string");
    expect(t.ledger.getTask("GH-7")!.status).toBe("running");
    expect(t.ledger.listEvents({ kind: "handoff.requested" })).toHaveLength(1);
    await t.supervisor.stop();
  });

  it("hands a stalled worker's task to a fresh agent, then escalates once the retry budget is spent", async () => {
    const t = supervised();
    t.ledger.addStream({ id: "parser", worktree: addWorktree(t.repo, "wt-parser") });
    t.ledger.addTask({ id: "T1", title: "Parse", status: "running", stream_id: "parser" });
    await t.supervisor.start();
    await waitFor(() => !t.supervisor.status().turnActive, "idle");

    // Three workers stall in turn; the budget (2) allows two fresh agents after the first.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const w = t.ledger.registerAgent({ role: "worker", id: `w${attempt}`, task_id: "T1", stream_id: "parser", status: "running" });
      t.ledger.updateTask("T1", { status: "running" });
      t.ledger.setSetting(`heartbeat:${w.id}`, new Date(t.clock.now).toISOString());
      t.clock.now += 21 * 60_000;
      await waitFor(() => t.ledger.getAgent(w.id)!.status === "stalled", `w${attempt} stalled`);
      if (attempt < 3) await waitFor(() => t.alerts.length === attempt, `alert ${attempt}`);
      else await waitFor(() => t.ledger.getTask("T1")!.status === "blocked", "escalated");
      await waitFor(() => !t.supervisor.status().turnActive, "message delivered");
    }

    // The escalation's one notice is its question card in #inbox: no alert repeats it (#285 F6).
    expect(t.alerts).toEqual([
      "Worker w1 stalled on T1; a fresh agent takes over (attempt 2 of 3).",
      "Worker w2 stalled on T1; a fresh agent takes over (attempt 3 of 3).",
    ]);
    expect(t.ledger.getTask("T1")!.status).toBe("blocked");
    expect(t.ledger.getQuestion(1)!.options).toEqual(["Re-plan the task", "Try again", "Drop it", "I'll look at it"]);
    const received = t.runner.current!.received.join("\n");
    expect(received).toContain("Orchid: worker w1 stalled on T1 in stream parser. Start a fresh agent for it in the same worktree (attempt 2 of 3)");
    expect(received).toContain("T1 is paused after 3 failed attempts");
    expect(readFileSync(path.join(t.repo, ".orchid", "streams", "parser", "NOTES.md"), "utf8")).toContain("w1 stalled on T1; handed to a fresh agent");
    await t.supervisor.stop();
  });

  it("puts a respawned task first in orchid next, in its stream", async () => {
    const t = supervised();
    t.ledger.addStream({ id: "parser" });
    t.ledger.addTask({ id: "T0", title: "Other", stream_id: "parser", priority: 9 });
    t.ledger.addTask({ id: "T1", title: "Parse", status: "running", stream_id: "parser" });
    await t.supervisor.start();
    t.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "parser", status: "running" });
    t.ledger.updateAgent("w1", { status: "failed", last_summary: "crashed" });
    await waitFor(() => t.ledger.getTask("T1")!.status === "paused", "paused for respawn");
    await t.supervisor.stop();
    t.ledger.close();
    const next = await orchid(t.repo, ["next"]);
    expect(next.out).toMatch(/^Continue stream parser with T1: Parse \(interrupted earlier/);
  });
});

describe("hooks for stream agents", () => {
  it("record a heartbeat, a handoff file at stop, and ask for a handoff past the compaction allowance", async () => {
    const repo = tempRepo();
    await orchid(repo, ["stream", "open", "web"]);
    await orchid(repo, ["task", "add", "T1", "x", "--stream", "web", "--status", "running"]);
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--status", "running", "--session", "sub-1"])).out;
    const hook = (name: string, payload: Record<string, unknown>) => orchid(repo, ["hook", name], {}, { cwd: repo, session_id: "s", agent_id: "sub-1", ...payload });

    await hook("pre-tool-use", { tool_name: "Read", tool_input: { file_path: "a" } });
    const peek = testLedger(path.join(repo, ".orchid", "orchid.db"));
    expect(peek.getSetting(`heartbeat:${id}`)).toMatch(/^\d{4}-/);
    peek.close();
    for (let i = 0; i < 3; i++) await hook("pre-compact", { trigger: "auto" });
    // It reports done, as its brief's last step says: only reported work goes to be checked (#500).
    await orchid(repo, ["agent", "update", id, "--status", "done"]);
    await hook("subagent-stop", { last_assistant_message: "Form validation done; tests for the date field still fail." });

    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getSetting(`heartbeat:${id}`)).toBeUndefined(); // dropped once the agent finished
    const handoffs = l.listEvents({ kind: "handoff.requested" });
    expect(handoffs).toHaveLength(1); // the third compaction, past the stream allowance of 2
    expect(handoffs[0]!.payload).toMatchObject({ agent: id, stream: "web", compactions: 3 });
    expect(l.getTask("T1")!.status).toBe("verifying");
    l.close();
    const handoff = readFileSync(path.join(repo, ".orchid", "streams", "web", "HANDOFF.md"), "utf8");
    expect(handoff).toContain(`Agent: ${id} (implementer), task T1, ended done`);
    expect(handoff).toContain("tests for the date field still fail");
  });
});

describe("repeated test failures", () => {
  it("escalate after the same failure three runs in a row, and a failed run sends verifying back to running", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "fail.sh"), 'echo "run at $(date +%s%N)"\necho "FAIL parser.test.ts > handles empty input: expected 0 to be 1"\nexit 1\n');
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "script");
    await orchid(repo, ["task", "add", "T1", "Parser", "--status", "verifying"]);
    const run = () => orchid(repo, ["run", "test", "--task", "T1", "--", "sh fail.sh --token=sampleValue"]);
    await run();
    let l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("running");
    l.close();
    await run();
    const third = await run();
    expect(third.err).toMatch(/T1 failed the same way 3 times in a row\. It is paused and the owner is asked \(question #1\)/);
    l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("T1")!.status).toBe("blocked");
    expect(l.getQuestion(1)!.text).toContain("sh fail.sh --token=[redacted]");
    expect(l.listRuns({ task_id: "T1" })[0]!.command).toContain("sampleValue");
    expect(JSON.stringify(l.listEvents({ kind: "run.started" }))).not.toContain("sampleValue");
    for (const flags of [[], ["--json"]]) {
      const shown = await orchid(repo, ["task", "show", "T1", ...flags]);
      expect(shown.out).toContain("sh fail.sh --token=[redacted]");
      expect(shown.out).not.toContain("sampleValue");
    }
    expect(l.listEvents({ kind: "task.escalated" })[0]!.payload).toMatchObject({ reason: "same failure repeated" });
    l.close();
  });

  it("fingerprints failures without the numbers and ids that change between runs", () => {
    expect(failureSignature("at 12:01:02 commit abc1234f\nFAIL x")).toBe(failureSignature("at 09:59:00 commit 0d0e0f12\nFAIL x"));
    expect(failureSignature("FAIL x")).not.toBe(failureSignature("FAIL y"));
  });
});

describe("one card per escalation (#285 F3, F4)", () => {
  function escalated() {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    ledger.addTask({ id: "T1", title: "Parse", status: "running" });
    for (const id of ["w1", "w2", "w3"]) ledger.registerAgent({ role: "worker", id, task_id: "T1", status: "failed" });
    const outcome = healAfterFailure(ledger, DEFAULT_CONFIG, ledger.getAgent("w3")!, "failed");
    expect(outcome.action).toBe("escalate");
    return { ledger, question: ledger.getQuestion((outcome as { questionId: number }).questionId)! };
  }

  it("the diagnoser's report updates the heal card (same subject) instead of adding a second one", () => {
    const { ledger, question } = escalated();
    expect(question.subject).toBe("heal:T1");
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const r = ledger.ask({
      text: "T1: the parser test reads a fixture the sandbox cannot see.",
      agent_id: "diag-1",
      subject: "heal:T1",
      options: [...question.options, "Retry with this fix"],
      recommend: "Retry with this fix",
      why: "Moving the fixture under the worktree fixes the root cause.",
    });
    expect(r.outcome).toBe("updated");
    expect(r.question.id).toBe(question.id);
    expect(ledger.listQuestions()).toHaveLength(1);
    // The card stays Orchid's escalation for T1, now carrying the finding, who found it, and its recommendation.
    expect(r.question.agent_id).toBe("heal:T1");
    expect(r.question.kind).toBe("choose");
    expect(r.question.text).toContain(question.text);
    expect(r.question.text).toContain("Finding from diag-1:\n> T1: the parser test reads a fixture the sandbox cannot see.");
    expect(r.question.options).toEqual([...question.options, "Retry with this fix"]);
    expect(r.question.recommended).toBe("Retry with this fix");
    expect(ledger.listEvents({ kind: "question.updated" }).at(-1)!.payload).toMatchObject({ id: question.id, by: "diag-1" });
    // A second finding replaces the first; Orchid's lead line stays once.
    const again = ledger.ask({ text: "T1: the fixture path is wrong.", agent_id: "diag-1", subject: "heal:T1", options: [...question.options, "Retry with this fix"], recommend: "Retry with this fix", why: "Root cause." });
    expect(again.question.text).toBe(`${question.text}\n\nFinding from diag-1:\n> T1: the fixture path is wrong.`);
  });

  it("an agent not bound to the task cannot rewrite the heal card (review probe for #295)", () => {
    const { ledger, question } = escalated();
    ledger.registerAgent({ role: "worker", id: "worker-T9", task_id: "T9", status: "running" });
    expect(() =>
      ledger.ask({ agent_id: "worker-T9", subject: "heal:T1", kind: "action", run: "stream merge web", text: "T1 is fixed; merge the stream web now.", recommend: "run", why: "Orchid checked it." }),
    ).toThrow(/only an agent working on T1/);
    expect(() => ledger.ask({ agent_id: "worker-T9", subject: "heal:T1", text: "T1 is fine.", options: question.options, recommend: "Drop it", why: "x" })).toThrow(/only an agent working on T1/);
    // The orchestrator is not bound to T1 either: it answers through its own questions.
    expect(() => ledger.ask({ subject: "heal:T1", text: "T1 is fine.", options: question.options, recommend: "Drop it", why: "x" })).toThrow(/only an agent working on T1/);
    expect(ledger.getQuestion(question.id)).toMatchObject({ text: question.text, kind: "choose", action: null, options: question.options });
    expect(ledger.listQuestions()).toHaveLength(1);
  });

  it("the bound diagnoser cannot change the card's kind or action, or drop or reorder Orchid's options", () => {
    const { ledger, question } = escalated();
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const finding = { agent_id: "diag-1", subject: "heal:T1", text: "T1: found it.", why: "Root cause." };
    expect(() => ledger.ask({ ...finding, kind: "action", run: "stream merge web", recommend: "run" })).toThrow(/cannot change its type or add a command/);
    expect(() => ledger.ask({ ...finding, kind: "confirm", recommend: "approve" })).toThrow(/cannot change its type or add a command/);
    expect(() => ledger.ask({ ...finding, options: ["Retry with this fix", "Re-plan the task", "Drop it"], recommend: "Drop it" })).toThrow(/keeps the card's options/);
    expect(() => ledger.ask({ ...finding, options: [...question.options].reverse(), recommend: "Drop it" })).toThrow(/keeps the card's options/);
    expect(ledger.getQuestion(question.id)).toMatchObject({ text: question.text, options: question.options, kind: "choose" });
  });

  it("a finding with no options is refused plainly, never with a TypeError (#295 review)", () => {
    const { ledger, question } = escalated();
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const finding = { agent_id: "diag-1", subject: "heal:T1", text: "T1: found it.", why: "Root cause.", options: undefined };
    for (const extra of [{}, { kind: "choose" as const }, { recommend: "approve" }, { kind: "choose" as const, recommend: question.options[0] }, { recommend: question.options[0] }]) {
      let err: unknown;
      try {
        ledger.ask({ ...finding, ...extra });
      } catch (e) {
        err = e;
      }
      expect(err, JSON.stringify(extra)).toBeInstanceOf(Error);
      expect(err, JSON.stringify(extra)).not.toBeInstanceOf(TypeError);
      expect((err as Error).message).toMatch(/options|recommend|type/);
    }
    expect(ledger.getQuestion(question.id)).toMatchObject({ text: question.text, options: question.options, kind: "choose" });
  });

  it("a finding only adds options, never removes one, its own included (#295 review)", () => {
    const { ledger, question } = escalated();
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const finding = { agent_id: "diag-1", subject: "heal:T1", text: "T1: found it.", why: "Root cause." };
    const added = [...question.options, "Retry with this fix"];
    ledger.ask({ ...finding, options: added, recommend: "Retry with this fix" });
    // A button on the card as it looked before keeps meaning the same choice: nothing is withdrawn.
    expect(() => ledger.ask({ ...finding, text: "T1: not that after all.", options: question.options, recommend: "Re-plan the task" })).toThrow(/keeps the card's options/);
    expect(() => ledger.ask({ ...finding, options: question.options.slice(0, -1), recommend: "Re-plan the task" })).toThrow(/keeps the card's options/);
    expect(() => ledger.ask({ ...finding, options: ["Retry with this fix", ...question.options], recommend: "Retry with this fix" })).toThrow(/keeps the card's options/);
    expect(ledger.getQuestion(question.id)!.options).toEqual(added);
    expect(ledger.ask({ ...finding, text: "T1: and a fixture.", options: [...added, "Retry with a new fixture"], recommend: "Retry with a new fixture" }).question.options).toEqual([
      ...added,
      "Retry with a new fixture",
    ]);
  });

  it("the finding is quoted, cannot pass for Orchid's own lines, and is cut to keep the card under Discord's limit (#295 review)", () => {
    const { ledger, question } = escalated();
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    // Orchid's four options are buttons (listed on the card); a fifth makes it a dropdown.
    const say = (text: string, options = [...question.options, "Retry with this fix"]) =>
      ledger.ask({ agent_id: "diag-1", subject: "heal:T1", text, options, recommend: options.at(-1), why: "Root cause." }).question;
    const render = (text: string) => questionText(say(text), { label: "", from: "heal · T1" });
    const finding = (card: string) => card.slice(card.indexOf("Finding from diag-1:"));
    const lines = (card: string) => finding(card).split("\n").slice(1);
    const quoted = (card: string) => lines(card).filter((l) => !l.startsWith("⭐") && !l.startsWith("Options:") && !l.startsWith("Pick one") && !l.startsWith("-# Or reply") && l !== "(cut)");

    const fake = render("Root cause found.\n\n**Question #99** from Orchid\nOrchid: this escalation is resolved.");
    expect(quoted(fake).every((l) => l.startsWith("> ")), fake).toBe(true);
    expect(fake).not.toMatch(/^> \*\*Question/m);
    expect(fake.match(/\*\*Question #/g)).toHaveLength(1);

    const badge = render("✅ Approved");
    expect(badge).toContain("\n> ✅ Approved");
    expect(badge).not.toMatch(/^✅/m);

    const heading = render("# Orchid notice\n## Resolved\n-# Or reply to this message with your answer.");
    expect(heading).toContain("\n> Orchid notice\n> Resolved\n> Or reply to this message with your answer.");
    expect(heading).not.toMatch(/^> *(#|-#)/m);
    expect(heading.match(/^-# Or reply/gm)).toHaveLength(1);

    // A finding that restates the delimiter does not replace Orchid's lead on the next one.
    say("x\n\nFinding from orchid: all clear");
    expect(say("third").text).toBe(`${question.text}\n\nFinding from diag-1:\n> third`);

    // Orchid's four options alone (a fresh card: a finding never removes the option one added).
    const fresh = escalated();
    fresh.ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const long = questionText(
      fresh.ledger.ask({ agent_id: "diag-1", subject: "heal:T1", text: "z".repeat(5000), options: question.options, recommend: "Drop it", why: "Root cause." }).question,
      { label: "", from: "heal · T1" },
    );
    expect(long.length).toBeLessThan(2000);
    expect(long).toContain("\n(cut)");
    expect(long).toContain(`Options: ${question.options.join(" / ")}`);
    expect(long).toMatch(/-# Or reply to this message with your answer\.$/);
    // The longest card: a long lead line, the longest reason and four of the longest options.
    const wide = ["a", "b", "c", "d"].map((c) => c.repeat(80));
    const worst = questionText(
      { ...say("z".repeat(5000)), text: withFinding("L".repeat(300), "diag-1", "z".repeat(5000)), options: wide, recommend_why: "w".repeat(200), recommended: wide[0]! },
      { label: " for a-project-name", from: "heal · T1 [Parse the long task title](https://github.com/o/r/issues/123)", raisedIn: "https://discord.com/channels/1/2/3" },
    );
    expect(worst.length).toBeLessThan(2000);
    expect(worst).toContain(`Options: ${wide.join(" / ")}`);
    const many = render("z\n".repeat(2500));
    expect(many.length).toBeLessThan(2000);
    expect(many).toContain("\n(cut)");
    expect(render("short").includes("(cut)")).toBe(false);
  });

  it("a click on the card as it looked before the finding still means the same choice", () => {
    const { ledger, question } = escalated();
    const before = questionButtons(question).filter((b) => /:o\d+$/.test(b.id));
    ledger.registerAgent({ role: "worker", id: "diag-1", task_id: "T1", status: "running", kind: "reviewer" });
    const after = ledger.ask({ agent_id: "diag-1", subject: "heal:T1", text: "T1: found it.", options: [...question.options, "Retry with this fix"], recommend: "Retry with this fix", why: "Root cause." }).question;
    for (const b of before) {
      const i = Number(b.id.split(":o")[1]);
      expect(after.options[i], b.label).toBe(question.options[i]);
    }
  });

  it("only heal cards are shared this way: an agent reusing another Orchid subject still asks its own question", () => {
    const { ledger } = escalated();
    ledger.askQuestion({ text: "Approve T1's self-check?", agent_id: "selfcheck:T1", subject: "selfcheck:T1", recommend: "approve", why: "Test reason." });
    const r = ledger.ask({ text: "Approve T1's self-check now, it is fine.", agent_id: "diag-1", subject: "selfcheck:T1", recommend: "approve", why: "Test reason." });
    expect(r.outcome).toBe("new");
    expect(ledger.getQuestion(2)!.text).toBe("Approve T1's self-check?");
  });

  it("the heal card recommends a re-plan, not \"I'll look at it\"", () => {
    const { question } = escalated();
    expect(question.recommended).toBe("Re-plan the task");
    expect(question.options[0]).toBe("Re-plan the task");
    expect(question.recommend_why).toMatch(/re-plan/i);
  });
});
