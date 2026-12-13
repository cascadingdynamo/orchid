import { describe, expect, it } from "vitest";
import { OWNER as OWNER_ACTOR } from "../../src/authority/index.js";
import { enterIdle, HOURS, idleLiftText, idleRefusal, idleStatusText, isIdle, ROADMAP_DONE, roadmapDoneBrief } from "../../src/actors/index.js";
import { forgedAlert, hoursStuckText } from "../../src/daemon.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { nextWork } from "../../src/streams/next.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";

import { tempRepo, testProject } from "../helpers.js";
import { spawnProblem } from "../../src/supervisor/spawn.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";

async function orchid(cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const AGENT = { ORCHID_ROLE: "orchestrator" };

async function waitFor(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("Idle from the CLI", () => {
  it("is turned on and off by the owner only, and survives in the ledger", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, AGENT, "idle")).err).toMatch(/Only the owner/);
    expect((await orchid(repo, {}, "idle")).out).toMatch(/^Idle: no new development/);
    expect((await orchid(repo, AGENT, "idle", "status")).out).toMatch(/^Idle since .*, turned on by you: no new development starts\. `orchid idle off` turns it off\.$/);
    expect((await orchid(repo, AGENT, "idle", "off")).err).toMatch(/Only the owner/);
    expect((await orchid(repo, {}, "idle", "off")).out).toBe("Idle is off; development continues.");
    expect((await orchid(repo, {}, "idle", "status")).out).toBe("Not idle.");
  });

  it("refuses an agent's new streams, workers and task starts; files its tasks in the inbox; the owner still can", async () => {
    const repo = tempRepo();
    await orchid(repo, {}, "task", "add", "T1", "Parser");
    await orchid(repo, {}, "idle");

    const open = await orchid(repo, AGENT, "stream", "open", "parser", "--task", "T1");
    expect(open.code).toBe(1);
    expect(open.err).toMatch(/^Refused: Orchid is idle, so opening stream parser waits until the owner lifts Idle with `orchid idle off` \(or \/orchid resume on Discord\)\./);
    const worker = await orchid(repo, AGENT, "agent", "register", "--role", "worker", "--task", "T1");
    expect(worker.code).toBe(1);
    expect(worker.err).toMatch(/starting a worker waits/);
    const start = await orchid(repo, AGENT, "task", "update", "T1", "--status", "running");
    expect(start.code).toBe(1);
    expect(start.err).toMatch(/starting T1 waits/);
    // What the owner asks for while idle is kept for later, even roadmap work.
    await orchid(repo, AGENT, "task", "add", "T2", "Dark mode", "--ref", "Phase 2");
    expect((await orchid(repo, {}, "task", "show", "T2")).out).toMatch(/inbox/);
    expect((await orchid(repo, AGENT, "next")).out).toMatch(/Orchid is idle/);

    // The owner's own command is their decision.
    expect((await orchid(repo, {}, "stream", "open", "parser")).code).toBe(0);
    const p = testProject(repo);
    expect(p.ledger.listEvents({ kind: "idle.refused" })).toHaveLength(3);
  });

  it("lists the actors with their switch state and what Idle holds", async () => {
    const repo = tempRepo();
    await orchid(repo, {}, "idle");
    const out = (await orchid(repo, {}, "actors")).out.split("\n");
    expect(out.find((l) => l.startsWith("autoLand"))).toMatch(/held \(idle\)/);
    expect(out.find((l) => l.startsWith("githubSync"))).toMatch(/^githubSync\s+on /);
  });
});

