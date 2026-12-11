import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isIdle, ROADMAP_DONE, idleState } from "../../src/actors/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { applyIntent, askIntent, foundInRepo } from "../../src/direction/intent.js";
import { finishBlindReview } from "../../src/streams/blind-review.js";
import { afterMerged } from "../../src/streams/merge.js";
import { nextWork } from "../../src/streams/next.js";
import { checkRoadmapDone } from "../../src/streams/roadmap-done.js";
import { awaitingVerification, recordVerification, taskChecklist } from "../../src/streams/verify.js";
import { ADDS_NOTHING_EXCLUDED, requestChecklist, requestContext } from "../../src/streams/checklist.js";
import { OwnerQueue } from "../../src/discord/owner-queue.js";
import { workState } from "../../src/streams/work-state.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testEnv, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * #620 and #621, from the Discord run of #605: the owner's request is the authority over the plan,
 * verification checks it, setup questions get drafts from it, and a standalone objective completes.
 */

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };
const ORCH = testEnv({ ORCHID_ROLE: "orchestrator" });
const OWNER_WHO = { id: "owner", kind: "owner" } as const;

/** The owner's brief from the run, verbatim. */
const BRIEF = `Build a command-line Markdown link checker.

The tool should recursively discover Markdown files within a specified directory and validate internal links between documents, including links to headings within those documents.

Requirements:

* Detect broken relative file links.
* Detect broken heading anchors, including links within the same document.
* Support nested directories, URL-encoded paths and standard Markdown link syntax.
* Ignore external URLs rather than making network requests.
* Correctly distinguish actual Markdown links from examples inside code blocks.
* Report broken links with their source file, line number, destination and reason for failure.
* Provide human-readable output and an optional JSON output format.
* Return appropriate exit codes for successful validation, broken links and execution errors.
* Include automated tests and documentation sufficient for someone else to install and use the tool.

The tool should be suitable for local development and use in CI.

Keep the scope focused. Do not add a GUI, external URL checking, automatic link repair, background services or a plugin system.

Work independently and only ask me questions when a decision genuinely requires my input.`;

/** The run's plan, which dropped JSON and added external URL checks. */
const PLAN = `# link-checker: Markdown link checker CLI

## Scope
A CLI that checks local links, anchors and external http(s) links.

## Risk
low.

## Test plan
npm test

## Files
- bin/mdlinks.js

## Done when
- an http(s) link is broken when the server answers with status 400 or more
- output is one plain line per broken link, no JSON
`;

async function waitFor(cond: () => boolean, what: string, ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function orchid(cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/**
 * The owner sends the brief in #orchestrator; the scripted orchestrator files its task, as the real
 * one did, serving the message's link. Returns the project with Discord and the supervisor running.
 */
async function briefed() {
  const repo = tempRepo();
  const project = testProject(repo);
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  let release: (() => void) | undefined;
  const runner = new FakeSessionRunner(async (m, s) => {
    // "Also" messages hold their turn until the test releases it.
    if (m.includes("Also,")) await new Promise<void>((r) => (release = r));
    const link = /\[Their message: (\S+)\. /.exec(m)?.[1];
    if (link && m.includes("Markdown link checker")) await orchid(repo, ORCH, "task", "add", "link-checker", "Markdown link checker CLI", "--kind", "feature", "--serves", `request:${link}`);
    s.emit({ type: "text", text: "On it." });
  });
  const start = async () => {
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, idleCheckMs: 10_000 });
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0, typingMs: 5 });
    await bot.start();
    await supervisor.start();
    await waitFor(() => !supervisor.status().turnActive, "first turn");
    return { supervisor, bot };
  };
  let live = await start();
  await client.deliver({ authorId: OWNER, channelId: "c-orch", content: BRIEF });
  await waitFor(() => !!project.ledger.getTask("link-checker"), "the task filed");
  await waitFor(() => new OwnerQueue(project.ledger).list().length === 0, "the brief's turn to finish");
  const restart = async () => {
    await live.bot.stop();
    await live.supervisor.stop();
    live = await start();
  };
  return { repo, project, ledger: project.ledger, client, runner, restart, release: () => release?.(), get bot() {
    return live.bot;
  } };
}

