import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actorRuns, enterIdle, HOURS, idleState, isIdle, leaveIdle, maintenanceWork, ROADMAP_DONE, workerStartRefusal, workingHours } from "../../src/actors/index.js";
import { hoursConfig } from "../../src/actors/hours.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { FakeIssueSource, GhIssueSource } from "../../src/github/issues.js";
import { makeForge } from "../../src/forge/forge.js";
import { checkRoadmapDone, type IssueLookup } from "../../src/streams/roadmap-done.js";
import { applyIntent, askIntent, foundInRepo } from "../../src/direction/intent.js";
import { bindReviewer, checking, finishBlindReview } from "../../src/streams/blind-review.js";
import { afterMerged } from "../../src/streams/merge.js";
import { bindChecker, isCheckerFor, recordReproduction, recordVerification } from "../../src/streams/verify.js";
import { spawnProblem } from "../../src/supervisor/spawn.js";
import { nextWork } from "../../src/streams/next.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempDir, tempRepo, testProject, testEnv } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";
const AGENT = { ORCHID_ROLE: "orchestrator" };

async function orchid(cwd: string, env: NodeJS.ProcessEnv, issues: FakeIssueSource | undefined, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, issues, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A project whose one ROADMAP task (T1, issue #5) is done, with a roadmap file that marks it done. */
function doneProject(issueState: "open" | "closed" = "closed") {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Phase 1 ✅\n\nThe parser.\n");
  const project = testProject(repo);
  project.ledger.addTask({ id: "T1", title: "Parser", milestone: "Phase 1", issue: 5, status: "done" });
  const issues = new FakeIssueSource();
  issues.add({ number: 5, title: "Parser", state: issueState });
  const lookup: IssueLookup = (n) => issues.get(n);
  // check() asks the fake forge; check(other) asks another lookup, or none.
  const check = (...l: [IssueLookup | undefined] | []) => checkRoadmapDone(project.ledger, DEFAULT_CONFIG, project.paths.dir, repo, l.length ? l[0] : lookup);
  return { repo, project, ledger: project.ledger, issues, check };
}

/** A verifier's reproduction for `id`: Maintenance lets through only reproduced bugs (#415). */
function reproduce(ledger: ReturnType<typeof testProject>["ledger"], id: string) {
  recordReproduction(ledger, ledger.getTask(id)!, { command: "npm test", output: "the crash", actor: "verifier" }, { id: "owner", kind: "owner" });
}

describe("Idle when the roadmap is done (#130)", () => {
  it("a roadmap whose tasks are all done enters Idle as roadmap done, once", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Phase 1 ✅\n\nThe parser.\n");
    const project = testProject(repo);
    // No issue number: the ledger says it is done, and no forge is needed.
    project.ledger.addTask({ id: "T1", title: "Parser", milestone: "Phase 1", status: "done" });
    const check = () => checkRoadmapDone(project.ledger, DEFAULT_CONFIG, project.paths.dir, repo, undefined);
    expect(await check()).toEqual({ changed: "entered" });
    expect(idleState(project.ledger)?.by).toBe(ROADMAP_DONE);
    expect(await check()).toEqual({});
    expect(project.ledger.listEvents({ kind: "idle.entered" })).toHaveLength(1);
  });

  it("no roadmap, or a roadmap with no task, is nothing planned, not done", async () => {
    const fresh = tempRepo();
    const p1 = testProject(fresh);
    expect(await checkRoadmapDone(p1.ledger, DEFAULT_CONFIG, p1.paths.dir, fresh, undefined)).toEqual({});
    expect(isIdle(p1.ledger)).toBe(false);

    const empty = tempRepo();
    writeFileSync(path.join(empty, "ROADMAP.md"), "# Roadmap\n");
    const p2 = testProject(empty);
    p2.ledger.addTask({ id: "X", title: "Owner chore", status: "done" });
    expect(await checkRoadmapDone(p2.ledger, DEFAULT_CONFIG, p2.paths.dir, empty, undefined)).toEqual({});
    expect(isIdle(p2.ledger)).toBe(false);
  });

  it("enters only once the forge confirms every ROADMAP task's issue is closed", async () => {
    const open = doneProject("open");
    expect(await open.check()).toEqual({});
    expect(isIdle(open.ledger)).toBe(false);
    open.issues.issues.get(5)!.state = "closed";
    expect(await open.check()).toEqual({ changed: "entered" });
  });

  it("does not enter while a stream or task is open", async () => {
    const t = doneProject();
    t.ledger.addTask({ id: "T2", title: "Lexer", milestone: "Phase 1", status: "planned" });
    expect(await t.check()).toEqual({});
    expect(isIdle(t.ledger)).toBe(false);
  });

  it("does not enter when the forge can't be reached, and says so once", async () => {
    const t = doneProject();
    const down: IssueLookup = async () => {
      throw new Error("gh: could not connect to api.github.com\nmore");
    };
    const first = await t.check(down);
    expect(first.changed).toBeUndefined();
    expect(first.say).toBe("The roadmap looks done, but Orchid could not confirm every ROADMAP task's issue is closed (gh: could not connect to api.github.com), so it keeps working as usual.");
    expect(await t.check(down)).toEqual({});
    expect(await t.check(undefined)).toEqual({});
    expect(isIdle(t.ledger)).toBe(false);
    // Reachable again: it enters.
    expect(await t.check()).toEqual({ changed: "entered" });
  });

  it("tells a forge it can't reach from an issue that does not exist, on every forge", async () => {
    const down = Object.assign(new Error("Command failed: glab api\nerror connecting to gitlab.example.com: connection refused"), { stderr: "error connecting: connection refused" });
    const gone = Object.assign(new Error("Command failed: tea api\n404 Not Found"), { stderr: "404 Not Found" });
    for (const kind of ["gitlab", "gitea"] as const) {
      const failing = makeForge(kind, "o/r", undefined, {}, async () => {
        throw down;
      }).issues();
      await expect(failing.get(5, { strict: true })).rejects.toThrow(/connection refused/);
      expect(await failing.get(5)).toBeUndefined();
      const missing = makeForge(kind, "o/r", undefined, {}, async () => {
        throw gone;
      }).issues();
      expect(await missing.get(5, { strict: true })).toBeUndefined();
    }
  });

  // Windows runs no `#!` script as a program, so the gh stand-in runs elsewhere only.
  it.skipIf(process.platform === "win32")("tells gh's failure to reach the forge from an issue that does not exist", async () => {
    // gh: a stand-in binary that fails as gh does.
    const bin = path.join(tempDir(), "gh");
    writeFileSync(bin, "#!/bin/sh\necho 'error connecting to api.github.com' >&2\nexit 1\n");
    chmodSync(bin, 0o755);
    const gh = new GhIssueSource("o/r", bin);
    await expect(gh.get(5, { strict: true })).rejects.toThrow(/error connecting to api.github.com/);
    const bin404 = path.join(tempDir(), "gh");
    writeFileSync(bin404, "#!/bin/sh\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n");
    chmodSync(bin404, 0o755);
    expect(await new GhIssueSource("o/r", bin404).get(5, { strict: true })).toBeUndefined();

    // Through the check: the real class's failure is said once, and never counts as closed.
    const t = doneProject();
    const first = await t.check((n) => gh.get(n, { strict: true }));
    expect(first.say).toMatch(/could not confirm every ROADMAP task's issue is closed \(Command failed: .*gh api/);
    expect(await t.check((n) => gh.get(n, { strict: true }))).toEqual({});
    expect(isIdle(t.ledger)).toBe(false);
  });

  it("with no forge set up, a ROADMAP task with an issue can't be confirmed", async () => {
    const t = doneProject();
    expect((await t.check(undefined)).say).toMatch(/no forge is set up for this project/);
    expect(isIdle(t.ledger)).toBe(false);
  });

  it("a bug report still becomes a fix", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "BUG-1", title: "Crash on empty input", lane: "fix", status: "ready" });
    reproduce(t.ledger, "BUG-1");
    const next = nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo);
    expect(next).toMatchObject({ action: "open", lane: "fix", task: { id: "BUG-1" } });
    const opened = await orchid(t.repo, AGENT, undefined, "stream", "open", "crash", "--lane", "fix", "--task", "BUG-1");
    expect(opened.err).not.toMatch(/Refused/);
    expect(opened.code).toBe(0);
    // A planned fix is offered for planning (its reproduction first).
    t.ledger.addTask({ id: "BUG-2", title: "Wrong total", lane: "fix", status: "planned" });
    expect(isIdle(t.ledger)).toBe(true);
    // Open PRs still land; upkeep for its own sake waits.
    expect(actorRuns(t.ledger, DEFAULT_CONFIG, "autoLand")).toBe(true);
    expect(actorRuns(t.ledger, DEFAULT_CONFIG, "healthSweep")).toBe(false);
  });

  it("a feature task is refused with a plain reason", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "F1", title: "Dark mode", status: "ready" });
    const next = nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo);
    expect(next.action).toBe("wait");
    expect(next.action === "wait" && next.reason).toMatch(/^Orchid is in Maintenance: the roadmap is done, so only reproduced bug and security fixes start \(1 other task\(s\) wait\)\./);
    const opened = await orchid(t.repo, AGENT, undefined, "stream", "open", "dark", "--task", "F1");
    expect(opened.code).toBe(1);
    expect(opened.err).toMatch(/^Refused: Orchid is in Maintenance \(the roadmap is done\), so opening stream dark waits\. Only reproduced bug and security fixes run/);
    const start = await orchid(t.repo, AGENT, undefined, "task", "update", "F1", "--status", "running");
    expect(start.code).toBe(1);
    expect(start.err).toMatch(/starting F1 waits/);
  });

  it("a fix stream is decided by its tasks: --lane fix or a mixed list does not open a feature", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "F1", title: "Dark mode", status: "ready" });
    t.ledger.addTask({ id: "BUG-1", title: "Crash", lane: "fix", status: "ready" });
    reproduce(t.ledger, "BUG-1");
    const laneOnly = await orchid(t.repo, AGENT, undefined, "stream", "open", "dark", "--lane", "fix", "--task", "F1");
    expect(laneOnly.code).toBe(1);
    // The lane is F1's own, so --lane fix is refused before anything else (#315).
    expect(laneOnly.err).toMatch(/Refused: --lane fix does not match the lane of F1, which is feature/);
    const noTask = await orchid(t.repo, AGENT, undefined, "stream", "open", "empty", "--lane", "fix");
    expect(noTask.code).toBe(1);
    const mixed = await orchid(t.repo, AGENT, undefined, "stream", "open", "both", "--lane", "fix", "--task", "BUG-1,F1");
    expect(mixed.code).toBe(1);
    expect(mixed.err).toMatch(/Refused: BUG-1 \(fix\) and F1 \(feature\) are in different lanes/);
    const worker = await orchid(t.repo, AGENT, undefined, "agent", "register", "--role", "worker", "--task", "F1");
    expect(worker.code).toBe(1);
    expect(worker.err).toMatch(/starting a worker waits/);
    const fixWorker = await orchid(t.repo, AGENT, undefined, "agent", "register", "--role", "worker", "--task", "BUG-1");
    expect(fixWorker.err).not.toMatch(/Refused/);
  });

  it("a task the owner adds resumes work", async () => {
    const t = doneProject();
    await t.check();
    expect((await orchid(t.repo, {}, undefined, "task", "add", "F2", "Export to CSV")).code).toBe(0);
    expect(await t.check()).toEqual({ changed: "left" });
    expect(t.ledger.listEvents({ kind: "idle.left" }).at(-1)!.payload).toMatchObject({ by: "a new task (F2)" });
  });

  it("a new ROADMAP task resumes work; the owner's resume does not re-enter for the same roadmap", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "T2", title: "Formatter", milestone: "Phase 2", issue: 6, status: "ready" });
    expect(await t.check()).toEqual({ changed: "left" });
    expect(isIdle(t.ledger)).toBe(false);
    expect(t.ledger.listEvents({ kind: "idle.left" }).at(-1)!.payload).toMatchObject({ by: "a new ROADMAP task (T2)" });

    // The owner resumes a roadmap-done Idle: the same roadmap does not put it back.
    const u = doneProject();
    await u.check();
    leaveIdle(u.ledger, "owner");
    expect(await u.check()).toEqual({});
    expect(isIdle(u.ledger)).toBe(false);
  });

  it("a fix filed under a milestone does not end it", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "BUG-3", title: "Leak", lane: "fix", milestone: "Next release", status: "ready" });
    expect(await t.check()).toEqual({});
    expect(isIdle(t.ledger)).toBe(true);
  });

  it("an agent's `orchid next` only reads: it turns Idle neither on nor off (#608)", async () => {
    const t = doneProject();
    expect((await orchid(t.repo, AGENT, t.issues, "next")).out).toMatch(/Every task is done\. The roadmap may be done\./);
    expect(isIdle(t.ledger)).toBe(false);
    await t.check();
    expect((await orchid(t.repo, AGENT, t.issues, "next")).out).toMatch(/Orchid is in Maintenance: the roadmap is done, so only reproduced bug and security fixes start/);
    t.ledger.addTask({ id: "T2", title: "Lexer", milestone: "Phase 2", status: "ready" });
    await orchid(t.repo, AGENT, t.issues, "next");
    expect(idleState(t.ledger)?.by).toBe(ROADMAP_DONE);
    expect(await t.check()).toEqual({ changed: "left" });
  });

  it("waits until what landed is reviewed and verified, and lets its checkers start in Maintenance (#608)", async () => {
    const t = doneProject();
    t.ledger.addStream({ id: "parser", lane: "feature", owned_paths: [], branch: "feat/parser" });
    t.ledger.addTask({ id: "T2", title: "Lexer", milestone: "Phase 1", status: "done", stream_id: "parser" });
    t.ledger.updateStream("parser", { status: "merged" });
    afterMerged(t.ledger, "parser", t.repo);
    expect(await t.check()).toEqual({});
    finishBlindReview(t.ledger, "parser", "owner");
    expect(await t.check(), "T2 is not verified").toEqual({});
    recordVerification(t.ledger, t.ledger.getTask("T2")!, { commit: "abc", proof: "npm test => passed", points: [{ text: "Lexer", ok: true, evidence: "ran" }], actor: "owner" }, { id: "owner", kind: "owner" });
    expect(await t.check()).toEqual({ changed: "entered" });
    // Work that lands after that is checked too, though it is a feature's; new work on it still waits.
    for (const id of ["v1", "r1"]) t.ledger.registerAgent({ id, role: "worker", kind: "reviewer", task_id: "T2", worktree_path: `/places/${id}` });
    bindChecker(t.ledger, "v1", "T2", "verify");
    bindReviewer(t.ledger, "r1", "parser");
    t.ledger.setSetting("work.verified:T2", "");
    t.ledger.setSetting("review.blind:parser", JSON.stringify({ stream: "parser", status: "pending", findings: [] }));
    expect(workerStartRefusal(t.ledger, "T2", DEFAULT_CONFIG, checking(t.ledger, "v1", "T2"))).toBeUndefined();
    expect(workerStartRefusal(t.ledger, "T2", DEFAULT_CONFIG, checking(t.ledger, "r1", "T2"))).toBeUndefined();
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "T2" });
    expect(workerStartRefusal(t.ledger, "T2", DEFAULT_CONFIG, checking(t.ledger, "w1", "T2"))).toMatch(/Orchid is in Maintenance/);
    t.ledger.addTask({ id: "F9", title: "Themes", status: "ready" });
    t.ledger.registerAgent({ id: "v9", role: "worker", kind: "reviewer", task_id: "F9", worktree_path: "/places/v9" });
    bindChecker(t.ledger, "v9", "F9", "verify");
    expect(workerStartRefusal(t.ledger, "F9", DEFAULT_CONFIG, checking(t.ledger, "v9", "F9")), "a verifier of work not landed").toMatch(/Orchid is in Maintenance/);
  });

  it("never flaps: what lets Maintenance start never ends it on the next check, nor posts a second notice (#621)", async () => {
    // The owner answered what the next release should do, and it is applied; no goal or piece was drafted from it.
    const t = doneProject();
    const asked = askIntent(t.ledger, "proj", foundInRepo(t.repo)).asked.find((x) => x.subject === "intent:release")!;
    t.ledger.answerQuestion(asked.id, "A hello CLI", { kind: "owner", id: "owner" });
    applyIntent(t.ledger, path.join(t.repo, "ROADMAP.md"), { kind: "owner", id: "owner" }, "approvals");
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) seen.push((await t.check()).changed);
    // Nothing was planned from the answer yet: it is planned first, and nothing alternates.
    expect(seen).toEqual([undefined, undefined, undefined, undefined]);
    t.ledger.addTask({ id: "HELLO", title: "A hello CLI", milestone: "Phase 1", status: "done" });
    expect((await t.check()).changed).toBe("entered");
    expect(t.ledger.listEvents({ kind: "idle.entered" })).toHaveLength(1);
  });

  it("a release answer given during Maintenance leaves once and is planned before it settles again: one notice per change", async () => {
    const t = doneProject();
    const asked = askIntent(t.ledger, "proj", foundInRepo(t.repo)).asked.find((x) => x.subject === "intent:release")!;
    expect((await t.check()).changed).toBe("entered");
    t.ledger.answerQuestion(asked.id, "A hello CLI", { kind: "owner", id: "owner" });
    expect((await t.check()).changed).toBe("left");
    applyIntent(t.ledger, path.join(t.repo, "ROADMAP.md"), { kind: "owner", id: "owner" }, "approvals");
    expect((await t.check()).changed, "the answer is planned first, not parked").toBeUndefined();
    expect(t.ledger.listEvents({ kind: "idle.entered" })).toHaveLength(1);
  });

  it("posts one Discord notice with a Resume button", async () => {
    const t = doneProject();
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER, project: t.project, pollMs: 0 });
    await bot.start();
    await t.check();
    await t.check();
    await bot.sync();
    await bot.sync();
    const notices = client.inChannel("alerts").filter((m) => m.content.includes("**Maintenance**"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toMatch(/the roadmap is done, and every ROADMAP task's issue is closed\. Reproduced bug and security fixes still run/);
    expect(notices[0]!.buttons?.map((b) => b.label)).toEqual(["Resume work"]);
    await bot.stop();
  });
});