describe("Idle in the supervisor", () => {
  function setup() {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 10, restartDelayMs: 5 });
    return { project, ledger: project.ledger, runner, supervisor };
  }

  it("refuses new workers itself, keeps the session, and tells the orchestrator once per change", async () => {
    const t = setup();
    await t.supervisor.start();
    const session = t.runner.current!;
    const ask = session.options.canUseTool!;
    t.ledger.registerAgent({ id: "w1", role: "worker", status: "queued" });
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, "w1", "orchestrator")).toBeUndefined();
    enterIdle(t.ledger, "owner");
    t.supervisor.noticeIdle();
    t.supervisor.noticeIdle();
    // Workers start with `orchid agent start`, which idle holds; reading subagents still run.
    expect(spawnProblem({ project: t.project, config: DEFAULT_CONFIG }, "w1", "orchestrator")).toMatch(/Orchid is idle/);
    expect(await ask("Agent", { subagent_type: "Explore", prompt: "find the parser" }, {})).toEqual({ allow: true });
    await waitFor(() => session.received.some((m) => m.startsWith("Orchid: Idle is on")), "the idle notice");
    expect(session.received.filter((m) => m.startsWith("Orchid: Idle is on"))).toHaveLength(1);
    // No forced clear: the same session keeps its context.
    expect(t.runner.current).toBe(session);
    expect(t.ledger.latestCheckpoint()).toBeFalsy();
    expect(t.ledger.openSessions()).toHaveLength(1);
    // A fresh orchestrator reads it from its prompt.
    expect(buildOrchestratorPrompt(t.project, DEFAULT_CONFIG, { discord: true })).toContain("## Orchid is idle");
    // Conversation is not a request (#285 F8): filing waits for the owner's intent to act.
    expect(buildOrchestratorPrompt(t.project, DEFAULT_CONFIG, { discord: true })).toContain("Once the owner's intent to act is clear, file what they ask for with `orchid task add --serves request:<link>`");
    await t.supervisor.stop();
  });

  it("hands no failed work to a fresh agent while idle", async () => {
    const t = setup();
    await t.supervisor.start();
    t.ledger.addTask({ id: "T1", title: "Parser", status: "running" });
    t.ledger.registerAgent({ id: "w1", role: "worker", task_id: "T1", status: "running" });
    enterIdle(t.ledger, "owner");
    t.ledger.updateAgent("w1", { status: "failed" });
    await waitFor(() => t.ledger.listEvents({ kind: "actor.trace" }).some((e) => String(e.payload.line).includes("no fresh agent while Orchid is idle")), "the held trace");
    expect(t.runner.current!.received.some((m) => m.includes("Start a fresh agent"))).toBe(false);
    await t.supervisor.stop();
  });
});

describe("Idle on Discord", () => {
  async function setup() {
    const repo = tempRepo();
    const project = testProject(repo);
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 10 });
    const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0 });
    await bot.start();
    await supervisor.start();
    return { project, ledger: project.ledger, client, supervisor, bot };
  }

  it("/orchid idle posts one notice with a Resume button and shows Idle; resuming edits that notice", async () => {
    const t = await setup();
    expect(await t.client.command("idle", OWNER)).toEqual(["✅ Idle"]);
    expect(isIdle(t.ledger)).toBe(true);
    await t.bot.sync();
    const notices = t.client.inChannel("alerts").filter((m) => m.content.includes("**Idle**"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toMatch(/turned on by you, on Discord/);
    expect(notices[0]!.buttons?.map((b) => b.label)).toEqual(["Resume work"]);
    expect(t.client.statuses.at(-1)).toBe("Idle");
    expect((await t.client.command("status", OWNER))[0]).toMatch(/\*\*Idle\*\* since/);

    await t.client.press(notices[0]!.id, "idle:resume", OWNER);
    expect(isIdle(t.ledger)).toBe(false);
    const after = t.client.inChannel("alerts");
    expect(after.filter((m) => m.content.includes("Idle"))).toHaveLength(1);
    expect(after.find((m) => m.id === notices[0]!.id)!.content).toMatch(/\nResumed at <t:\d+:f> by you, on Discord\.$/);
    expect(after.find((m) => m.id === notices[0]!.id)!.buttons).toEqual([]);
    expect(t.client.statuses.at(-1)).not.toBe("Idle");
    await t.supervisor.stop();
    await t.bot.stop();
  });

  it("/orchid resume leaves Idle too", async () => {
    const t = await setup();
    enterIdle(t.ledger, "owner");
    expect(await t.client.command("resume", OWNER)).toEqual(["✅ Resumed"]);
    expect(isIdle(t.ledger)).toBe(false);
    await t.supervisor.stop();
    await t.bot.stop();
  });

  it("batches actor traces into #activity", async () => {
    const t = await setup();
    const { trace } = await import("../../src/actors/index.js");
    trace(t.ledger, "autoLand", "Merged PR #3 for parser into main.");
    trace(t.ledger, "githubSync", "1 issue(s) filed");
    trace(t.ledger, "usageLimit", "resumed"); // ledger-only: its alert is the notice
    await t.bot.sync();
    const lines = t.client.inChannel("activity").flatMap((m) => m.content.split("\n")).filter((l) => /^<t:\d+:t> /.test(l));
    expect(lines.map((l) => l.replace(/^<t:\d+:t> /, ""))).toEqual(["auto-land: Merged PR #3 for parser into main.", "issue sync: 1 issue(s) filed."]);
    await t.supervisor.stop();
    await t.bot.stop();
  });
});