/** The task built and merged in its stream, with `plan` as its plan. */
function landed(t: Awaited<ReturnType<typeof briefed>>, plan = PLAN) {
  mkdirSync(path.join(t.project.paths.dir, "plans"), { recursive: true });
  const file = path.join(t.project.paths.dir, "plans", "link-checker.md");
  writeFileSync(file, plan);
  t.ledger.addStream({ id: "lc", lane: "feature", owned_paths: [], branch: "feat/lc" });
  t.ledger.updateTask("link-checker", { status: "done", stream_id: "lc", plan_path: file });
  t.ledger.updateStream("lc", { status: "merged" });
  afterMerged(t.ledger, "lc", t.repo);
}

describe("the owner's request is the authority over the plan (#620)", () => {
  it("survives a restart before the plan is written: the next session's plan step and the task show it", async () => {
    const t = await briefed();
    await t.restart();
    // The owner promotes it in Discord, as in the run; the new session asks orchid next what to do.
    await t.bot.sync();
    const card = t.client.inChannel("inbox").find((m) => m.content.includes("link-checker"))!;
    await t.client.press(card.id, "t:link-checker:promote", OWNER);
    t.ledger.updateTask("link-checker", { status: "planned" });
    const next = await orchid(t.repo, ORCH, "next");
    expect(next.out).toContain("Plan link-checker");
    expect(next.out).toContain("> * Provide human-readable output and an optional JSON output format.");
    expect(next.out).toContain("> Keep the scope focused. Do not add a GUI, external URL checking, automatic link repair, background services or a plugin system.");
    expect((await orchid(t.repo, ORCH, "task", "show", "link-checker")).out).toContain("> * Ignore external URLs rather than making network requests.");
  });

  it("a plan that drops JSON and adds URL checking fails verification, with no question for the owner", async () => {
    const t = await briefed();
    landed(t);
    const asked = t.ledger.listQuestions("open").length;
    const checklist = taskChecklist(t.ledger, t.ledger.getTask("link-checker")!);
    expect(checklist).toContain("Provide human-readable output and an optional JSON output format.");
    expect(checklist).toContain("Keep the scope focused. Do not add a GUI, external URL checking, automatic link repair, background services or a plugin system.");
    // The verifier checks what the code does: the plan's lines hold, the request's two do not.
    const wrong: Record<string, string> = {
      "Provide human-readable output and an optional JSON output format.": "no --json or --format option exists",
      "Ignore external URLs rather than making network requests.": "every http link is requested",
      "Keep the scope focused. Do not add a GUI, external URL checking, automatic link repair, background services or a plugin system.": "external URL checking was added",
    };
    const points = checklist.map((p) => (wrong[p] ? { text: p, ok: false, evidence: wrong[p]! } : { text: p, ok: true, evidence: "checked" }));
    recordVerification(t.ledger, t.ledger.getTask("link-checker")!, { commit: "abc", proof: "npm test => pass", points, actor: "owner" }, OWNER_WHO);
    expect(workState(t.ledger, t.ledger.getTask("link-checker")!)).not.toBe("verified");
    // Planned again for the orchestrator to fix, and nobody asked.
    expect(t.ledger.getTask("link-checker")!.status).toBe("planned");
    expect(t.ledger.listQuestions("open")).toHaveLength(asked);
  });

  it("a real trade-off is asked once, and the owner's answer reaches the verifier", async () => {
    const t = await briefed();
    const ask = () => orchid(t.repo, ORCH, "question", "ask", "JSON output needs a third-party schema library, or a hand-written writer that takes a day longer. Add the library?", "--about", "task:link-checker", "--type", "confirm", "--recommend", "reject", "--why", "The hand-written writer keeps it dependency-free.");
    const first = await ask();
    expect(first.code, first.err).toBe(0);
    await ask();
    await t.bot.sync();
    const about = t.ledger.listQuestions().filter((q) => q.subject === "task:link-checker");
    expect(about).toHaveLength(1);
    const cards = t.client.inChannel("inbox").filter((m) => m.content.startsWith("**Question #") && m.content.includes("schema library"));
    expect(cards).toHaveLength(1);
    await t.client.press(cards[0]!.id, `q:${about[0]!.id}:reject`, OWNER);
    landed(t);
    const out = (await orchid(t.repo, ORCH, "task", "checklist", "link-checker")).out;
    expect(out).toContain(`The owner decided in question #${about[0]!.id}`);
    expect(out).toContain("The owner's request (https://");
  });
});