describe("A worker's start when the roadmap is done, at orchid agent start and in the hook (#170)", () => {
  /** A roadmap-done project with a ready feature task F1 and fix task BUG-1, each with a queued worker. */
  async function setup() {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "F1", title: "Dark mode", status: "ready" });
    t.ledger.addTask({ id: "BUG-1", title: "Crash", lane: "fix", status: "ready" });
    reproduce(t.ledger, "BUG-1");
    t.ledger.registerAgent({ id: "wf", role: "worker", task_id: "F1" });
    t.ledger.registerAgent({ id: "wb", role: "worker", task_id: "BUG-1" });
    return t;
  }

  it("orchid agent start refuses a worker for a feature task and starts one for a fix task", async () => {
    const t = await setup();
    const started: string[] = [];
    const workers = { start: async (req: { agent: string; type: string }) => (started.push(req.agent), { agent: req.agent, type: req.type, session: "s", place: t.repo, sandbox: "sandboxed" as const, startedAt: "now" }) };
    const start = async (id: string) => {
      const err: string[] = [];
      const code = await runCli(["agent", "start", id, "--type", "orchid:implementer", "--prompt", "go"], { cwd: t.repo, env: { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "o" }, out: () => {}, err: (x) => err.push(x), workers });
      return { code, err: err.join("") };
    };
    const feature = await start("wf");
    expect(feature.code).toBe(1);
    expect(feature.err).toMatch(/Refused: Orchid is in Maintenance \(the roadmap is done\), so starting a worker waits\./);
    expect(await start("wb")).toEqual({ code: 0, err: "" });
    expect(started).toEqual(["wb"]);
    expect(t.ledger.getTask("BUG-1")!.status).toBe("running");
    expect(t.ledger.getTask("F1")!.status).toBe("ready");
    // An id that names no registered worker has no task to judge, so it waits too.
    expect((await start("nobody")).err).toMatch(/Orchid is in Maintenance \(the roadmap is done\), so starting a worker waits/);
  });

  it("the supervisor starts no worker as a subagent: a tagged spawn goes to orchid agent start", async () => {
    const t = await setup();
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project: t.project, config: DEFAULT_CONFIG, runner, idleCheckMs: 10, restartDelayMs: 5 });
    await supervisor.start();
    const ask = runner.current!.options.canUseTool!;
    const fix = await ask("Agent", { description: "Crash", prompt: "[orchid:wb] fix the crash" }, {});
    expect(fix.allow).toBe(false);
    expect((fix as { message: string }).message).toMatch(/agent start <id>/);
    await supervisor.stop();
  });

  it("the hook refuses a worker for a feature task and allows one for a fix task", async () => {
    const t = await setup();
    const hook = async (prompt: string) => {
      const out: string[] = [];
      await runCli(["hook", "pre-tool-use"], { cwd: t.repo, env: { ORCHID_ROLE: "orchestrator" }, out: (x) => out.push(x), err: () => {}, stdin: async () => JSON.stringify({ cwd: t.repo, session_id: "s1", tool_name: "Agent", tool_input: { description: "w", prompt } }) });
      const o = out.join("") ? JSON.parse(out.join("")).hookSpecificOutput : undefined;
      return { decision: o?.permissionDecision as string | undefined, reason: String(o?.permissionDecisionReason ?? "") };
    };
    const feature = await hook("[orchid:wf] build dark mode");
    expect(feature.decision).toBe("deny");
    expect(feature.reason).toMatch(/^Refused: Orchid is in Maintenance \(the roadmap is done\), so starting a worker waits\./);
    const fix = await hook("[orchid:wb] fix the crash");
    expect(fix.decision).not.toBe("deny");
    expect(t.ledger.getTask("BUG-1")!.status).toBe("running");
    expect(t.ledger.getTask("F1")!.status).toBe("ready");
  });
});