describe("Idle and switches in the daemon", () => {
  it("holds auto-land and releases in Idle, runs approvals as themselves on the owner's yes, and obeys a switch", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { requestArchive } = await import("../../src/archive/archive.js");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const path = await import("node:path");
    const repo = tempRepo();
    mkdirSync(path.join(repo, "docs"));
    writeFileSync(path.join(repo, "docs/old.md"), "old\n");
    let forgeCalls = 0;
    const daemon = await startDaemon({
      projects: [{ name: "app", root: repo }],
      runner: new FakeSessionRunner(),
      log: () => {},
      forge: () => {
        forgeCalls++;
        throw new Error("no forge here");
      },
    });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      enterIdle(ledger, "owner");
      await daemon.land();
      await daemon.releases();
      expect(forgeCalls).toBe(0);
      expect(ledger.listEvents({ kind: "actor.trace" }).filter((e) => e.actor === "autoLand")).toEqual([]);

      // Plumbing runs in Idle. The archive move is the approvals actor's, on the owner's yes.
      const r = requestArchive(ledger, repo, { paths: ["docs/old.md"], reason: "finished", by: "worker" });
      ledger.answerQuestion(r.question!, "yes", OWNER_ACTOR);
      daemon.approvals();
      const done = ledger.listEvents({ kind: "archive.done" })[0]!;
      expect(done.actor).toBe("approvals");
      expect(done.payload.approved).toMatchObject({ question: r.question });
      const line = String(ledger.listEvents({ kind: "actor.trace" }).find((e) => e.actor === "approvals")!.payload.line);
      expect(line).toMatch(new RegExp(`^approvals: Archived docs/old.md to \\.archive/\\S+, on your yes to #${r.question} at <t:\\d+:t>\\.$`));
      expect(ledger.listEvents({ limit: 1000 }).filter((e) => e.actor === "owner" && e.kind.startsWith("archive"))).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("a switched-off actor does not run", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { writeFileSync } = await import("node:fs");
    const path = await import("node:path");
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ actors: { autoLand: false } }));
    let forgeCalls = 0;
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), log: () => {}, forge: () => { forgeCalls++; throw new Error("no forge"); } });
    try {
      await daemon.land();
      expect(forgeCalls).toBe(0);
    } finally {
      await daemon.stop();
    }
  });
});

describe("hooks are safety rules", () => {
  it("rejects actors.hooks false, keeps refusing, and lists hooks as always on", async () => {
    const { writeFileSync } = await import("node:fs");
    const path = await import("node:path");
    const { loadConfig } = await import("../../src/config.js");
    const repo = tempRepo();
    const run = async () => {
      const out: string[] = [];
      const stdin = JSON.stringify({ cwd: repo, session_id: "s1", tool_name: "Bash", tool_input: { command: "rm README.md" } });
      await runCli(["hook", "pre-tool-use"], { cwd: repo, env: { ORCHID_ROLE: "orchestrator" }, out: (t) => out.push(t), err: () => {}, stdin: async () => stdin });
      return out.join("\n");
    };
    expect(await run()).toMatch(/archived, never deleted/);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ actors: { hooks: false } }));
    expect(() => loadConfig(repo)).toThrow(/actors\.hooks cannot be turned off: its refusals and guards are safety rules, always on\./);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ actors: { hooks: true } }));
    expect(await run()).toMatch(/archived, never deleted/);
    expect((await orchid(repo, {}, "actors")).out.split("\n").find((l) => l.startsWith("hooks"))).toMatch(/always on \(safety\)/);
  });
});

