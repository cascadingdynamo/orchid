import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { landingProof, recordLanding, statusLabel, workState } from "../../src/streams/work-state.js";
import { recordVerification } from "../../src/streams/verify.js";
import { taskChecklist } from "../../src/streams/verify.js";
import { describe, expect, it } from "vitest";
import { recordBug } from "../../src/bugs/bugs.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeIssueSource, syncIssues } from "../../src/github/issues.js";
import { EPIC_LABEL, FakeProjectBoard, formatRecordResult, syncGitHub } from "../../src/github/record.js";
import { renderRoadmap } from "../../src/github/roadmap.js";
import { Ledger, type Task } from "../../src/ledger/ledger.js";
import { GENERATED_ROADMAP, roadmapPhase, roadmapSection } from "../../src/ledger/plans.js";
import { git, tempRepo, testLedger } from "../helpers.js";
import { afterMerged } from "../../src/streams/merge.js";
import { setGoal } from "../../src/direction/goals.js";

/** The owner made both phases release goals: only goals become milestones and epics (#97). */
function phaseGoals(ledger: Ledger) {
  for (const phase of ["Phase 1: Parser", "Phase 2: Web"]) setGoal(ledger, phase, {}, { owner: true, actor: "owner" });
}

const ROADMAP = `# Roadmap

## Phase 1: Parser

### Tokenizer
Split \`src/lex.ts\` into tokens. Done when the lexer tests pass.

### Error messages
Point at the column.

## Phase 2: Web

### Login page
A form.
`;

/** The verifier's check before close has its own tests below; the rest of the record is tested without it. */
function setup(over: Partial<NonNullable<OrchidConfig["github"]>> = {}, gates: Record<string, "off" | "warn" | "block"> = { close_verify: "off" }) {
  const ledger = new Ledger(":memory:");
  const config: OrchidConfig = { ...DEFAULT_CONFIG, gates, github: { repo: "me/app", label: "orchid", ...over } };
  const gh = new FakeIssueSource();
  return { ledger, config, gh };
}

/** A passing `orchid run` for the task, so finishing it may claim its tests passed. */
function passed(ledger: Ledger, task: string, sha = "abcdef1234567890", command = "npm test") {
  const run = ledger.startRun({ task_id: task, kind: "test", command, cwd: "/r", commit_sha: sha, clean: true });
  ledger.finishRun(run.id, 0, 1000);
  return run.id;
}

function seed(ledger: Ledger) {
  phaseGoals(ledger);
  ledger.addStream({ id: "parser", branch: "orchid/parser" });
  ledger.addTask({ id: "T1", title: "Tokenizer", status: "planned", roadmap_ref: "Tokenizer", stream_id: "parser" });
  ledger.addTask({ id: "T2", title: "Error messages", status: "planned", roadmap_ref: "Error messages", stream_id: "parser" });
  ledger.addTask({ id: "T3", title: "Login page", status: "planned", roadmap_ref: "Login page" });
  ledger.addTask({ id: "I1", title: "Dark mode", status: "inbox", lane: "feature" });
}