describe("Maintenance and working hours (#415)", () => {
  it("replaces the schedule's Idle on the real path: checkRoadmapDone judges through it", async () => {
    const t = doneProject();
    enterIdle(t.ledger, HOURS);
    expect(await t.check()).toEqual({ changed: "entered" });
    expect(idleState(t.ledger)?.by).toBe(ROADMAP_DONE);
    expect(t.ledger.listEvents({ kind: "idle.entered" }).at(-1)!.payload).toEqual({ by: ROADMAP_DONE, replaced: HOURS });
    // The start of working hours leaves Maintenance alone.
    const hours = { idle: { hours: hoursConfig(["daily 00:00-00:00"], "orchid.config.json")! }, timeZone: "UTC" };
    expect(workingHours(t.ledger, hours)).toBeUndefined();
    expect(idleState(t.ledger)?.by).toBe(ROADMAP_DONE);
  });

  it("the owner's critical security task with no issue gets its reproduction, then its fix; it never ends Maintenance", async () => {
    const t = doneProject();
    await t.check();
    expect((await orchid(t.repo, {}, undefined, "task", "add", "SEC-1", "Token leaks into the logs", "--severity", "critical")).code).toBe(0);
    const sec = t.ledger.getTask("SEC-1")!;
    expect(sec.issue).toBeNull();
    // Kept by Maintenance: queuing it does not end it.
    expect(await t.check()).toEqual({});
    expect(idleState(t.ledger)?.by).toBe(ROADMAP_DONE);
    // Step 1: a checking agent may start; the fix may not, unreproduced.
    expect(workerStartRefusal(t.ledger, "SEC-1", DEFAULT_CONFIG, true)).toBeUndefined();
    expect(workerStartRefusal(t.ledger, "SEC-1", DEFAULT_CONFIG, false)).toMatch(/Orchid is in Maintenance/);
    expect(maintenanceWork(t.ledger, sec)).toBe(false);
    // The checker records its proof, issue or not.
    const repro = await orchid(t.repo, {}, undefined, "task", "repro", "SEC-1", "--command", "grep token app.log", "--output", "the token in plain text");
    expect(repro.out).toBe("SEC-1: the problem reproduced with `grep token app.log`.");
    // Step 2: the fix runs.
    expect(workerStartRefusal(t.ledger, "SEC-1", DEFAULT_CONFIG, false)).toBeUndefined();
    expect(nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo)).toMatchObject({ action: "open", task: { id: "SEC-1" } });
  });

  it("an unreproduced fix-lane task still cannot start its fix, and a feature has nothing to reproduce", async () => {
    const t = doneProject();
    await t.check();
    t.ledger.addTask({ id: "FIX-9", title: "Fix the crash on save", lane: "fix", status: "ready" });
    expect(workerStartRefusal(t.ledger, "FIX-9", DEFAULT_CONFIG, false)).toMatch(/Orchid is in Maintenance/);
    expect(nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo).action).toBe("wait");
    t.ledger.addTask({ id: "F-9", title: "Dark mode", status: "inbox" });
    expect((await orchid(t.repo, {}, undefined, "task", "repro", "F-9", "--command", "x", "--output", "y")).err).toMatch(/is not a bug or security fix; there is nothing to reproduce/);
    expect(workerStartRefusal(t.ledger, "F-9", DEFAULT_CONFIG, true)).toMatch(/Orchid is in Maintenance/);
  });
});