// Guard for #538's class (the source scan is test/actors/resume-wording-guard.test.ts): every
// instruction that says how to get out of Idle, in each variant (the owner's, working hours,
// Maintenance), names the command that lifts it on the owner's surface. `orchid resume` lifts only a
// pause, so it is never the answer for Idle in the terminal; Discord's /orchid resume does lift it.
describe("every instruction to leave Idle names the command that lifts it (#538)", () => {
  const since = "2026-12-10T00:00:00.000Z";
  const VARIANTS: [string, string][] = [["the owner's Idle", "owner"], ["working-hours Idle", HOURS], ["Maintenance", ROADMAP_DONE]];
  const forged = (discord: boolean) => forgedAlert([{ what: "setting idle", plain: "Idle", at: since }], [], discord);

  /** Each variant's prompt and live notice for one surface, through the real supervisor. */
  async function told(discord: boolean): Promise<[string, string][]> {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 10, terminal: !discord });
    await supervisor.start();
    const session = runner.current!;
    const texts: [string, string][] = [];
    for (const [name, by] of VARIANTS) {
      project.ledger.setSetting("idle", undefined);
      enterIdle(project.ledger, by);
      texts.push([`the orchestrator's prompt, ${name}`, buildOrchestratorPrompt(project, DEFAULT_CONFIG, { discord })]);
      const before = session.received.length;
      supervisor.noticeIdle();
      await waitFor(() => session.received.slice(before).some((m) => m.startsWith("Orchid: ")), `the ${name} notice`);
      texts.push([`the live notice, ${name}`, session.received.slice(before).find((m) => m.startsWith("Orchid: "))!]);
    }
    await supervisor.stop();
    return texts;
  }

  it("terminal: each names `orchid idle off`, never resume", async () => {
    const texts: [string, string][] = [
      ...VARIANTS.map(([name, by]): [string, string] => [`orchid idle status, ${name}`, idleStatusText({ state: by === ROADMAP_DONE ? "maintenance" : "idle", idle: { since, by }, line: by === HOURS ? "Idle outside working hours; work starts again 09:00." : undefined })]),
      ["what the orchestrator passes on", idleLiftText(false)],
      ["the working-hours trigger stuck idle", hoursStuckText(true, "Idle was still on", false)],
      ["the authority watch's revert", forged(false)],
      ...(await told(false)),
    ];
    for (const [where, text] of texts) {
      expect(text, where).toContain("`orchid idle off`");
      expect(text, where).not.toMatch(/waits for resume|owner resumes|\/orchid resume/);
    }
  });

  it("Discord: each names /orchid resume", async () => {
    const texts: [string, string][] = [
      ["what the orchestrator passes on", idleLiftText(true)],
      ["the working-hours trigger stuck idle", hoursStuckText(true, "Idle was still on", true)],
      ["the authority watch's revert", forged(true)],
      ...(await told(true)),
    ];
    for (const [where, text] of texts) {
      expect(text, where).toContain("/orchid resume");
      expect(text, where).not.toMatch(/waits for resume|owner resumes/);
    }
  });

  it("a refusal, which does not know the surface, names both commands in every variant", () => {
    const idleLedger = new Ledger(":memory:");
    enterIdle(idleLedger, "owner");
    const next = nextWork(idleLedger, DEFAULT_CONFIG, "/nonexistent");
    expect(next.action).toBe("wait");
    for (const text of [(next as { reason: string }).reason, idleRefusal("starting a worker"), idleRefusal("starting a worker", "orchid", false, "09:00"), idleRefusal("starting a worker", "orchid", true), roadmapDoneBrief()]) {
      expect(text).toContain("`orchid idle off`");
      expect(text).toContain("/orchid resume");
      expect(text).not.toMatch(/owner resumes/);
    }
  });
});