describe("GitHub as the record", () => {
  it("files tasks as issues under milestones and epics, then closes them with the PR linked once verified", async () => {
    const { ledger, config, gh } = setup({}, {});
    seed(ledger);
    const r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(r.skipped).toEqual([]);
    expect(r.created.sort()).toEqual(["I1", "T1", "T2", "T3"]);
    expect(r.milestones).toEqual(["Phase 1: Parser", "Phase 2: Web"]);
    expect(ledger.getTask("T1")!.milestone).toBe("Phase 1: Parser");

    const t1 = gh.issues.get(ledger.getTask("T1")!.issue!)!;
    expect(t1.labels).toEqual(["orchid", "lane:feature", "orchid:queued"]);
    expect(t1.milestone).toBe("Phase 1: Parser");
    expect(t1.body).toContain("Tracked in Orchid as T1.");
    // Inbox items are filed without orchid:queued, so promotion stays the owner's call.
    expect(gh.issues.get(ledger.getTask("I1")!.issue!)!.labels).toEqual(["orchid", "lane:feature"]);

    const epics = [...gh.issues.values()].filter((i) => i.labels.includes(EPIC_LABEL));
    expect(epics.map((e) => e.title).sort()).toEqual(["Epic: Phase 1: Parser", "Epic: Phase 2: Web"]);
    const epic1 = epics.find((e) => e.title.includes("Parser"))!.number;
    expect(gh.subIssues.filter((s) => s.parent === epic1).map((s) => s.child).sort()).toEqual([ledger.getTask("T1")!.issue, ledger.getTask("T2")!.issue].sort());

    // A second pass changes nothing and does not comment on what it just filed.
    const again = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect([again.created, again.milestones, again.epics, again.closedIssues, again.wroteBack]).toEqual([[], [], [], [], []]);
    expect(gh.posted).toEqual([]);

    // The stream's PR shows up, missing one of its issues.
    const [n1, n2] = [ledger.getTask("T1")!.issue!, ledger.getTask("T2")!.issue!];
    gh.pulls.set("orchid/parser", { number: 40, url: "https://github.com/me/app/pull/40", body: `Closes #${n1}`, state: "open", merged: false });
    passed(ledger, "T1");
    passed(ledger, "T2", undefined, "API_TOKEN=sampleValue npm test");
    ledger.updateTask("T1", { status: "done" });
    ledger.updateTask("T2", { status: "done" });
    const done = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(done.prLinks).toEqual([{ stream: "parser", pr: 40, missing: [n2] }]);
    // Done, but the PR is not merged: the work is not on main, so the issues stay open.
    expect(done.closedIssues).toEqual([]);
    expect(done.waiting.map((w) => w.task).sort()).toEqual(["T1", "T2"]);
    expect(gh.issues.get(n1)).toMatchObject({ state: "open" });
    expect(gh.issues.get(n1)!.labels).toContain("orchid:waiting-to-land");
    expect(gh.posted).toContainEqual({ number: n1, body: "Built on `orchid/parser`, not landed on main yet. PR #40 carries it. This issue closes when the work is on main." });
    expect(gh.issues.get(epic1)!.state).toBe("open");
    expect(workState(ledger, ledger.getTask("T1")!)).toBe("built");
    // Said once, not every pass.
    await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(gh.posted.filter((c) => c.number === n1)).toHaveLength(1);

    gh.pulls.set("orchid/parser", { number: 40, url: "https://github.com/me/app/pull/40", body: `Closes #${n1}\nCloses #${n2}`, state: "closed", merged: true });
    // Landed, but no verifier has checked it on main yet: the issues stay open, with what is left said once.
    const unverified = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(unverified.closedIssues).toEqual([]);
    expect(unverified.unchecked.map((u) => u.task).sort()).toEqual(["T1", "T2"]);
    expect(gh.posted.at(-1)!.body).toMatch(/^Landed on main \(PR #40\), not verified yet, so this stays open\. Left to check:\n- \[ \] /);
    await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(gh.posted.filter((c) => /not verified yet/.test(c.body))).toHaveLength(2);
    for (const id of ["T1", "T2"]) {
      const t = ledger.getTask(id)!;
      recordVerification(ledger, ledger.getTask(id)!, { commit: "f00d", proof: "npm test => 12 passed", actor: "verifier", points: taskChecklist(ledger, t).map((text) => ({ text, ok: true, evidence: "checked" })) }, { id: "owner", kind: "owner" });
    }
    const landed = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(landed.closedIssues.sort()).toEqual(["T1", "T2"]);
    expect(workState(ledger, ledger.getTask("T1")!)).toBe("verified");
    expect(landingProof(ledger, ledger.getTask("T1")!)).toEqual({ label: "PR #40", url: "https://github.com/me/app/pull/40" });
    expect(gh.issues.get(n1)!.labels).not.toContain("orchid:waiting-to-land");
    expect(gh.issues.get(n1)).toMatchObject({ state: "closed", stateReason: "completed" });
    expect(gh.posted).toContainEqual({ number: n1, body: "Landed on main in PR #40. `npm test` passed on abcdef1234 (orchid run #1, test)." });
    expect(gh.posted).toContainEqual({ number: n2, body: expect.stringContaining("API_TOKEN=[redacted] npm test") });
    expect(JSON.stringify(gh.posted)).not.toContain("sampleValue");
    // Every task in phase 1 is done, so its epic closes.
    expect(gh.issues.get(epic1)!.state).toBe("closed");
    expect(ledger.listEvents().some((e) => e.kind === "gate.would_block" && (e.payload as { gate: string }).gate === "pr_links")).toBe(true);
    const links = ledger.listEvents().filter((e) => e.kind === "stream.links").at(-1)!.payload as { pr: { number: number } };
    expect(links.pr.number).toBe(40);

    // Orchid's own close is not read back as "closed on GitHub".
    const pulled = await syncIssues(ledger, gh, "orchid");
    expect(pulled.closed).toEqual([]);
  });

  it("links tasks to an issue their roadmap heading names, and closes it with the last of them", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    gh.add({ number: 113, title: "Tests that race real disk work", labels: ["bug"] });
    ledger.addTask({ id: "K1", title: "One file-I/O seam", status: "planned", roadmap_ref: "Task 1: One file-I/O seam and the slow-disk mode (#113)" });
    ledger.addTask({ id: "K2", title: "Shared settle helpers", status: "planned", roadmap_ref: "Task 2: Shared settle helpers and path comparison (#113)" });
    const r = await syncGitHub(ledger, config, gh);
    expect(r.linked.sort()).toEqual(["K1", "K2"]);
    expect(r.created).toEqual([]);
    expect(ledger.getTask("K1")!.issue).toBe(113);
    passed(ledger, "K1");
    passed(ledger, "K2");
    ledger.updateTask("K1", { status: "done" });
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(113)!.state).toBe("open");
    expect(gh.posted.at(-1)!.body).toBe("K1 (One file-I/O seam) landed on main; K2 still open here.");
    ledger.updateTask("K2", { status: "done" });
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(113)!.state).toBe("closed");
  });

  it("leaves the issue of a task marked done without a passing run open, and says so", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    gh.add({ number: 113, title: "Tests that race real disk work", labels: [] });
    ledger.addTask({ id: "K1", title: "Seam", status: "done", roadmap_ref: "Task 1: Seam (#113)" });
    const r = await syncGitHub(ledger, config, gh);
    expect(r.unverified).toEqual(["K1"]);
    expect(gh.issues.get(113)!.state).toBe("open");
    expect(gh.posted).toEqual([]);
    expect(formatRecordResult(r)).toContain("Left open: the issues of K1, marked done with no passing `orchid run` recorded.");
    // A failing or dirty run is not evidence either.
    const dirty = ledger.startRun({ task_id: "K1", kind: "test", command: "npm test", cwd: "/r", commit_sha: "f00", clean: false });
    ledger.finishRun(dirty.id, 0, 1);
    expect((await syncGitHub(ledger, config, gh)).unverified).toEqual(["K1"]);
    passed(ledger, "K1");
    expect((await syncGitHub(ledger, config, gh)).closedIssues).toEqual(["K1"]);
    expect(gh.issues.get(113)!.state).toBe("closed");
  });

  it("keeps a shared issue open until every task on it has landed", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    gh.add({ number: 113, title: "Tests that race real disk work", labels: [] });
    ledger.addStream({ id: "io", branch: "orchid/io" });
    ledger.addTask({ id: "K1", title: "Seam", status: "planned", roadmap_ref: "Task 1: Seam (#113)" });
    ledger.addTask({ id: "K2", title: "Helpers", status: "planned", roadmap_ref: "Task 2: Helpers (#113)", stream_id: "io" });
    await syncGitHub(ledger, config, gh);
    passed(ledger, "K1");
    passed(ledger, "K2");
    ledger.updateTask("K2", { status: "done" });
    ledger.updateTask("K1", { status: "done" });
    const r = await syncGitHub(ledger, config, gh);
    expect(r.waiting.map((w) => w.task)).toEqual(["K2"]);
    expect(gh.issues.get(113)!.state).toBe("open");
    expect(gh.posted.map((c) => c.body)).toContain("K1 (Seam) landed on main; K2 still open here.");
    ledger.updateStream("io", { status: "merged" });
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(113)!.state).toBe("closed");
  });

  it("asks git whether the work is on main: a commit on the remote main lands the task", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    ledger.addStream({ id: "parser", branch: "orchid/parser" });
    ledger.addTask({ id: "T1", title: "Tokenizer", status: "ready", stream_id: "parser" });
    await syncGitHub(ledger, config, gh);
    passed(ledger, "T1", "c0ffee");
    ledger.updateTask("T1", { status: "done" });
    const onMain = new Set<string>();
    const probe = { onBranch: () => true, onBase: (sha: string) => onMain.has(sha) };
    expect((await syncGitHub(ledger, config, gh, { probe })).waiting).toEqual([{ task: "T1", branch: "orchid/parser", pr: undefined }]);
    onMain.add("c0ffee");
    expect((await syncGitHub(ledger, config, gh, { probe })).closedIssues).toEqual(["T1"]);
  });

  it("links issues with the forge's own web links", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    ledger.addStream({ id: "parser", branch: "orchid/parser" });
    ledger.addTask({ id: "T1", title: "Tokenizer", status: "ready", stream_id: "parser" });
    const { forgeLinks } = await import("../../src/forge/forge.js");
    await syncGitHub(ledger, config, gh, { links: forgeLinks("gitlab", "me/app") });
    const links = ledger.listEvents().filter((e) => e.kind === "stream.links").at(-1)!.payload as { issues: { url: string }[] };
    expect(links.issues[0]!.url).toBe("https://gitlab.com/me/app/-/issues/1");
  });

  it("reopens the issues of reverted work once, linking the revert PR", async () => {
    const { ledger, config, gh } = setup({ roadmap: false });
    ledger.addStream({ id: "parser", branch: "orchid/parser" });
    ledger.addTask({ id: "T1", title: "Tokenizer", status: "ready", stream_id: "parser" });
    await syncGitHub(ledger, config, gh);
    passed(ledger, "T1");
    ledger.updateTask("T1", { status: "done" });
    ledger.updateStream("parser", { status: "merged" });
    await syncGitHub(ledger, config, gh);
    const n = ledger.getTask("T1")!.issue!;
    expect(gh.issues.get(n)!.state).toBe("closed");
    // The revert of parser lands.
    ledger.addStream({ id: "parser-revert", branch: "revert/parser" });
    ledger.setSetting("revert.of:parser-revert", JSON.stringify({ of: "parser", pr: 101, url: "https://github.com/me/app/pull/101" }));
    ledger.updateStream("parser-revert", { status: "merged" });
    afterMerged(ledger, "parser-revert");
    expect(ledger.getTask("T1")).toMatchObject({ status: "planned", stream_id: null });
    await syncGitHub(ledger, config, gh);
    expect(gh.issues.get(n)!.state).toBe("open");
    const notes = gh.posted.filter((c) => c.number === n && c.body.includes("reverted"));
    expect(notes).toEqual([{ number: n, body: "Reopened: the work for T1 was reverted in [PR #101](https://github.com/me/app/pull/101), so it is planned again in Orchid." }]);
    await syncGitHub(ledger, config, gh);
    expect(gh.posted.filter((c) => c.number === n && c.body.includes("reverted"))).toHaveLength(1);
  });

  it("files an issue without the secret in a title an earlier version stored", async () => {
    const { ledger, config, gh } = setup({}, {});
    const secret = `ghp_${"a1B2".repeat(9)}`;
    ledger.addTask({ id: "BUG-1", title: `Error: login failed for ${secret}`, status: "planned", roadmap_ref: "Bugs" });
    await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    const issue = gh.issues.get(ledger.getTask("BUG-1")!.issue!)!;
    expect(issue.title).toContain("Error: login failed for");
    expect(`${issue.title} ${issue.body}`).not.toContain(secret);
  });

  it("lets GitHub win on title, milestone and priority", async () => {
    const { ledger, config, gh } = setup();
    seed(ledger);
    await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    const issue = gh.issues.get(ledger.getTask("T3")!.issue!)!;
    issue.title = "Login page with SSO";
    issue.milestone = "Phase 1: Parser";
    issue.labels.push("priority:5");
    await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(ledger.getTask("T3")).toMatchObject({ title: "Login page with SSO", milestone: "Phase 1: Parser", priority: 5 });
    expect(ledger.listEvents().some((e) => e.kind === "task.edited_on_github")).toBe(true);
  });

  it("keeps a milestone removal across full syncs, even with a matching roadmap phase (#422)", async () => {
    const { ledger, config, gh } = setup();
    seed(ledger);
    const sync = () => syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    await sync();
    const issue = gh.issues.get(ledger.getTask("T1")!.issue!)!;
    expect(issue.milestone).toBe("Phase 1: Parser");
    issue.milestone = null;
    await sync();
    await sync();
    expect(ledger.getTask("T1")!.milestone).toBeNull();
    issue.milestone = "Phase 2: Web";
    await sync();
    expect(ledger.getTask("T1")!.milestone).toBe("Phase 2: Web");
    issue.state = "closed";
    issue.milestone = null;
    await sync();
    expect(ledger.getTask("T1")!.milestone).toBeNull();
  });

  it("comments on and reopens the issue of a bug that comes back", async () => {
    const { ledger, config, gh } = setup();
    const cfg = { ...config, bugs: { ...config.bugs, rootCauseAt: 1 } };
    ledger.addStream({ id: "s" });
    recordBug(ledger, cfg, { text: "AssertionError: expected undefined to equal 3\n    at parse (src/lex.ts:3:1)", kind: "test", source: "test", stream_id: "s" });
    const bugTask = ledger.listTasks().find((t) => t.id.startsWith("BUG-"))!;
    await syncGitHub(ledger, cfg, gh);
    const n = ledger.getTask(bugTask.id)!.issue!;
    expect(gh.issues.get(n)!.labels).toContain("bug");

    passed(ledger, bugTask.id);
    ledger.updateTask(bugTask.id, { status: "done" });
    await syncGitHub(ledger, cfg, gh);
    expect(gh.issues.get(n)!.state).toBe("closed");

    recordBug(ledger, cfg, { text: "AssertionError: expected undefined to equal 3\n    at parse (src/lex.ts:3:1)", kind: "test", source: "test", stream_id: "s" });
    const r = await syncGitHub(ledger, cfg, gh);
    expect(r.reopened).toEqual([n]);
    expect(gh.issues.get(n)!.state).toBe("open");
    expect(gh.posted.some((c) => c.number === n && c.body.startsWith("Seen again"))).toBe(true);
  });

  it("makes no milestone or epic for a phase or milestone the owner has not made a goal (#97)", async () => {
    const { ledger, config, gh } = setup({}, {});
    ledger.addTask({ id: "T1", title: "Tokenizer", status: "planned", roadmap_ref: "Tokenizer" });
    ledger.addTask({ id: "T3", title: "Login page", status: "planned", milestone: "Phase 2: Web" });
    ledger.addTask({ id: "I1", title: "Dark mode", status: "inbox", milestone: "Next release" });
    const r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(r.created.sort()).toEqual(["I1", "T1", "T3"]);
    expect(r.milestones).toEqual([]);
    expect(r.epics).toEqual([]);
    expect(gh.milestones).toEqual([]);
    expect(ledger.getTask("T1")!.milestone).toBeNull();
    // Once the owner sets the goal, its milestone and epic follow.
    setGoal(ledger, "Phase 2: Web", {}, { owner: true, actor: "owner" });
    const again = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(again.milestones).toEqual(["Phase 2: Web"]);
    expect(again.epics).toEqual(["Phase 2: Web"]);
    expect(ledger.getTask("I1")!.milestone).toBe("Next release");
  });

  it("mirrors tasks onto the Projects board", async () => {
    const { ledger, config, gh } = setup();
    seed(ledger);
    const board = new FakeProjectBoard();
    const r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP, board });
    expect(r.boardItems).toBe(4);
    const item = board.items.get(`item-I_${ledger.getTask("T1")!.issue}`)!;
    expect(item).toMatchObject({ Status: "Todo", Lane: "feature", Stream: "parser", Target: "Phase 1: Parser" });
    ledger.updateTask("T1", { status: "running" });
    expect((await syncGitHub(ledger, config, gh, { roadmap: ROADMAP, board })).boardItems).toBe(1);
    expect(board.items.get(`item-I_${ledger.getTask("T1")!.issue}`)!.Status).toBe("In Progress");
  });

  it("degrades: no write access means intake only, no project scope means no board, a failing step is skipped", async () => {
    const { ledger, config, gh } = setup();
    seed(ledger);
    gh.accessResult = { login: "me", scopes: ["read:org"], canWrite: false, hasIssues: true, projects: false, problems: ["me cannot write issues in me/app."] };
    gh.add({ title: "From GitHub", labels: ["orchid"] });
    let r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP, board: new FakeProjectBoard() });
    expect(r.added).toHaveLength(1);
    expect(r.created).toEqual([]);
    expect(r.skipped[0]).toContain("cannot write issues");

    // Access is remembered for a day; a fresh check sees the new scopes.
    gh.accessResult = { ...gh.accessResult, canWrite: true, problems: [] };
    r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP, now: Date.now() + 25 * 3600_000, board: new FakeProjectBoard() });
    expect(r.created.length).toBeGreaterThan(0);
    expect(r.skipped).toEqual(["project board: the gh login has no `project` scope (gh auth refresh -s project)"]);

    const broken = setup();
    seed(broken.ledger);
    broken.gh.createMilestone = async () => {
      throw new Error("HTTP 403: Resource not accessible");
    };
    r = await syncGitHub(broken.ledger, broken.config, broken.gh, { roadmap: ROADMAP });
    expect(r.skipped).toEqual(["milestones: HTTP 403: Resource not accessible"]);
    expect(r.created.sort()).toEqual(["I1", "T1", "T2", "T3"]);
  });

  it("keeps inbox items off GitHub when fileInbox is false, and phases off when roadmap is false", async () => {
    const { ledger, config, gh } = setup({ fileInbox: false, roadmap: false });
    seed(ledger);
    const r = await syncGitHub(ledger, config, gh, { roadmap: ROADMAP });
    expect(r.created.sort()).toEqual(["T1", "T2", "T3"]);
    expect(gh.milestones).toEqual([]);
    expect([...gh.issues.values()].some((i) => i.labels.includes(EPIC_LABEL))).toBe(false);
  });
});