// Who may check, and record the check, in Maintenance (#433): only what Orchid set decides it.
describe("Maintenance's checking agents are the ones Orchid registered (#415, #433)", () => {
  const ORCH = testEnv({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" });
  const asWorker = (session: string) => testEnv({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session });
  async function hook(cwd: string, input: Record<string, unknown>, name = "pre-tool-use", payload: Record<string, unknown> = { tool_name: "Task", tool_input: input }) {
    const out: string[] = [];
    await runCli(["hook", name], { cwd, env: ORCH, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s-orch", ...payload }) });
    const text = out.join("\n");
    return text ? (JSON.parse(text).hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string }) : undefined;
  }
  async function securityTask() {
    const t = doneProject();
    await t.check();
    git(t.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    t.ledger.addTask({ id: "SEC-1", title: "Token leaks into the logs", severity: "critical", status: "ready" });
    return t;
  }

  it("register --reproduce, the hook lets it start, it records the proof, then the implementer starts", async () => {
    const t = await securityTask();
    const reg = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--reproduce", "SEC-1", "--json");
    expect(reg.code, reg.err).toBe(0);
    const checker = JSON.parse(reg.out) as { id: string };
    // The orchestrator's spawn of it, tagged with its id: the hook lets it start.
    expect((await hook(t.repo, { description: `Reproduce SEC-1 [orchid:${checker.id}]`, prompt: "reproduce" }))?.permissionDecision).not.toBe("deny");
    // Its session comes from Claude Code's SubagentStart, never from the one that registered it.
    await hook(t.repo, {}, "subagent-start", { agent_id: "sub-r", agent_type: "orchid:verifier" });
    expect(t.ledger.getAgent(checker.id)?.session_id).toBe("sub-r");
    // The orchestrator cannot record the proof itself.
    const made = await orchid(t.repo, ORCH, undefined, "task", "repro", "SEC-1", "--command", "true", "--output", "made up");
    expect(made.code).toBe(1);
    expect(made.err).toMatch(/^orchid: Only you or a checking agent Orchid registered for SEC-1 .* orchestrator is not one\.$/);
    // The implementer still waits.
    expect((await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--task", "SEC-1")).err).toMatch(/Orchid is in Maintenance/);
    // The checker records it: registered for the task, it is not one who worked on it.
    const proof = await orchid(t.repo, asWorker("sub-r"), undefined, "task", "repro", "SEC-1", "--command", "grep token app.log", "--output", "the token in plain text");
    expect(proof.err).toBe("");
    expect(proof.out).toBe("SEC-1: the problem reproduced with `grep token app.log`.");
    const impl = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--task", "SEC-1");
    expect(impl.code, impl.err).toBe(0);
  });

  it("a forged --kind reviewer without --reproduce is refused, at register and at the hook", async () => {
    const t = await securityTask();
    const forged = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "SEC-1");
    expect(forged.code).toBe(1);
    expect(forged.err).toMatch(/Orchid is in Maintenance/);
    // A row written as a reviewer some other way is still no checking agent Orchid registered.
    t.ledger.registerAgent({ id: "fake", role: "worker", kind: "reviewer", task_id: "SEC-1", worktree_path: path.join(tempDir(), "repro-SEC-1") });
    const spawn = await hook(t.repo, { description: "Reproduce SEC-1 [orchid:fake]", prompt: "reproduce" });
    expect(spawn?.permissionDecision).toBe("deny");
    expect(spawn?.permissionDecisionReason).toMatch(/Orchid is in Maintenance/);
    // Nor may it record a proof.
    expect((await orchid(t.repo, asWorker("sub-fake"), undefined, "task", "repro", "SEC-1", "--command", "true", "--output", "x")).code).toBe(1);
  });

  it("a checking agent's binding ends when its row changes, and --reproduce cannot point at another task", async () => {
    const t = await securityTask();
    t.ledger.addTask({ id: "F-1", title: "Dark mode", status: "ready" });
    expect((await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--reproduce", "SEC-1", "--task", "F-1")).err).toMatch(/name different tasks/);
    const reg = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", "--reproduce", "SEC-1", "--json");
    const id = (JSON.parse(reg.out) as { id: string }).id;
    expect((await orchid(t.repo, ORCH, undefined, "agent", "update", id, "--task", "F-1")).err).toMatch(/stay as registered/);
    expect(isCheckerFor(t.ledger, id, "SEC-1")).toBe(true);
    // The orchestrator cannot record "does not reproduce" either.
    expect((await orchid(t.repo, ORCH, undefined, "task", "repro", "SEC-1", "--cant", "no steps")).err).toMatch(/Only you or a checking agent Orchid registered for SEC-1/);
    // agent start's gate: the checker starts, and leaves the task as it was (a checker never starts the task).
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, id, "test")).toBeUndefined();
    expect(t.ledger.getTask("SEC-1")).toMatchObject({ status: "ready", owner_agent: null });
    // Moved some other way, the row is no longer the one Orchid bound.
    t.ledger.updateAgent(id, { worktree_path: tempDir() });
    expect(isCheckerFor(t.ledger, id, "SEC-1")).toBe(false);
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, id, "test")).toMatch(/Orchid is in Maintenance/);
  });

  it("checkers are registered under the blind reviewers' rule: the orchestrator or the owner, and only the owner picks the session", async () => {
    const t = await securityTask();
    for (const check of ["--reproduce", "--verify"]) {
      // A worker never registers a checker, of its own work or any other.
      const byWorker = await orchid(t.repo, testEnv({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }), undefined, "agent", "register", "--role", "worker", check, "SEC-1");
      expect(byWorker.code).toBe(1);
      expect(byWorker.err).toMatch(/Only the owner or the orchestrator registers a checking agent/);
      // An agent does not pick a checker's session, another one's or its own.
      for (const session of ["sub-x", "s-orch"]) {
        const picked = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", check, "SEC-1", "--session", session);
        expect(picked.code).toBe(1);
        expect(picked.err).toMatch(/--session is for the owner/);
      }
      // The owner may.
      const owner = await orchid(t.repo, testEnv(), undefined, "agent", "register", "--role", "worker", check, "SEC-1", "--session", `sub-owner${check}`, "--json");
      expect(owner.code, owner.err).toBe(0);
      expect(JSON.parse(owner.out)).toMatchObject({ session_id: `sub-owner${check}`, task_id: "SEC-1", kind: "reviewer" });
      // The orchestrator's normal registration works.
      const normal = await orchid(t.repo, ORCH, undefined, "agent", "register", "--role", "worker", check, "SEC-1", "--json");
      expect(normal.code, normal.err).toBe(0);
      expect(isCheckerFor(t.ledger, (JSON.parse(normal.out) as { id: string }).id, "SEC-1")).toBe(true);
    }
  });

  it("throughHours sees through the schedule's Idle only: any other Idle still waits", async () => {
    const t = doneProject();
    t.ledger.addTask({ id: "F-2", title: "Dark mode", status: "ready" });
    for (const by of ["owner", "idle.after (v1.0.0)", HOURS]) {
      leaveIdle(t.ledger, "owner");
      enterIdle(t.ledger, by);
      const n = nextWork(t.ledger, DEFAULT_CONFIG, t.project.paths.dir, t.repo, { throughHours: true });
      expect(n.action, by).toBe(by === HOURS ? "open" : "wait");
    }
  });

  it("a forge issue labelled bug outside the fix lane is not Maintenance's work", () => {
    const t = doneProject();
    const task = t.ledger.addTask({ id: "GH-20", title: "Odd export", status: "ready", issue: 20, lane: "feature" });
    t.ledger.setSetting("github.labels:20", JSON.stringify(["bug"]));
    expect(maintenanceWork(t.ledger, task)).toBe(false);
    t.ledger.updateTask("GH-20", { lane: "fix" });
    expect(maintenanceWork(t.ledger, t.ledger.getTask("GH-20")!)).toBe(true);
  });
});