describe("setup questions and completion from a detailed brief (#621)", () => {
  it("drafts setup answers from the brief; the owner takes one in one press", async () => {
    const t = await briefed();
    const asked = askIntent(t.ledger, "mdlinks", foundInRepo(t.repo)).asked;
    const out = asked.find((q) => q.subject === "intent:out-of-scope")!;
    await t.bot.sync();
    const draft = "A GUI, external URL checking, automatic link repair, background services or a plugin system.";
    const r = await orchid(t.repo, ORCH, "plan", "draft-answer", "out-of-scope", draft, "--why", "Your brief says so: Keep the scope focused.");
    expect(r.code, r.err).toBe(0);
    // One draft per question: it can't be swapped after the owner read it.
    expect((await orchid(t.repo, ORCH, "plan", "draft-answer", "out-of-scope", "Nothing", "--why", "x")).code).toBe(1);
    await t.bot.sync();
    const card = t.client.sent.find((m) => m.channelId === "c-inbox" && m.content.includes(`Question #${out.id}`))!;
    const latest = t.client.sent.filter((m) => m.id === card.id).at(-1)!;
    expect(latest.content).toContain(draft);
    expect(latest.buttons?.[0]?.label).toBe("⭐ Use this answer");
    await t.client.press(card.id, `q:${out.id}:take`, OWNER);
    expect(t.ledger.getQuestion(out.id)).toMatchObject({ status: "answered", answer: draft, answered_by: "owner" });
    // Work on the request was never held for them.
    expect(t.ledger.getTask("link-checker")).toBeDefined();
  });

  it("a standalone objective, done, verified and reviewed with no roadmap, is recognized once, and nothing new starts", async () => {
    const t = await briefed();
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    finishBlindReview(t.ledger, "lc", "owner");
    const task = t.ledger.getTask("link-checker")!;
    const points = taskChecklist(t.ledger, task).map((p) => ({ text: p, ok: true, evidence: "checked on main" }));
    recordVerification(t.ledger, task, { commit: "abc", proof: "npm test => pass", points, actor: "owner" }, OWNER_WHO);
    // A review finding the owner has not promoted: theirs to decide, not open work.
    t.ledger.addTask({ id: "REV-1", title: "Crash on an unreadable file", lane: "fix", parent: "link-checker", status: "inbox" });
    const check = () => checkRoadmapDone(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, undefined);
    const first = await check();
    expect(first.changed).toBe("entered");
    expect(first.say).toMatch(/^What you asked for is done: Markdown link checker CLI\. .* 1 finding in the inbox waits for you to promote or drop\.$/);
    expect(idleState(t.ledger)?.by).toBe(ROADMAP_DONE);
    expect(await check()).toEqual({});
    await t.bot.sync();
    await t.bot.sync();
    const notices = t.client.inChannel("alerts").filter((m) => m.content.includes("**Maintenance**"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toContain("what you asked for is done (Markdown link checker CLI)");
    // What really happens to a new request: it waits in the inbox until promoted.
    expect(notices[0]!.content).toContain("A new request goes to your inbox, and promoting it");
    expect(nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo).action).toBe("wait");
    expect(isIdle(t.ledger)).toBe(true);
  });

  it("an answer to a setup question the owner had left resumes development", async () => {
    const t = await briefed();
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    finishBlindReview(t.ledger, "lc", "owner");
    const task = t.ledger.getTask("link-checker")!;
    recordVerification(t.ledger, task, { commit: "abc", proof: "p => ok", points: taskChecklist(t.ledger, task).map((p) => ({ text: p, ok: true, evidence: "ok" })), actor: "owner" }, OWNER_WHO);
    const [purpose] = askIntent(t.ledger, "mdlinks", foundInRepo(t.repo)).asked;
    const check = () => checkRoadmapDone(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, undefined);
    expect((await check()).changed, "open setup questions hold nothing").toBe("entered");
    t.ledger.answerQuestion(purpose!.id, "Keep Markdown docs free of dead links.", { kind: "owner", id: "owner" });
    expect((await check()).changed).toBe("left");
    // Orchid applies the answer; no task follows from a purpose, so the same work settles again.
    applyIntent(t.ledger, path.join(t.repo, "ROADMAP.md"), { kind: "owner", id: "owner" }, "approvals");
    expect((await check()).changed).toBe("entered");
  });

  it("does not enter Maintenance while the orchestrator is still answering a new owner message", async () => {
    const t = await briefed();
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    finishBlindReview(t.ledger, "lc", "owner");
    const task = t.ledger.getTask("link-checker")!;
    recordVerification(t.ledger, task, { commit: "abc", proof: "p => ok", points: taskChecklist(t.ledger, task).map((p) => ({ text: p, ok: true, evidence: "ok" })), actor: "owner" }, OWNER_WHO);
    await t.client.deliver({ authorId: OWNER, channelId: "c-orch", content: "Also, add a --quiet flag." });
    const check = () => checkRoadmapDone(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, undefined);
    expect(await check()).toEqual({});
    t.release();
    await waitFor(() => new OwnerQueue(t.ledger).list().length === 0, "the queue to empty", 5000);
    expect((await check()).changed).toBe("entered");
  });
});

describe("the request is checked at two levels when the work is split (#620)", () => {
  it("each task checks its own plan and the exclusions; the root checks the whole request once all have landed", async () => {
    const t = await briefed();
    const link = /request:(\S+)/.exec(JSON.stringify(t.ledger.listEvents({ kind: "task.serves" }).map((e) => `request:${e.payload.ref}`)))![1]!.replace(/"\]?$/, "");
    expect((await orchid(t.repo, ORCH, "task", "add", "json-output", "JSON output format", "--kind", "feature", "--serves", `request:${link}`)).code).toBe(0);
    const second = t.ledger.getTask("json-output")!;
    expect(taskChecklist(t.ledger, second)).toEqual(["JSON output format", ADDS_NOTHING_EXCLUDED]);
    const root = taskChecklist(t.ledger, t.ledger.getTask("link-checker")!);
    expect(root).toContain("Provide human-readable output and an optional JSON output format.");
    // How to work is context, neither failed nor ticked.
    expect(root.some((p) => p.startsWith("Work independently"))).toBe(false);
    // Promoted by the owner: now a commitment the whole-request check waits for.
    t.ledger.updateTask("json-output", { status: "ready" });
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    expect(awaitingVerification(t.ledger).map((x) => x.id), "the root waits for its sibling").not.toContain("link-checker");
    t.ledger.addStream({ id: "js", lane: "feature", owned_paths: [], branch: "feat/js" });
    t.ledger.updateTask("json-output", { status: "done", stream_id: "js" });
    t.ledger.updateStream("js", { status: "merged" });
    afterMerged(t.ledger, "js", t.repo);
    expect(awaitingVerification(t.ledger).map((x) => x.id)).toEqual(expect.arrayContaining(["link-checker", "json-output"]));
    const out = (await orchid(t.repo, ORCH, "task", "checklist", "link-checker")).out;
    expect(out).toContain('Context about how to work, not checked: "Work independently');
  });
});

describe("the whole-request check after re-review (#620)", () => {
  const verifyAll = (t: Awaited<ReturnType<typeof briefed>>, id: string) => {
    const task = t.ledger.getTask(id)!;
    recordVerification(t.ledger, task, { commit: "abc", proof: "p => ok", points: taskChecklist(t.ledger, task).map((p) => ({ text: p, ok: true, evidence: "ok" })), actor: "owner" }, OWNER_WHO);
  };
  const fileSibling = async (t: Awaited<ReturnType<typeof briefed>>) => {
    const ref = t.ledger.listEvents({ kind: "task.serves" }).map((e) => String(e.payload.ref)).find((r) => r.startsWith("https://"))!;
    expect((await orchid(t.repo, ORCH, "task", "add", "json-output", "JSON output format", "--kind", "feature", "--serves", `request:${ref}`)).code).toBe(0);
  };

  it("an unpromoted inbox sibling neither holds the whole-request check nor lets Maintenance skip it", async () => {
    const t = await briefed();
    await fileSibling(t);
    expect(t.ledger.getTask("json-output")!.status).toBe("inbox");
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    finishBlindReview(t.ledger, "lc", "owner");
    expect(awaitingVerification(t.ledger).map((x) => x.id)).toContain("link-checker");
    const check = () => checkRoadmapDone(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, undefined);
    expect(await check(), "the whole-request check is pending").toEqual({});
    verifyAll(t, "link-checker");
    expect((await check()).changed).toBe("entered");
  });

  it("a constraint keeps a line a requirement; only process lines are context", () => {
    const text = "Never add dependencies without my input.\nWork independently and only ask me questions when a decision genuinely requires my input.\nChoose an appropriate language yourself.";
    expect(requestChecklist(text)).toEqual(["Never add dependencies without my input."]);
    expect(requestContext(text)).toHaveLength(2);
  });

  it("objective work that lands after the whole-request check passed is checked again", async () => {
    const t = await briefed();
    await fileSibling(t);
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    verifyAll(t, "link-checker");
    expect(workState(t.ledger, t.ledger.getTask("link-checker")!)).toBe("verified");
    t.ledger.addStream({ id: "js", lane: "feature", owned_paths: [], branch: "feat/js" });
    t.ledger.updateTask("json-output", { status: "done", stream_id: "js" });
    t.ledger.updateStream("js", { status: "merged" });
    afterMerged(t.ledger, "js", t.repo);
    expect(workState(t.ledger, t.ledger.getTask("link-checker")!)).toBe("landed");
    expect(awaitingVerification(t.ledger).map((x) => x.id)).toContain("link-checker");
  });

  it("a root the owner closed anyway after failed checks is settled, and the notice names what is unverified", async () => {
    const t = await briefed();
    landed(t, PLAN.replace(/## Done when[\s\S]*/, ""));
    finishBlindReview(t.ledger, "lc", "owner");
    const json = "Provide human-readable output and an optional JSON output format.";
    for (let i = 0; i < 3; i++) {
      t.ledger.updateTask("link-checker", { status: "done", stream_id: "lc" });
      const task = t.ledger.getTask("link-checker")!;
      const points = taskChecklist(t.ledger, task).map((p) => (p === json ? { text: p, ok: false, evidence: "no JSON option" } : { text: p, ok: true, evidence: "ok" }));
      recordVerification(t.ledger, task, { commit: "abc", proof: "p => ok", points, actor: "owner" }, OWNER_WHO);
    }
    const q = t.ledger.listQuestions("open").find((x) => x.agent_id === "closecheck:link-checker")!;
    const check = () => checkRoadmapDone(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, undefined);
    expect(await check(), "waits for the owner's answer").toEqual({});
    t.ledger.answerQuestion(q.id, "Approved", { kind: "owner", id: "owner" });
    const r = await check();
    expect(r.changed).toBe("entered");
    expect(r.say).toContain(`You closed it anyway with these requirements unverified: "${json}: no JSON option"`);
    await t.bot.sync();
    expect(t.client.inChannel("alerts").find((m) => m.content.includes("**Maintenance**"))!.content).toContain("you closed it anyway with these requirements unverified");
  });
});