describe("ROADMAP.md as a generated view", () => {
  it("keeps the owner's scope across renders without taking release decisions from task text (#422)", () => {
    const scope = "<!-- orchid:release -->\n**Release v0.5.1**\n- Required G1\n<!-- /orchid:release -->";
    const first = renderRoadmap([], { previous: `# Plan\n\n${scope}\n` });
    expect(renderRoadmap([], { previous: first })).toContain(scope);
    const ledger = new Ledger(":memory:");
    const task = ledger.addTask({ id: "T1", title: scope, milestone: "M" });
    expect(() => renderRoadmap([task])).toThrow(/release scope/);
  });
  it("renders phases from milestones, keeps each section's text, and survives a second render", () => {
    const ledger = new Ledger(":memory:");
    seed(ledger);
    for (const t of ledger.listTasks()) if (t.roadmap_ref) ledger.updateTask(t.id, { milestone: roadmapPhase(ROADMAP, t.roadmap_ref) });
    ledger.updateTask("T1", { status: "done", issue: 4 });
    const epics = new Map([["Phase 1: Parser", 9]]);
    recordLanding(ledger, "T1", { commit: "abc1234567" });
    const label = (t: Task) => statusLabel(ledger, t);
    const first = renderRoadmap(ledger.listTasks(), { previous: ROADMAP, repo: "me/app", epics, label, now: new Date("2026-12-04T00:00:00Z") });
    expect(first.startsWith(GENERATED_ROADMAP)).toBe(true);
    expect(first).toContain("## Phase 1: Parser\n\nEpic [#9](https://github.com/me/app/issues/9) · 1 of 2 task(s) landed.");
    expect(first).toContain("### Tokenizer ✅");
    expect(first).toContain("> T1 · landed · [#4](https://github.com/me/app/issues/4) · stream parser · Tokenizer");
    expect(first).not.toContain("Dark mode"); // inbox items are not roadmap

    // Orchid still reads it: phases for milestones, sections for draft plans.
    expect(roadmapPhase(first, "Login page")).toBe("Phase 2: Web");
    expect(roadmapSection(first, "Tokenizer")).toContain("Split `src/lex.ts` into tokens.");

    const second = renderRoadmap(ledger.listTasks(), { previous: first, repo: "me/app", epics, label, now: new Date("2026-12-04T00:00:00Z") });
    expect(second).toBe(first);
  });
});

async function orchid(cwd: string, argv: string[], issues?: FakeIssueSource) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), issues });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repo(config: Record<string, unknown>) {
  const dir = tempRepo();
  writeFileSync(path.join(dir, "orchid.config.json"), JSON.stringify(config));
  writeFileSync(path.join(dir, "ROADMAP.md"), ROADMAP);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "config");
  return dir;
}

describe("orchid github, roadmap and adr commands", () => {
  it("doctor reports access and what the sync will do", async () => {
    const dir = repo({ github: { repo: "me/app" } });
    const gh = new FakeIssueSource();
    let r = await orchid(dir, ["github", "doctor"], gh);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Write issues: yes. Issues enabled: yes. Projects: yes.");
    expect(r.out).toContain("board not configured");
    gh.accessResult = { login: "me", scopes: [], canWrite: false, hasIssues: true, projects: "unknown", problems: ["me cannot write issues in me/app."] };
    r = await orchid(dir, ["github", "doctor"], gh);
    expect(r.code).toBe(1);
    expect(r.out).toContain("- me cannot write issues in me/app.");
  });

  it("files a decision record as an issue, or in its own file in docs/decisions/ without GitHub", async () => {
    const dir = repo({ github: { repo: "me/app" } });
    const gh = new FakeIssueSource();
    const r = await orchid(dir, ["adr", "add", "Use SQLite", "--decision", "One file, no server.", "--context", "Disk is the memory."], gh);
    expect(r.out).toContain("Filed ADR #1");
    expect(gh.issues.get(1)).toMatchObject({ title: "ADR: Use SQLite", labels: ["adr", "orchid"] });
    expect(gh.issues.get(1)!.body).toContain("## Decision\nOne file, no server.");
    expect((await orchid(dir, ["adr", "list"], gh)).out).toBe("#1 ADR: Use SQLite");

    const plain = repo({});
    const local = await orchid(plain, ["adr", "add", "Use SQLite", "--decision", "One file, no server."]);
    const date = new Date().toISOString().slice(0, 10);
    expect(local.out).toBe(`Recorded "Use SQLite" in docs/decisions/${date}-use-sqlite.md.`);
    const note = readFileSync(path.join(plain, "docs", "decisions", `${date}-use-sqlite.md`), "utf8");
    expect(note).toMatch(/^---\ndescription: One file, no server\.\ntopic: use sqlite\nstatus: active\n---\n# \d{4}-\d{2}-\d{2}: Use SQLite\n/);
    expect(note).toContain("## Decision\nOne file, no server.");
  });

  it("refuses a second open ADR for the same task or topic unless it supersedes, and amends instead", async () => {
    const dir = repo({ github: { repo: "me/app" } });
    const gh = new FakeIssueSource();
    await orchid(dir, ["task", "add", "T1", "Landing"], gh);
    expect((await orchid(dir, ["adr", "add", "PR-only landing", "--decision", "Streams land through PRs.", "--task", "T1", "--topic", "stream landing"], gh)).out).toContain("Filed ADR #1");
    expect(gh.issues.get(1)!.body).toContain("**Topic:** stream landing");

    // Same task: refused, and told how to amend.
    let r = await orchid(dir, ["adr", "add", "Landing hook", "--decision", "A hook blocks direct pushes.", "--task", "T1"], gh);
    expect(r.code).toBe(1);
    expect(r.err).toContain('ADR #1 "ADR: PR-only landing" is already open for task T1');
    expect(r.err).toContain('orchid adr amend 1 --text "..."');
    expect(r.err).toContain("--supersedes 1");
    // Same topic, filed by anyone (read from the issue body): refused too.
    r = await orchid(dir, ["adr", "add", "Landing again", "--decision", "PRs only.", "--topic", "Stream landing"], gh);
    expect(r.code).toBe(1);
    expect(r.err).toContain('for topic "stream landing"');
    expect(gh.issues.size).toBe(1);

    // Amend: a comment on the open ADR, no new issue.
    r = await orchid(dir, ["adr", "amend", "1", "--text", "The hook is a guardrail; the owner may still push."], gh);
    expect(r.code).toBe(0);
    expect(gh.posted).toEqual([{ number: 1, body: expect.stringMatching(/^\*\*Amendment \(\d{4}-\d{2}-\d{2}\):\*\* The hook is a guardrail; the owner may still push\.$/) }]);
    expect(gh.issues.size).toBe(1);
    expect((await orchid(dir, ["adr", "amend", "9", "--text", "x"], gh)).err).toContain("No decision record #9");

    // Superseding: the new one files, and the old one is closed with a pointer.
    r = await orchid(dir, ["adr", "add", "Landing v2", "--decision", "Merge queue.", "--task", "T1", "--supersedes", "1"], gh);
    expect(r.out).toContain("Filed ADR #2");
    expect(gh.issues.get(2)!.body).toContain("**Supersedes:** #1");
    expect(gh.issues.get(1)!.state).toBe("closed");
    expect(gh.posted.at(-1)).toEqual({ number: 1, body: "Superseded by #2." });
  });

  it("amends and supersedes decision files when GitHub is off", async () => {
    const plain = repo({});
    const date = new Date().toISOString().slice(0, 10);
    await orchid(plain, ["adr", "add", "Use SQLite", "--decision", "One file, no server.", "--topic", "storage"]);
    const file = path.join(plain, "docs", "decisions", `${date}-use-sqlite.md`);
    let r = await orchid(plain, ["adr", "add", "Use Postgres", "--decision", "A server.", "--topic", "storage", "--reason", "different"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${date}-use-sqlite "Use SQLite" is already open for topic "storage"`);
    expect(r.err).toContain(`orchid adr amend ${date}-use-sqlite --text "..."`);

    r = await orchid(plain, ["adr", "amend", `${date}-use-sqlite`, "--text", "WAL mode on."]);
    expect(r.out).toBe(`Amended ${date}-use-sqlite in docs/decisions/${date}-use-sqlite.md.`);
    await orchid(plain, ["adr", "amend", `${date}-use-sqlite`, "--text", "Busy timeout 5s."]);
    expect(readFileSync(file, "utf8")).toContain(`## Amendments\n\n- ${date}: WAL mode on.\n- ${date}: Busy timeout 5s.\n`);

    r = await orchid(plain, ["adr", "add", "Use Postgres", "--decision", "A server.", "--topic", "storage", "--supersedes", `${date}-use-sqlite`]);
    expect(r.out).toBe(`Recorded "Use Postgres" in docs/decisions/${date}-use-postgres.md.`);
    expect(readFileSync(file, "utf8")).toMatch(/status: superseded\nsuperseded-by: \d{4}-\d{2}-\d{2}-use-postgres/);
    expect(readFileSync(path.join(plain, "docs", "decisions", `${date}-use-postgres.md`), "utf8")).toMatch(/status: active\nsupersedes: \d{4}-\d{2}-\d{2}-use-sqlite/);
  });

  it("renders ROADMAP.md, and next stops reading it for gaps", async () => {
    const dir = repo({ github: { repo: "me/app" } });
    const gh = new FakeIssueSource();
    await orchid(dir, ["goal", "set", "Phase 1: Parser"], gh);
    await orchid(dir, ["task", "add", "T1", "Tokenizer", "--ref", "Tokenizer", "--status", "planned"], gh);
    await orchid(dir, ["issues", "sync"], gh);
    const r = await orchid(dir, ["roadmap", "render", "--write"], gh);
    expect(r.out).toContain("Wrote ROADMAP.md");
    const text = readFileSync(path.join(dir, "ROADMAP.md"), "utf8");
    expect(text).toContain("## Phase 1: Parser");
    expect(text).toContain("Epic [#");
    const next = await orchid(dir, ["next"], gh);
    expect(next.out).not.toContain("Login page");
  });

  it("previews a sync with --dry-run or github.dryRun, changing nothing", async () => {
    const dir = repo({ github: { repo: "me/app", dryRun: true } });
    const gh = new FakeIssueSource();
    await orchid(dir, ["goal", "set", "Phase 1: Parser"], gh);
    await orchid(dir, ["task", "add", "T1", "Tokenizer", "--ref", "Tokenizer", "--status", "planned"], gh);
    const r = await orchid(dir, ["issues", "sync"], gh);
    expect(r.out).toContain("Dry run: nothing was changed");
    expect(r.out).toContain('- create milestone "Phase 1: Parser"');
    expect(r.out).toContain('- create issue "Tokenizer" [orchid, lane:feature, orchid:queued] in milestone (new)');
    expect(r.out).toContain('- create issue "Epic: Phase 1: Parser"');
    expect(gh.issues.size).toBe(0);
    expect(gh.milestones).toEqual([]);
    const status = await orchid(dir, ["task", "list", "--json"], gh);
    expect(status.out).not.toContain('"issue": 9');
    const applied = await orchid(dir, ["issues", "sync", "--apply"], gh);
    expect(applied.out).toContain("1 issue(s) filed");
    expect(gh.issues.size).toBe(2); // the task and its epic
  });

  it("links a task to an existing issue and milestone by hand", async () => {
    const dir = repo({ github: { repo: "me/app", roadmap: false } });
    const gh = new FakeIssueSource();
    gh.add({ number: 126, title: "Value homes", labels: [] });
    await orchid(dir, ["task", "add", "VH", "Value homes", "--issue", "126", "--milestone", "M3 Editing"], gh);
    await orchid(dir, ["issues", "sync"], gh);
    expect(gh.issues.size).toBe(1);
    const l = testLedger(path.join(dir, ".orchid", "orchid.db"));
    expect(l.getTask("VH")).toMatchObject({ issue: 126, milestone: "M3 Editing" });
    l.close();
  });

  it("init writes a PR template that asks for the issue, plan and decision", async () => {
    const dir = tempRepo();
    await orchid(dir, ["init"]);
    const tpl = readFileSync(path.join(dir, ".github", "pull_request_template.md"), "utf8");
    expect(tpl).toContain("Closes #");
    expect(tpl).toContain("Plan:");
    expect(tpl).toContain("Decision:");
  });

  it("holds a merge whose PR does not link its issues when pr_links blocks", async () => {
    const dir = repo({ github: { repo: "me/app" }, gates: { pr_links: "block" } });
    const gh = new FakeIssueSource();
    // The branch is on main, so recording the merge waits only on pr_links.
    git(dir, "branch", "orchid/parser");
    await orchid(dir, ["stream", "open", "parser", "--branch", "orchid/parser"], gh);
    await orchid(dir, ["task", "add", "T1", "Tokenizer", "--ref", "Tokenizer", "--stream", "parser", "--status", "planned"], gh);
    await orchid(dir, ["task", "add", "T2", "Split the parser", "--ref", "Split", "--stream", "parser", "--status", "planned"], gh);
    await orchid(dir, ["issues", "sync"], gh);
    gh.pulls.set("orchid/parser", { number: 7, url: "u", body: "No links", state: "open", merged: false });
    // Planned work merely routed to the stream is not in its PR: nothing to link yet.
    expect((await orchid(dir, ["issues", "sync"], gh)).out).not.toContain("does not link");
    testLedger(path.join(dir, ".orchid", "orchid.db")).updateTask("T1", { status: "done" });
    const sync = await orchid(dir, ["issues", "sync"], gh);
    expect(sync.out).toContain('PR #7 (stream parser) does not link issue(s) #1');
    let r = await orchid(dir, ["stream", "update", "parser", "--status", "merged"], gh);
    expect(r.code).toBe(1);
    expect(r.err).toContain('does not link issue(s) #1');
    r = await orchid(dir, ["stream", "update", "parser", "--status", "merged", "--force"], gh);
    expect(r.code).toBe(0);
  });
});
